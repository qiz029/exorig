import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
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
  Hs256JwtVerifier,
  InMemoryWorkerStore,
  signHs256Jwt,
} from '../src/coordinator/index.js';
import type { MachineProvider } from '../src/machines/index.js';
import { InMemorySnapshotIndexStore } from '../src/snapshot/index.js';
import type { MachineHandle, MachineSpec, WorkerRecord } from '../src/types.js';

const JWT_SECRET = 'exorig-wave27-live-collab-secret-32chars!';
const SIDECAR_TOKEN = 'sidecar-w27-token-0123456789abcdef012345';

const AWS_LINUX_LARGE_SPEC: MachineSpec = {
  os: 'linux',
  compute: 'cpu-large',
  display: 'headless',
  scratchNvme: false,
  pricing: 'on-demand',
  imageId: '',
  ttlIdleMinutes: 20,
  ttlMaxMinutes: 240,
};

async function waitFor(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 5_000,
  intervalMs = 15,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe('Wave 27: Mid-Turn Interrupt & Steer, Active Wait, SSE Events, Git Sync Modes, Push Mutex & Polish', () => {
  let sidecarServer: http.Server;
  let sidecarWss: WebSocketServer;
  let sidecarHttpUrl = '';
  let sidecarWsUrl = '';

  let sidecarRunning = false;
  let activePromptRelease: ((stopReason: string) => void) | undefined;
  let holdNextPrompt = false;
  let promptDelayMs = 0;
  let cancelCalls = 0;
  let pushInFlightNow = 0;
  let maxConcurrentPushes = 0;
  let pushDelayMs = 0;
  let pushBehavior: 'pushed' | 'no_changes' | 'fail' = 'pushed';
  let syncBehavior: 'merged' | 'conflict' = 'merged';
  const syncPayloads: Array<Record<string, unknown>> = [];
  const executedPrompts: string[] = [];

  before(async () => {
    sidecarWss = new WebSocketServer({ noServer: true });
    sidecarServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/healthz') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }

      if (
        req.method === 'POST' &&
        url.pathname.startsWith('/sessions/') &&
        url.pathname.endsWith('/cancel')
      ) {
        cancelCalls++;
        const wasRunning = sidecarRunning;
        sidecarRunning = false;
        activePromptRelease?.('cancelled');
        activePromptRelease = undefined;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            session_id: 'sess-w27-01',
            cancelled: wasRunning,
            running: false,
            native_session_id: 'native-w27-keep',
            stop_reason: 'cancelled',
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname.startsWith('/sessions/')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            session_id: 'sess-w27-01',
            running: sidecarRunning,
            events: [],
          }),
        );
        return;
      }

      const chunks: Buffer[] = [];
      for await (const c of req) {
        chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      }
      const body = JSON.parse(
        Buffer.concat(chunks).toString('utf8') || '{}',
      ) as Record<string, unknown>;

      if (req.method === 'POST' && url.pathname === '/workspace/push') {
        pushInFlightNow++;
        if (pushInFlightNow > maxConcurrentPushes) {
          maxConcurrentPushes = pushInFlightNow;
        }
        if (pushDelayMs > 0) {
          await new Promise((r) => setTimeout(r, pushDelayMs));
        }
        pushInFlightNow--;

        if (pushBehavior === 'fail') {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'simulated remote push error' }));
          return;
        }
        if (pushBehavior === 'no_changes') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              status: 'no_changes',
              up_to_date: true,
              branch: String(body.branch ?? 'feat/w27-pr'),
              commit_sha: 'abc123456789',
              latest_commit_subject: 'feat: add live steering',
              files_changed: 0,
              remote_url: 'https://github.com/exorig/sample.git',
            }),
          );
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'pushed',
            branch: String(body.branch ?? 'feat/w27-pr'),
            commit_sha: 'abc123456789',
            latest_commit_subject: 'feat: add live steering',
            files_changed: 4,
            remote_url: 'https://github.com/exorig/sample.git',
          }),
        );
        return;
      }

      if (req.method === 'POST' && url.pathname === '/workspace/sync') {
        syncPayloads.push(body);
        if (syncBehavior === 'conflict') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: false,
              status: 'conflict',
              repo_alias: String(body.repo ?? body.alias ?? 'app'),
              repo_dir: '/workspace/app',
              branch: 'feat/w27',
              fetched_ref: 'origin/main',
              head_before: '1111aaaa',
              head_after: '1111aaaa',
              head_sha: '1111aaaa',
              remote_url: 'https://github.com/exorig/sample.git',
              remote_refs_updated: true,
              mode: String(body.mode ?? 'merge'),
              merged: false,
              rebased: false,
              conflict: true,
              message: 'merge conflict integrating origin/main (aborted cleanly)',
            }),
          );
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            status: 'synced',
            repo_alias: String(body.repo ?? body.alias ?? 'app'),
            repo_dir: '/workspace/app',
            branch: 'feat/w27',
            fetched_ref: `origin/${String(body.ref ?? 'main')}`,
            head_before: '1111aaaa',
            head_after: '2222bbbb',
            head_sha: '2222bbbb',
            remote_url: 'https://github.com/exorig/sample.git',
            remote_refs_updated: true,
            mode: String(body.mode ?? 'fetch'),
            merged: body.mode === 'merge',
            rebased: body.mode === 'rebase',
            conflict: false,
            message: 'Merged origin/main into feat/w27',
          }),
        );
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });

    sidecarServer.on('upgrade', (req, socket, head) => {
      sidecarWss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('message', async (raw) => {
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
                result: { sessionId: 'sess-w27-01' },
              }),
            );
          } else if (msg.method === ACP_METHODS.SESSION_PROMPT) {
            const params = (msg.params ?? {}) as {
              prompt?: Array<{ text?: string }>;
            };
            const text = (params.prompt ?? [])
              .map((p) => p.text ?? '')
              .join('\n');
            executedPrompts.push(text);
            sidecarRunning = true;

            let stopReason = 'end_turn';
            if (holdNextPrompt) {
              holdNextPrompt = false;
              stopReason = await new Promise<string>((resolve) => {
                activePromptRelease = resolve;
              });
            } else if (promptDelayMs > 0) {
              await new Promise((r) => setTimeout(r, promptDelayMs));
            }
            sidecarRunning = false;

            ws.send(
              JSON.stringify({
                jsonrpc: JSONRPC_VERSION,
                id: msg.id,
                result: {
                  stopReason,
                  exitCode: 0,
                  output: `done:${text}`,
                },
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
    activePromptRelease?.('cancelled');
    for (const c of sidecarWss.clients) c.terminate();
    await new Promise<void>((resolve) => sidecarWss.close(() => resolve()));
    await new Promise<void>((resolve) => sidecarServer.close(() => resolve()));
  });

  async function buildHarness() {
    const prTitles: string[] = [];
    const provider: MachineProvider = {
      driverName: 'aws-ec2',
      async spawn(tenantId: string, spec: MachineSpec): Promise<MachineHandle> {
        return {
          machineId: 'i-0w27ec2worker1',
          tenantId,
          spec: { ...spec },
          status: 'running',
          actualProvider: 'aws-ec2',
          actual_provider: 'aws-ec2',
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

    const coordinator = new CoordinatorEngine({
      machineProvider: provider,
      snapshotStore: new InMemorySnapshotIndexStore(),
      workerStore: new InMemoryWorkerStore(),
      createPullRequest: async (_tid, params) => {
        prTitles.push(params.title);
        return {
          pr_url: `https://github.com/exorig/sample/pull/${prTitles.length}`,
          pr_number: prTitles.length,
        };
      },
    });
    const server = new ControlPlaneServer({
      coordinator,
      jwtVerifier: new Hs256JwtVerifier(JWT_SECRET),
    });
    const { url } = await server.listen(0);
    const jwtA = signHs256Jwt(
      { sub: 'u-a', tenant_id: 'tnt-w27-a', role: 'admin' },
      JWT_SECRET,
    );
    const jwtB = signHs256Jwt(
      { sub: 'u-b', tenant_id: 'tnt-w27-b', role: 'admin' },
      JWT_SECRET,
    );
    return { url, jwtA, jwtB, coordinator, server, prTitles };
  }

  it('supports mid-turn interrupt, steer, active_prompt queue visibility, active wait, and tenant-scoped SSE events', async () => {
    cancelCalls = 0;
    executedPrompts.length = 0;
    holdNextPrompt = false;
    promptDelayMs = 0;

    const h = await buildHarness();
    const sseAbortA = new AbortController();
    const sseAbortB = new AbortController();
    const sseEventsA: Array<{ event: string; data: Record<string, unknown> }> = [];
    const sseEventsB: Array<{ event: string; data: Record<string, unknown> }> = [];

    const startSseReader = async (
      jwt: string,
      signal: AbortSignal,
      sink: Array<{ event: string; data: Record<string, unknown> }>,
    ) => {
      const res = await fetch(`${h.url}/api/v1/events`, {
        headers: { Authorization: `Bearer ${jwt}` },
        signal,
      });
      assert.equal(res.status, 200);
      assert.ok(res.headers.get('content-type')?.includes('text/event-stream'));
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      void (async () => {
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            const blocks = buf.split('\n\n');
            buf = blocks.pop() ?? '';
            for (const block of blocks) {
              if (!block.trim() || block.startsWith(':')) continue;
              const lines = block.split('\n');
              const evLine = lines.find((l) => l.startsWith('event:'));
              const dataLine = lines.find((l) => l.startsWith('data:'));
              if (evLine && dataLine) {
                sink.push({
                  event: evLine.slice(6).trim(),
                  data: JSON.parse(dataLine.slice(5).trim()) as Record<
                    string,
                    unknown
                  >,
                });
              }
            }
          }
        } catch {
          // aborted cleanly in finally
        }
      })();
    };

    try {
      await startSseReader(h.jwtA, sseAbortA.signal, sseEventsA);
      await startSseReader(h.jwtB, sseAbortB.signal, sseEventsB);

      const spawnRes = await fetch(`${h.url}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${h.jwtA}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'wrk-w27-collab',
          agentProfile: 'claude-code',
          machineSpec: AWS_LINUX_LARGE_SPEC,
          objective: '',
        }),
      });
      assert.equal(spawnRes.status, 201);
      const { worker } = (await spawnRes.json()) as { worker: WorkerRecord };
      // AWS EC2 c7i.2xlarge hourly rate always exposed on WorkerRecord!
      assert.equal(worker.hourly_rate_usd, 0.357);
      assert.equal(worker.hourlyRateUsd, 0.357);

      // 1. Start a held prompt -> inspect GET /queue for active_prompt + pending!
      holdNextPrompt = true;
      const inFlightPrompt = fetch(
        `${h.url}/api/v1/workers/wrk-w27-collab/prompt`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${h.jwtA}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ prompt: 'Long refactor task in progress' }),
        },
      );

      await waitFor(() => Boolean(activePromptRelease));

      // Queue another item while active turn is running
      await fetch(`${h.url}/api/v1/workers/wrk-w27-collab/queue`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${h.jwtA}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ prompt: 'Queued item #1' }),
      });

      const qRes = await fetch(
        `${h.url}/api/v1/workers/wrk-w27-collab/queue`,
        { headers: { Authorization: `Bearer ${h.jwtA}` } },
      );
      const qData = (await qRes.json()) as {
        active_turn: boolean;
        active_prompt: {
          prompt: string;
          preview: string;
          started_at: string;
          elapsed_sec: number;
        } | null;
        pending: Array<{ prompt: string }>;
      };
      assert.equal(qData.active_turn, true);
      assert.equal(
        qData.active_prompt?.prompt,
        'Long refactor task in progress',
      );
      assert.ok(qData.active_prompt?.started_at);
      assert.equal(qData.pending.length, 1);
      assert.equal(qData.pending[0].prompt, 'Queued item #1');

      // 2. Interrupt active turn cleanly via POST /interrupt
      const intRes = await fetch(
        `${h.url}/api/v1/workers/wrk-w27-collab/interrupt`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${h.jwtA}` },
        },
      );
      assert.equal(intRes.status, 200);
      const intData = (await intRes.json()) as {
        worker_id: string;
        interrupted: boolean;
        active_turn: boolean;
      };
      assert.equal(intData.interrupted, true);
      assert.equal(intData.active_turn, false);
      assert.equal(cancelCalls, 1);

      await inFlightPrompt;
      // Wait for queued item #1 to finish draining
      await waitFor(() => executedPrompts.includes('Queued item #1'));

      // 3. Steer mid-turn: start held turn, then POST /steer -> interrupts & executes steer prompt!
      holdNextPrompt = true;
      const inFlight2 = fetch(
        `${h.url}/api/v1/workers/wrk-w27-collab/prompt`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${h.jwtA}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ prompt: 'Wrong direction task' }),
        },
      );
      await waitFor(() => Boolean(activePromptRelease));

      const steerRes = await fetch(
        `${h.url}/api/v1/workers/wrk-w27-collab/steer`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${h.jwtA}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ prompt: 'Pivot to clean solution instead' }),
        },
      );
      assert.equal(steerRes.status, 200);
      const steerData = (await steerRes.json()) as {
        steered: boolean;
        mode: string;
        interrupted_previous: boolean;
      };
      assert.equal(steerData.steered, true);
      assert.equal(steerData.interrupted_previous, true);
      await inFlight2;
      await waitFor(() =>
        executedPrompts.includes('Pivot to clean solution instead'),
      );

      // 4. Active GET /wait blocks until delayed turn finishes and returns rich summary
      promptDelayMs = 80;
      const delayedTurn = fetch(
        `${h.url}/api/v1/workers/wrk-w27-collab/prompt`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${h.jwtA}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ prompt: 'Timed turn for wait test' }),
        },
      );
      await waitFor(
        () =>
          h.coordinator.getPromptQueue('tnt-w27-a', 'wrk-w27-collab')
            .active_turn,
      );

      const waitRes = await fetch(
        `${h.url}/api/v1/workers/wrk-w27-collab/wait?timeout_sec=10&include_queue=false`,
        { headers: { Authorization: `Bearer ${h.jwtA}` } },
      );
      assert.equal(waitRes.status, 200);
      const waitData = (await waitRes.json()) as {
        timed_out: boolean;
        active_turn: boolean;
        last_turn_status: string;
        last_result_summary: string;
        elapsed_ms: number;
      };
      assert.equal(waitData.timed_out, false);
      assert.equal(waitData.active_turn, false);
      assert.equal(waitData.last_turn_status, 'completed');
      assert.ok(waitData.last_result_summary.includes('Timed turn for wait test'));
      await delayedTurn;

      // 5. SSE events delivered to Tenant A ONLY (zero cross-tenant leakage to Tenant B!)
      await waitFor(() =>
        sseEventsA.some((e) => e.event === 'turn_completed'),
      );
      assert.ok(sseEventsA.some((e) => e.event === 'turn_started'));
      assert.ok(sseEventsA.some((e) => e.event === 'turn_interrupted'));
      assert.equal(sseEventsB.length, 0, 'Tenant B must receive zero events from Tenant A');
    } finally {
      promptDelayMs = 0;
      sseAbortA.abort();
      sseAbortB.abort();
      await h.server.close();
    }
  });

  it('serializes concurrent pushes via per-worker mutex, tracks accurate push status, formats clean auto PR titles, and supports sync merge/conflict modes', async () => {
    pushInFlightNow = 0;
    maxConcurrentPushes = 0;
    pushDelayMs = 25;
    pushBehavior = 'pushed';
    syncBehavior = 'merged';
    syncPayloads.length = 0;

    const h = await buildHarness();
    try {
      await fetch(`${h.url}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${h.jwtA}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'wrk-w27-push-sync',
          agentProfile: 'claude-code',
          machineSpec: AWS_LINUX_LARGE_SPEC,
          objective:
            'Very long raw prompt text that should NEVER appear verbatim as the automated pull request title on GitHub',
        }),
      });

      // 1. Concurrent pushes serialize cleanly via per-worker mutex (maxConcurrentPushes === 1)
      const [p1, p2] = await Promise.all([
        fetch(`${h.url}/api/v1/workers/wrk-w27-push-sync/push`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${h.jwtA}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            branch: 'feat/w27-pr',
            committed_only: true,
            create_pr: true,
          }),
        }),
        fetch(`${h.url}/api/v1/workers/wrk-w27-push-sync/push`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${h.jwtA}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            branch: 'feat/w27-pr',
            committed_only: true,
            create_pr: false,
          }),
        }),
      ]);
      assert.equal(p1.status, 200);
      assert.equal(p2.status, 200);
      assert.equal(maxConcurrentPushes, 1, 'concurrent pushes must be serialized per worker');

      // Clean PR title derived from [<branch>] <latest_commit_subject>, NEVER raw prompt!
      assert.equal(h.prTitles.length, 1);
      assert.equal(h.prTitles[0], '[feat/w27-pr] feat: add live steering');

      let w = h.coordinator.getWorker('tnt-w27-a', 'wrk-w27-push-sync');
      assert.equal(w?.last_push_status, 'pushed');
      assert.ok(w?.last_push_at);
      assert.equal(w?.last_push_error, undefined);

      // 2. Push failure persists last_push_status='failed' + last_push_error
      pushDelayMs = 0;
      pushBehavior = 'fail';
      const failPush = await fetch(
        `${h.url}/api/v1/workers/wrk-w27-push-sync/push`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${h.jwtA}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ branch: 'feat/w27-pr' }),
        },
      );
      assert.equal(failPush.status, 400);
      w = h.coordinator.getWorker('tnt-w27-a', 'wrk-w27-push-sync');
      assert.equal(w?.last_push_status, 'failed');
      assert.ok(w?.last_push_error?.includes('simulated remote push error'));

      // 3. Subsequent no_changes / up_to_date push succeeds cleanly AND clears last_push_error!
      pushBehavior = 'no_changes';
      const upToDateRes = await fetch(
        `${h.url}/api/v1/workers/wrk-w27-push-sync/push`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${h.jwtA}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            branch: 'feat/w27-pr',
            committed_only: true,
            create_pr: true,
          }),
        },
      );
      assert.equal(upToDateRes.status, 200);
      const upToDateBody = (await upToDateRes.json()) as {
        status: string;
        up_to_date: boolean;
      };
      assert.equal(upToDateBody.status, 'no_changes');
      assert.equal(upToDateBody.up_to_date, true);
      w = h.coordinator.getWorker('tnt-w27-a', 'wrk-w27-push-sync');
      assert.equal(w?.last_push_status, 'no_changes');
      assert.equal(w?.last_push_error, undefined);

      // 4. Upgraded POST /sync with mode='merge' + conflict response
      const mergeSyncRes = await fetch(
        `${h.url}/api/v1/workers/wrk-w27-push-sync/sync`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${h.jwtA}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ repo: 'app', mode: 'merge', ref: 'main' }),
        },
      );
      assert.equal(mergeSyncRes.status, 200);
      const mergeSync = (await mergeSyncRes.json()) as {
        ok: boolean;
        mode: string;
        merged: boolean;
        conflict: boolean;
        head_before: string;
        head_after: string;
      };
      assert.equal(mergeSync.ok, true);
      assert.equal(mergeSync.mode, 'merge');
      assert.equal(mergeSync.merged, true);
      assert.equal(mergeSync.conflict, false);
      assert.equal(mergeSync.head_before, '1111aaaa');
      assert.equal(mergeSync.head_after, '2222bbbb');
      assert.equal(syncPayloads[0].mode, 'merge');
      assert.equal(syncPayloads[0].ref, 'main');

      syncBehavior = 'conflict';
      const conflictSyncRes = await fetch(
        `${h.url}/api/v1/workers/wrk-w27-push-sync/sync`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${h.jwtA}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ repo: 'app', mode: 'merge', ref: 'main' }),
        },
      );
      assert.equal(conflictSyncRes.status, 200);
      const conflictSync = (await conflictSyncRes.json()) as {
        ok: boolean;
        conflict: boolean;
      };
      assert.equal(conflictSync.ok, false);
      assert.equal(conflictSync.conflict, true);
    } finally {
      pushDelayMs = 0;
      await h.server.close();
    }
  });
});
