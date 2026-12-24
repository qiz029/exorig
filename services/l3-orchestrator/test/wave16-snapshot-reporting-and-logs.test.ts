import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { PutCommand } from '@aws-sdk/lib-dynamodb';
import { WebSocketServer } from 'ws';
import {
  ACP_METHODS,
  JSONRPC_VERSION,
  isJsonRpcRequest,
  type JsonRpcMessage,
} from '../src/acp/protocol.js';
import {
  ControlPlaneServer,
  CoordinatorEngine,
  DynamoDbWorkerStore,
  Hs256JwtVerifier,
  signHs256Jwt,
} from '../src/coordinator/index.js';
import type { MachineProvider } from '../src/machines/index.js';
import {
  InMemorySnapshotIndexStore,
  type SnapshotIndexStore,
} from '../src/snapshot/index.js';
import type {
  MachineHandle,
  MachineSpec,
  WorkerLogsResponse,
  WorkerRecord,
} from '../src/types.js';

const JWT_SECRET = 'exorig-wave16-snapshot-logs-secret-32chars!';
const SIDECAR_TOKEN = 'sidecar-w16-token-0123456789abcdef0123456789';

describe('Wave 16 Track A: Explicit Snapshot Reporting & Live Incremental Worker Logs', () => {
  let sidecarServer: http.Server;
  let sidecarWss: WebSocketServer;
  let sidecarHttpUrl = '';
  let sidecarWsUrl = '';

  let failNextSnapshotUpload = false;
  let sidecarSessionEvents: unknown[] = [];
  let sidecarSessionRunning = true;

  before(async () => {
    sidecarWss = new WebSocketServer({ noServer: true });
    sidecarServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/healthz') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', service: 'exorig-sidecar' }));
        return;
      }

      const auth = String(req.headers.authorization ?? '');
      if (auth !== `Bearer ${SIDECAR_TOKEN}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }

      if (req.method === 'GET' && url.pathname.startsWith('/sessions/')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            session_id: 'sess-w16-01',
            running: sidecarSessionRunning,
            events: sidecarSessionEvents,
          }),
        );
        return;
      }

      for await (const _ of req) {
        // drain body
      }

      if (req.method === 'POST' && url.pathname === '/snapshot/upload') {
        if (failNextSnapshotUpload) {
          failNextSnapshotUpload = false;
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'S3 presigned PUT failed: disk full' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });

    sidecarServer.on('upgrade', (req, socket, head) => {
      const auth = String(req.headers.authorization ?? '');
      if (auth !== `Bearer ${SIDECAR_TOKEN}`) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      sidecarWss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('message', (raw) => {
          const msg = JSON.parse(raw.toString('utf8')) as JsonRpcMessage;
          if (!isJsonRpcRequest(msg)) return;
          if (msg.method === ACP_METHODS.INITIALIZE) {
            ws.send(
              JSON.stringify({
                jsonrpc: JSONRPC_VERSION,
                id: msg.id,
                result: {
                  protocolVersion: 1,
                  agentCapabilities: { loadSession: true },
                },
              }),
            );
          } else if (msg.method === ACP_METHODS.SESSION_NEW) {
            ws.send(
              JSON.stringify({
                jsonrpc: JSONRPC_VERSION,
                id: msg.id,
                result: { sessionId: 'sess-w16-01' },
              }),
            );
          } else if (msg.method === ACP_METHODS.SESSION_PROMPT) {
            ws.send(
              JSON.stringify({
                jsonrpc: JSONRPC_VERSION,
                id: msg.id,
                result: { stopReason: 'end_turn' },
              }),
            );
          }
        });
      });
    });

    await new Promise<void>((resolve) =>
      sidecarServer.listen(0, '127.0.0.1', () => resolve()),
    );
    const addr = sidecarServer.address() as AddressInfo;
    sidecarHttpUrl = `http://127.0.0.1:${addr.port}`;
    sidecarWsUrl = `ws://127.0.0.1:${addr.port}/acp`;
  });

  after(async () => {
    for (const c of sidecarWss.clients) {
      c.terminate();
    }
    await new Promise<void>((resolve) => sidecarWss.close(() => resolve()));
    await new Promise<void>((resolve) => sidecarServer.close(() => resolve()));
  });

  function makeLiveProvider(): MachineProvider {
    let seq = 1;
    return {
      driverName: 'modal',
      async spawn(tenantId: string, spec: MachineSpec): Promise<MachineHandle> {
        return {
          machineId: `sb-w16-${seq++}`,
          tenantId,
          spec: { ...spec },
          status: 'running',
          actualProvider: 'modal',
          actual_provider: 'modal',
          routingReason: 'explicit_modal',
          routing_reason: 'explicit_modal',
          sidecarHttpUrl,
          sidecarWsUrl,
          sidecarAuthToken: SIDECAR_TOKEN,
          createdAt: new Date().toISOString(),
        };
      },
      async exec() {
        return { exitCode: 0, stdout: '', stderr: '' };
      },
      async screenshot() {
        return Buffer.alloc(0);
      },
      async recordScreen() {
        return '';
      },
      async getDisplayStreamUrl() {
        throw new Error('headless');
      },
      async stop() {
        return;
      },
      async destroy() {
        return;
      },
    };
  }

  it('reports snapshot_seq/snapshot_saved on stop success, surfaces loud snapshot_error on failure, persists latest_snapshot_seq in DynamoDB, and streams deduplicated incremental /logs before and after stop', async () => {
    failNextSnapshotUpload = false;
    sidecarSessionRunning = true;
    sidecarSessionEvents = [];

    const putItems: Array<Record<string, unknown>> = [];
    const workerStore = new DynamoDbWorkerStore({
      tableName: 'exorig-workers',
      region: 'us-east-2',
      docClient: {
        send: async (cmd: unknown) => {
          if (cmd instanceof PutCommand) {
            putItems.push(structuredClone(cmd.input.Item as Record<string, unknown>));
          }
          return {};
        },
      } as never,
    });

    const snapshotStore: SnapshotIndexStore = new InMemorySnapshotIndexStore();
    snapshotStore.createUploadUrl = async (t, w, seq) =>
      `https://s3.mock.local/${t}/workers/${w}/snapshots/${seq}/state.tar.zst`;

    const coordinator = new CoordinatorEngine({
      machineProvider: makeLiveProvider(),
      snapshotStore,
      workerStore,
    });
    const server = new ControlPlaneServer({
      coordinator,
      jwtVerifier: new Hs256JwtVerifier(JWT_SECRET),
    });
    const { url } = await server.listen(0);
    const jwt = signHs256Jwt(
      { sub: 'u-w16', tenant_id: 'tnt-w16', role: 'admin' },
      JWT_SECRET,
    );

    try {
      // --- Case 1: Successful snapshot + incremental logs + clean stop ---
      const spawnRes = await fetch(`${url}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'wrk-w16-ok',
          agentProfile: 'claude-code',
          machineSpec: {
            os: 'linux',
            compute: 'cpu-small',
            display: 'headless',
            scratchNvme: false,
            pricing: 'on-demand',
            imageId: '',
            ttlIdleMinutes: 20,
            ttlMaxMinutes: 60,
          },
          objective: '', // empty so initial objective doesn't auto-snapshot yet; stop will capture #1
        }),
      });
      assert.equal(spawnRes.status, 201);
      const { worker: spawned } = (await spawnRes.json()) as {
        worker: WorkerRecord;
      };
      assert.equal(spawned.latestSnapshotSeq, 0);
      assert.equal(spawned.snapshotSeq, 0);
      assert.equal(spawned.snapshot_seq, 0);

      // Push 2 agent events into sidecar's /sessions/{id} buffer
      sidecarSessionEvents = [
        {
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-w16-01',
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Running unit tests step 1' },
            },
          },
        },
        {
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-w16-01',
            update: {
              sessionUpdate: 'tool_call',
              title: 'bash: npm test',
              status: 'in_progress',
            },
          },
        },
      ];

      // Poll #1: GET /api/v1/workers/wrk-w16-ok/logs
      const logsRes1 = await fetch(`${url}/api/v1/workers/wrk-w16-ok/logs`, {
        headers: { Authorization: `Bearer ${jwt}` },
      });
      assert.equal(logsRes1.status, 200);
      const logs1 = (await logsRes1.json()) as WorkerLogsResponse;
      assert.equal(logs1.worker_id, 'wrk-w16-ok');
      assert.equal(logs1.state, 'running');
      assert.equal(logs1.boot_phase, 'ready');
      assert.equal(logs1.running, true);
      assert.ok(logs1.entries.some((e) => e.message.includes('Boot phase: ready')));
      assert.ok(
        logs1.entries.some(
          (e) => e.source === 'agent' && e.message === 'Running unit tests step 1',
        ),
      );
      assert.ok(
        logs1.entries.some(
          (e) => e.source === 'agent' && e.message.includes('bash: npm test'),
        ),
      );

      // Poll #2 with since=next_since (no new sidecar events -> ZERO duplicate entries!)
      const logsRes2 = await fetch(
        `${url}/api/v1/workers/wrk-w16-ok/logs?since=${logs1.next_since}`,
        { headers: { Authorization: `Bearer ${jwt}` } },
      );
      const logs2 = (await logsRes2.json()) as WorkerLogsResponse;
      assert.equal(logs2.entries.length, 0);
      assert.equal(logs2.next_since, logs1.next_since);

      // Append 1 new sidecar event -> Poll #3 returns ONLY that 1 new event!
      sidecarSessionEvents.push({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'sess-w16-01',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'All tests green!' },
          },
        },
      });
      const logsRes3 = await fetch(
        `${url}/api/v1/workers/wrk-w16-ok/logs?since=${logs2.next_since}`,
        { headers: { Authorization: `Bearer ${jwt}` } },
      );
      const logs3 = (await logsRes3.json()) as WorkerLogsResponse;
      assert.equal(logs3.entries.length, 1);
      assert.equal(logs3.entries[0].source, 'agent');
      assert.equal(logs3.entries[0].message, 'All tests green!');

      // Stop worker -> snapshot #1 succeeds cleanly
      const stopRes1 = await fetch(`${url}/api/v1/workers/wrk-w16-ok/stop`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${jwt}` },
      });
      assert.equal(stopRes1.status, 200);
      const stopBody1 = (await stopRes1.json()) as {
        worker: WorkerRecord;
        snapshot_saved: boolean;
        snapshot_seq: number;
        snapshot_error?: string;
      };
      assert.equal(stopBody1.snapshot_saved, true);
      assert.equal(stopBody1.snapshot_seq, 1);
      assert.equal(stopBody1.snapshot_error, undefined);
      assert.equal(stopBody1.worker.latestSnapshotSeq, 1);
      assert.equal(stopBody1.worker.snapshotSeq, 1);
      assert.equal(stopBody1.worker.snapshot_seq, 1);
      assert.equal(stopBody1.worker.lastSnapshotSaved, true);
      assert.equal(stopBody1.worker.last_snapshot_saved, true);
      assert.equal(stopBody1.worker.last_snapshot_error, undefined);

      // Verify DynamoDbWorkerStore wrote top-level latest_snapshot_seq = 1
      const latestPut = putItems
        .filter((i) => i.worker_id === 'wrk-w16-ok')
        .at(-1);
      assert.equal(latestPut?.latest_snapshot_seq, 1);

      // Logs still served cleanly AFTER worker is stopped!
      const postStopLogsRes = await fetch(
        `${url}/api/v1/workers/wrk-w16-ok/logs?since=${logs3.next_since}`,
        { headers: { Authorization: `Bearer ${jwt}` } },
      );
      assert.equal(postStopLogsRes.status, 200);
      const postStopLogs = (await postStopLogsRes.json()) as WorkerLogsResponse;
      assert.equal(postStopLogs.state, 'stopped');
      assert.equal(postStopLogs.running, false);
      assert.equal(postStopLogs.snapshot_seq, 1);
      assert.ok(
        postStopLogs.entries.some((e) => e.message.includes('Snapshot #1 saved')),
      );
      assert.ok(
        postStopLogs.entries.some((e) => e.message.includes('Worker stopped')),
      );

      // --- Case 2: Pre-stop snapshot FAILS -> loud snapshot_saved=false + snapshot_error ---
      const spawnRes2 = await fetch(`${url}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'wrk-w16-fail-snap',
          agentProfile: 'claude-code',
          machineSpec: {
            os: 'linux',
            compute: 'cpu-small',
            display: 'headless',
            scratchNvme: false,
            pricing: 'on-demand',
            imageId: '',
            ttlIdleMinutes: 20,
            ttlMaxMinutes: 60,
          },
          objective: '',
        }),
      });
      assert.equal(spawnRes2.status, 201);

      failNextSnapshotUpload = true;
      const stopRes2 = await fetch(
        `${url}/api/v1/workers/wrk-w16-fail-snap/stop`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${jwt}` },
        },
      );
      assert.equal(stopRes2.status, 200);
      const stopBody2 = (await stopRes2.json()) as {
        worker: WorkerRecord;
        snapshot_saved: boolean;
        snapshot_seq: number;
        snapshot_error?: string;
      };
      assert.equal(stopBody2.worker.state, 'stopped');
      assert.equal(stopBody2.snapshot_saved, false);
      assert.equal(stopBody2.snapshot_seq, 0);
      assert.ok(stopBody2.snapshot_error?.includes('HTTP 500'));
      assert.equal(stopBody2.worker.last_snapshot_saved, false);
      assert.equal(stopBody2.worker.lastSnapshotSaved, false);
      assert.equal(
        stopBody2.worker.last_snapshot_error,
        stopBody2.snapshot_error,
      );

      // Logs endpoint also exposes last_snapshot_error & warn entry
      const failLogsRes = await fetch(
        `${url}/api/v1/workers/wrk-w16-fail-snap/logs`,
        { headers: { Authorization: `Bearer ${jwt}` } },
      );
      const failLogs = (await failLogsRes.json()) as WorkerLogsResponse;
      assert.equal(failLogs.last_snapshot_error, stopBody2.snapshot_error);
      assert.ok(
        failLogs.entries.some(
          (e) =>
            e.level === 'warn' &&
            e.message.includes('Snapshot failed before stop'),
        ),
      );
    } finally {
      await server.close();
    }
  });
});
