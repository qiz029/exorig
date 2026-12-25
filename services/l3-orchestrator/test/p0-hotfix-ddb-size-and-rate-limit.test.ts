import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { PutCommand } from '@aws-sdk/lib-dynamodb';
import { WebSocketServer } from 'ws';
import {
  ACP_METHODS,
  JSONRPC_VERSION,
  defaultAdapterRegistry,
  isJsonRpcRequest,
  type JsonRpcMessage,
} from '../src/acp/index.js';
import {
  CoordinatorEngine,
  DynamoDbWorkerStore,
  InMemoryWorkerStore,
  MAX_PERSISTED_LOG_ENTRIES,
  MAX_PERSISTED_LOG_MESSAGE_BYTES,
  MAX_PERSISTED_LOGS_TOTAL_BYTES,
  isRateLimitError,
  type CredentialFailoverEvent,
  type PersistedWorkerState,
  type WorkerStore,
} from '../src/coordinator/index.js';
import type { MachineProvider } from '../src/machines/index.js';
import { InMemorySnapshotIndexStore } from '../src/snapshot/index.js';
import {
  InMemoryByokVault,
  InMemoryTenantStore,
  NoopIdentityAdmin,
  TenantService,
} from '../src/tenants/index.js';
import type { MachineHandle, MachineSpec, WorkerLogEntry } from '../src/types.js';

const SIDECAR_TOKEN = 'sidecar-p0-hotfix-token-0123456789abcdef';
const SECRET_1 = 'sk-ant-oat01-p0-account-one-secret-1111';
const SECRET_2 = 'sk-ant-oat01-p0-account-two-secret-2222';

const BASE_SPEC: MachineSpec = {
  os: 'linux',
  compute: 'cpu-small',
  display: 'headless',
  scratchNvme: false,
  pricing: 'on-demand',
  imageId: '',
  ttlIdleMinutes: 20,
  ttlMaxMinutes: 60,
};

describe('P0 Hotfix: DynamoDB 400KB Log Bound, Resilient Stop/Destroy, Benign rate_limit_event & ANTHROPIC_MODEL', () => {
  let sidecarServer: http.Server;
  let sidecarWss: WebSocketServer;
  let sidecarHttpUrl = '';
  let sidecarWsUrl = '';

  const injectedCreds: Array<{ provider: string; secret_payload: string }> = [];
  let activeSecret = '';
  let promptMode: 'allowed_end_turn' | 'rejected_on_acct1' | 'huge_logs' =
    'allowed_end_turn';

  before(async () => {
    sidecarWss = new WebSocketServer({ noServer: true });
    sidecarServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/healthz') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }
      const chunks: Buffer[] = [];
      for await (const c of req) {
        chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      }
      const body = JSON.parse(
        Buffer.concat(chunks).toString('utf8') || '{}',
      ) as Record<string, unknown>;
      if (req.method === 'POST' && url.pathname === '/credentials') {
        const secret = String(body.secret_payload ?? '');
        injectedCreds.push({
          provider: String(body.provider ?? ''),
          secret_payload: secret,
        });
        activeSecret = secret;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });

    sidecarServer.on('upgrade', (req, socket, head) => {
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
                result: { sessionId: 'sess-p0-01' },
              }),
            );
          } else if (msg.method === ACP_METHODS.SESSION_PROMPT) {
            if (promptMode === 'huge_logs') {
              const bigChunk = 'X'.repeat(10 * 1024);
              for (let i = 0; i < 100; i++) {
                ws.send(
                  JSON.stringify({
                    jsonrpc: JSONRPC_VERSION,
                    method: ACP_METHODS.SESSION_UPDATE,
                    params: {
                      sessionId: 'sess-p0-01',
                      update: {
                        sessionUpdate: 'agent_message_chunk',
                        content: { type: 'text', text: `line-${i}:${bigChunk}` },
                      },
                    },
                  }),
                );
              }
              ws.send(
                JSON.stringify({
                  jsonrpc: JSONRPC_VERSION,
                  id: msg.id,
                  result: { stopReason: 'end_turn', exitCode: 0 },
                }),
              );
              return;
            }

            if (promptMode === 'allowed_end_turn') {
              ws.send(
                JSON.stringify({
                  jsonrpc: JSONRPC_VERSION,
                  id: msg.id,
                  result: {
                    stopReason: 'end_turn',
                    exitCode: 0,
                    output:
                      '{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","resetsAt":1776000000}}\n{"type":"result","subtype":"success","is_error":false,"result":"All checks passed"}',
                  },
                }),
              );
              return;
            }

            if (promptMode === 'rejected_on_acct1' && activeSecret === SECRET_1) {
              ws.send(
                JSON.stringify({
                  jsonrpc: JSONRPC_VERSION,
                  id: msg.id,
                  result: {
                    stopReason: 'error',
                    exitCode: 1,
                    output:
                      '{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","resetsAt":1776000000}}',
                  },
                }),
              );
              return;
            }

            ws.send(
              JSON.stringify({
                jsonrpc: JSONRPC_VERSION,
                id: msg.id,
                result: { stopReason: 'end_turn', exitCode: 0 },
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
    for (const c of sidecarWss.clients) c.terminate();
    await new Promise<void>((resolve) => sidecarWss.close(() => resolve()));
    await new Promise<void>((resolve) => sidecarServer.close(() => resolve()));
  });

  it('bounds 1 MB of worker logs to < 32 KB in DynamoDbWorkerStore and drops logs if serialized item ever exceeds 128 KB', async () => {
    const capturedItems: Record<string, unknown>[] = [];
    const ddbStore = new DynamoDbWorkerStore({
      tableName: 'exorig-workers',
      region: 'us-east-2',
      docClient: {
        send: async (cmd: unknown) => {
          if (cmd instanceof PutCommand) {
            capturedItems.push(
              (cmd.input.Item ?? {}) as Record<string, unknown>,
            );
          }
          return {};
        },
      } as never,
    });

    const hugeLogs: WorkerLogEntry[] = Array.from({ length: 100 }, (_, i) => ({
      seq: i + 1,
      timestamp: '2026-12-24T00:00:00.000Z',
      source: 'agent',
      level: 'info',
      message: `entry-${i}-${'A'.repeat(10 * 1024)}`,
    }));
    const hugeSteps = Array.from(
      { length: 80 },
      (_, i) => `step-${i}-${'B'.repeat(1024)}`,
    );

    const state: PersistedWorkerState = {
      record: {
        workerId: 'wrk-huge-logs',
        tenantId: 'tnt-p0',
        agentProfile: 'claude-code',
        machineSpec: BASE_SPEC,
        state: 'running',
        latestSnapshotSeq: 1,
        pendingApprovals: [],
        objective: 'Large output run',
        createdAt: '2026-12-24T00:00:00.000Z',
        updatedAt: '2026-12-24T00:00:00.000Z',
      },
      cwd: '/workspace',
      explicitCwd: false,
      vcsRevision: 'abc123',
      activeLeases: [],
      completedSteps: hugeSteps,
      artifactUrls: [],
      logs: hugeLogs,
    };

    await ddbStore.putWorker(state);
    assert.equal(capturedItems.length, 1);
    const item = capturedItems[0];
    const totalBytes = Buffer.byteLength(JSON.stringify(item), 'utf8');
    assert.ok(
      totalBytes < 32 * 1024,
      `Expected persisted DynamoDB item < 32 KB, got ${totalBytes} bytes`,
    );

    const savedLogs = item.logs as WorkerLogEntry[];
    assert.ok(Array.isArray(savedLogs));
    assert.ok(savedLogs.length <= MAX_PERSISTED_LOG_ENTRIES);
    for (const entry of savedLogs) {
      assert.ok(
        Buffer.byteLength(entry.message, 'utf8') <=
          MAX_PERSISTED_LOG_MESSAGE_BYTES,
      );
    }
    assert.ok(
      Buffer.byteLength(JSON.stringify(savedLogs), 'utf8') <=
        MAX_PERSISTED_LOGS_TOTAL_BYTES,
    );
    const savedSteps = item.completed_steps as string[];
    assert.equal(savedSteps.length, 30);
    assert.ok(Buffer.byteLength(savedSteps[0], 'utf8') <= 256);

    // Defensive 128 KB guard: if secondary field pushes item > 128 KB, logs are dropped completely
    await ddbStore.putWorker({
      ...state,
      record: {
        ...state.record,
        objective: 'O'.repeat(140 * 1024),
      },
    });
    assert.equal(capturedItems.length, 2);
    assert.equal(capturedItems[1].logs, undefined);
  });

  it('keeps persisted state < 32 KB on 1 MB live logs and STILL stops/destroys compute if WorkerStore throws DynamoDB 400 size error', async () => {
    promptMode = 'huge_logs';
    const stoppedMachines: string[] = [];
    const destroyedMachines: string[] = [];

    const machineProvider: MachineProvider = {
      driverName: 'modal',
      async spawn(tenantId: string, spec: MachineSpec): Promise<MachineHandle> {
        return {
          machineId: 'sb-p0-stop-resilient',
          tenantId,
          spec: { ...spec },
          status: 'running',
          actualProvider: 'modal',
          actual_provider: 'modal',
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
      async stop(machineId: string) {
        stoppedMachines.push(machineId);
      },
      async destroy(machineId: string) {
        destroyedMachines.push(machineId);
      },
    };

    const backingStore = new InMemoryWorkerStore();
    let failPutWorker = false;
    let failDeleteWorker = false;
    const flakyStore: WorkerStore = {
      async putWorker(s) {
        if (failPutWorker) {
          throw new Error(
            'ValidationException: Item size has exceeded the maximum allowed size',
          );
        }
        await backingStore.putWorker(s);
      },
      getWorker: (t, w) => backingStore.getWorker(t, w),
      listWorkersByTenant: (t) => backingStore.listWorkersByTenant(t),
      listAllWorkers: () => backingStore.listAllWorkers(),
      async deleteWorker(t, w) {
        if (failDeleteWorker) {
          throw new Error('DynamoDB write error during delete');
        }
        await backingStore.deleteWorker(t, w);
      },
    };

    const coordinator = new CoordinatorEngine({
      machineProvider,
      snapshotStore: new InMemorySnapshotIndexStore(),
      workerStore: flakyStore,
      recordUsageUsd: async () => ({
        budget_usd_monthly: 500,
        spent_usd_current_month: 0.01,
      }),
    });

    const worker = await coordinator.createWorker({
      workerId: 'wrk-p0-resilient',
      tenantId: 'tnt-p0',
      agentProfile: 'claude-code',
      machineSpec: BASE_SPEC,
      objective: 'Generate 1 MB of live log output',
    });

    // Persisted snapshot stayed strictly under 32 KB even after 100 x 10 KB chunks!
    const stored = await backingStore.getWorker('tnt-p0', worker.workerId);
    assert.ok(stored);
    const storedBytes = Buffer.byteLength(JSON.stringify(stored), 'utf8');
    assert.ok(
      storedBytes < 32 * 1024,
      `Expected persisted worker state < 32 KB, got ${storedBytes} bytes`,
    );

    // Even if DynamoDB throws 400 Item size exceeded during stopWorker, machineProvider.stop MUST STILL execute!
    failPutWorker = true;
    const stopped = await coordinator.stopWorker('tnt-p0', worker.workerId);
    assert.equal(stopped.state, 'stopped');
    assert.deepEqual(stoppedMachines, ['sb-p0-stop-resilient']);

    // Spawn second worker and verify destroyWorker also calls machineProvider.destroy despite DB write failures
    failPutWorker = false;
    const worker2 = await coordinator.createWorker({
      workerId: 'wrk-p0-destroy',
      tenantId: 'tnt-p0',
      agentProfile: 'claude-code',
      machineSpec: BASE_SPEC,
      objective: '',
    });
    failPutWorker = true;
    failDeleteWorker = true;
    await coordinator.destroyWorker('tnt-p0', worker2.workerId);
    assert.deepEqual(destroyedMachines, ['sb-p0-stop-resilient']);
    assert.equal(coordinator.getWorker('tnt-p0', worker2.workerId), undefined);
  });

  it('ignores benign rate_limit_event status=allowed on completed turns while still failing over on real rate-limit errors', async () => {
    // 1. Direct unit checks for isRateLimitError
    assert.equal(
      isRateLimitError({
        stopReason: 'end_turn',
        exitCode: 0,
        output:
          '{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","resetsAt":1776000000}}',
      }),
      false,
    );
    assert.equal(
      isRateLimitError(
        '{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","resetsAt":1776000000}}',
      ),
      false,
    );
    assert.equal(
      isRateLimitError({
        stopReason: 'error',
        exitCode: 1,
        output:
          '{"type":"rate_limit_event","rate_limit_info":{"status":"allowed"}}\n{"type":"result","is_error":true,"result":"TypeScript compile error"}',
      }),
      false,
    );
    assert.equal(
      isRateLimitError({
        stopReason: 'error',
        exitCode: 1,
        output:
          '{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","resetsAt":1776000000}}',
      }),
      true,
    );
    assert.equal(
      isRateLimitError({
        stopReason: 'error',
        exitCode: 1,
        output:
          '{"type":"rate_limit_event","rate_limit_info":{"status":"allowed"}}\n{"type":"result","is_error":true,"result":"You\'ve hit your limit"}',
      }),
      true,
    );
    assert.equal(
      isRateLimitError({
        stopReason: 'error',
        exitCode: 1,
        error: 'HTTP 429 Too Many Requests',
      }),
      true,
    );

    // 2. Full CoordinatorEngine E2E: benign allowed event -> ZERO failover + snapshot runs;
    //    real status=rejected error -> automatic failover to Account #2!
    injectedCreds.length = 0;
    activeSecret = '';

    const tenantStore = new InMemoryTenantStore();
    const tenantService = new TenantService({
      store: tenantStore,
      identityAdmin: new NoopIdentityAdmin(),
      byokVault: new InMemoryByokVault(),
    });
    const claims = { sub: 'u-p0', tenantId: 'tnt-p0-rl', role: 'admin' };
    const cred1 = await tenantService.createCredential(claims, {
      provider: 'anthropic',
      label: 'Claude Acct #1',
      auth_mode: 'oauth_token',
      secret_value: SECRET_1,
      is_default: true,
    });
    const cred2 = await tenantService.createCredential(claims, {
      provider: 'anthropic',
      label: 'Claude Acct #2',
      auth_mode: 'oauth_token',
      secret_value: SECRET_2,
    });

    const machineProvider: MachineProvider = {
      driverName: 'modal',
      async spawn(tenantId: string, spec: MachineSpec): Promise<MachineHandle> {
        return {
          machineId: 'sb-p0-rl',
          tenantId,
          spec: { ...spec },
          status: 'running',
          actualProvider: 'modal',
          actual_provider: 'modal',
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
      async stop() {},
      async destroy() {},
    };

    const failoverEvents: CredentialFailoverEvent[] = [];
    const coordinator: CoordinatorEngine = new CoordinatorEngine({
      machineProvider,
      snapshotStore: new InMemorySnapshotIndexStore(),
      workerStore: new InMemoryWorkerStore(),
      resolveCredentialPayload: (t, agent, cid) =>
        tenantService.resolveCredentialPayloadForWorker(t, agent, cid),
      markCredentialRateLimited: (t, cid, ms) =>
        tenantService.markCredentialRateLimited(t, cid, ms),
      selectFailoverCredential: (t, agent, exclude) =>
        tenantService.selectCredentialForWorker(
          t,
          agent,
          'auto',
          coordinator.countActiveWorkersByCredential(t),
          exclude,
        ),
    });
    coordinator.on('worker_credential_failover', (evt: CredentialFailoverEvent) =>
      failoverEvents.push(evt),
    );

    promptMode = 'allowed_end_turn';
    const worker = await coordinator.createWorker({
      workerId: 'wrk-p0-rl',
      tenantId: 'tnt-p0-rl',
      credentialId: cred1.credential_id,
      credentialLabel: cred1.label,
      agentProfile: 'claude-code',
      machineSpec: BASE_SPEC,
      objective: 'Normal turn with allowed rate_limit_event telemetry',
    });

    // ZERO false failover and initial turn snapshot succeeded!
    assert.equal(failoverEvents.length, 0);
    assert.equal(injectedCreds.length, 1);
    assert.equal(worker.credential_id, cred1.credential_id);
    assert.equal(worker.latestSnapshotSeq, 1);

    // Now simulate real rejected rate_limit_event on Account #1 -> must fail over to Account #2!
    promptMode = 'rejected_on_acct1';
    const res = await coordinator.promptWorker(
      'tnt-p0-rl',
      worker.workerId,
      'Turn that hits real rate limit on acct 1',
    );
    assert.equal(res.stopReason, 'end_turn');
    assert.equal(failoverEvents.length, 1);
    assert.equal(failoverEvents[0].previousCredentialId, cred1.credential_id);
    assert.equal(failoverEvents[0].newCredentialId, cred2.credential_id);
    assert.equal(injectedCreds.length, 2);
    assert.equal(injectedCreds[1].secret_payload, SECRET_2);
    const updated = coordinator.getWorker('tnt-p0-rl', worker.workerId);
    assert.equal(updated?.credential_id, cred2.credential_id);
    assert.equal(updated?.latestSnapshotSeq, 2);
  });

  it('uses ANTHROPIC_MODEL (not CLAUDE_MODEL) in claude-code adapter optionalEnvKeys', () => {
    const filtered = defaultAdapterRegistry.selectByokEnv('claude-code', {
      ANTHROPIC_API_KEY: 'sk-test',
      ANTHROPIC_MODEL: 'claude-opus-4-7',
      CLAUDE_MODEL: 'legacy-ignored',
    });
    assert.equal(filtered.ANTHROPIC_API_KEY, 'sk-test');
    assert.equal(filtered.ANTHROPIC_MODEL, 'claude-opus-4-7');
    assert.equal(filtered.CLAUDE_MODEL, undefined);
  });
});
