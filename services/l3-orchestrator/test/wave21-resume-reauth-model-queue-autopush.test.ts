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
import {
  InMemoryByokVault,
  InMemoryTenantStore,
  NoopIdentityAdmin,
  TenantService,
} from '../src/tenants/index.js';
import type {
  MachineHandle,
  MachineSpec,
  WorkerLogsResponse,
  WorkerRecord,
} from '../src/types.js';

const JWT_SECRET = 'exorig-wave21-test-jwt-secret-32chars!!';
const SIDECAR_TOKEN = 'sidecar-w21-token-0123456789abcdef0123456789';
const OPENAI_SECRET = 'sk-proj-openai-codex-secret-w21-aaaa';
const ANTHROPIC_SECRET = 'sk-ant-oat01-claude-secret-w21-bbbb';

async function waitFor(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 5_000,
  intervalMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe('Wave 21 Track B: Resume Credential Re-Selection, Model/Effort Config, Prompt Queue & Auto-Push', () => {
  let sidecarServer: http.Server;
  let sidecarWss: WebSocketServer;
  let sidecarHttpUrl = '';
  let sidecarWsUrl = '';

  const injectedCreds: Array<{
    provider: string;
    auth_mode: string;
    secret_payload: string;
  }> = [];
  const pushCalls: Array<Record<string, unknown>> = [];
  const acpCalls: Array<{
    method: string;
    params: Record<string, unknown>;
  }> = [];
  let sessionCounter = 0;
  let activePromptCount = 0;
  let maxConcurrentPrompts = 0;
  let promptDelayMs = 0;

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

      const chunks: Buffer[] = [];
      for await (const c of req) {
        chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      }
      const body = JSON.parse(
        Buffer.concat(chunks).toString('utf8') || '{}',
      ) as Record<string, unknown>;

      if (req.method === 'POST' && url.pathname === '/credentials') {
        injectedCreds.push({
          provider: String(body.provider ?? ''),
          auth_mode: String(body.auth_mode ?? ''),
          secret_payload: String(body.secret_payload ?? ''),
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/workspace/push') {
        pushCalls.push(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'pushed',
            branch: String(body.branch ?? 'exorig/default'),
            commit_sha: `sha-${pushCalls.length.toString().padStart(4, '0')}`,
            files_changed: 2,
            remote_url: 'https://github.com/exorig/sample-repo.git',
          }),
        );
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
        ws.on('message', async (raw) => {
          const msg = JSON.parse(raw.toString('utf8')) as JsonRpcMessage;
          if (!isJsonRpcRequest(msg)) return;
          const params = (msg.params ?? {}) as Record<string, unknown>;
          acpCalls.push({ method: msg.method, params });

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
            sessionCounter++;
            const profile = String(params.profile ?? 'agent');
            ws.send(
              JSON.stringify({
                jsonrpc: JSONRPC_VERSION,
                id: msg.id,
                result: { sessionId: `sess-${profile}-${sessionCounter}` },
              }),
            );
          } else if (msg.method === ACP_METHODS.SESSION_LOAD) {
            ws.send(
              JSON.stringify({
                jsonrpc: JSONRPC_VERSION,
                id: msg.id,
                result: {
                  sessionId: String(params.sessionId ?? 'sess-loaded'),
                },
              }),
            );
          } else if (msg.method === ACP_METHODS.SESSION_PROMPT) {
            activePromptCount++;
            if (activePromptCount > maxConcurrentPrompts) {
              maxConcurrentPrompts = activePromptCount;
            }
            if (promptDelayMs > 0) {
              await new Promise((r) => setTimeout(r, promptDelayMs));
            }
            activePromptCount--;

            const blocks = Array.isArray(params.prompt)
              ? (params.prompt as Array<{ text?: string }>)
              : [];
            const promptText = blocks.map((b) => b.text ?? '').join('\n');

            if (promptText.includes('FAIL_TURN')) {
              ws.send(
                JSON.stringify({
                  jsonrpc: JSONRPC_VERSION,
                  id: msg.id,
                  result: { stopReason: 'error', exitCode: 1 },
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
    for (const client of sidecarWss.clients) {
      client.terminate();
    }
    sidecarWss.close();
    await new Promise<void>((resolve) => sidecarServer.close(() => resolve()));
  });

  async function buildTestHarness() {
    const tenantStore = new InMemoryTenantStore();
    const byokVault = new InMemoryByokVault();
    const tenantService = new TenantService({
      store: tenantStore,
      byokVault,
      identityAdmin: new NoopIdentityAdmin(),
    });

    const tenantId = 'tenant-w21';
    const token = signHs256Jwt(
      {
        sub: 'admin-w21',
        email: 'admin@w21.local',
        tenant_id: tenantId,
        role: 'admin',
        exp: Math.floor(Date.now() / 1000) + 3600,
      },
      JWT_SECRET,
    );
    const claims = {
      sub: 'admin-w21',
      email: 'admin@w21.local',
      tenantId,
      role: 'admin',
    };

    const openaiCred = await tenantService.createCredential(claims, {
      provider: 'openai',
      auth_mode: 'api_key',
      label: 'Codex Primary Key',
      secret_value: OPENAI_SECRET,
      is_default: true,
    });
    const claudeCred = await tenantService.createCredential(claims, {
      provider: 'anthropic',
      auth_mode: 'oauth_token',
      label: 'Claude Pro OAuth',
      secret_value: ANTHROPIC_SECRET,
      is_default: true,
    });

    const defaultSpec: MachineSpec = {
      os: 'linux',
      compute: 'cpu-small',
      display: 'headless',
      scratchNvme: false,
      pricing: 'on-demand',
      imageId: '',
      ttlIdleMinutes: 20,
      ttlMaxMinutes: 60,
    };

    let machineCounter = 0;
    const machineProvider: MachineProvider = {
      driverName: 'modal',
      async spawn(tid: string, spec: MachineSpec): Promise<MachineHandle> {
        machineCounter++;
        return {
          machineId: `mach-w21-${machineCounter}`,
          tenantId: tid,
          actualProvider: 'modal',
          actual_provider: 'modal',
          status: 'running',
          spec: { ...spec },
          sidecarWsUrl,
          sidecarHttpUrl,
          sidecarAuthToken: SIDECAR_TOKEN,
          createdAt: new Date().toISOString(),
        };
      },
      async start(machineId: string): Promise<MachineHandle> {
        return {
          machineId,
          tenantId,
          actualProvider: 'modal',
          actual_provider: 'modal',
          status: 'running',
          spec: { ...defaultSpec },
          sidecarWsUrl,
          sidecarHttpUrl,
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
      async getDisplayStreamUrl(machineId: string) {
        return {
          machineId,
          url: 'https://mock/stream',
          expiresAt: new Date().toISOString(),
          protocol: 'nice-dcv',
        };
      },
      async stop() {},
      async destroy() {},
    };

    const workerStore = new InMemoryWorkerStore();
    const prCalls: Array<{
      gitUrl: string;
      head: string;
      base: string;
      title: string;
      draft?: boolean;
    }> = [];

    const coordinator: CoordinatorEngine = new CoordinatorEngine({
      machineProvider,
      snapshotStore: new InMemorySnapshotIndexStore(),
      workerStore,
      resolveCredentialPayload: async (tid, agentProfile, credentialId) =>
        tenantService.resolveCredentialPayloadForWorker(
          tid,
          agentProfile,
          credentialId,
        ),
      selectFailoverCredential: async (tid, agentProfile, excludeIds) => {
        const activeCounts = coordinator.countActiveWorkersByCredential(tid);
        return tenantService.selectCredentialForWorker(
          tid,
          agentProfile,
          'auto',
          activeCounts,
          excludeIds,
        );
      },
      markCredentialRateLimited: async (tid, credentialId, cooldownSeconds) =>
        tenantService.markCredentialRateLimited(
          tid,
          credentialId,
          cooldownSeconds,
        ),
      createPullRequest: async (_tid, input) => {
        prCalls.push({
          gitUrl: input.gitUrl,
          head: input.head,
          base: input.base,
          title: input.title,
          draft: input.draft,
        });
        return {
          pr_url: `https://github.com/exorig/sample-repo/pull/${prCalls.length}`,
          pr_number: prCalls.length,
        };
      },
    });

    const server = new ControlPlaneServer({
      coordinator,
      jwtVerifier: new Hs256JwtVerifier(JWT_SECRET),
      tenantService,
    });
    const { url: apiBase } = await server.listen(0);

    return {
      tenantId,
      token,
      apiBase,
      defaultSpec,
      openaiCred,
      claudeCred,
      workerStore,
      coordinator,
      server,
      prCalls,
    };
  }

  it('re-selects matching credential and clears stale session ID when resuming with a different agentProfile', async () => {
    injectedCreds.length = 0;
    acpCalls.length = 0;

    const h = await buildTestHarness();
    try {
      const spawnResp = await fetch(`${h.apiBase}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${h.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          agentProfile: 'codex',
          machineSpec: h.defaultSpec,
          objective: 'Implement initial feature with codex',
        }),
      });
      assert.equal(spawnResp.status, 201);
      const { worker: codexWorker } = (await spawnResp.json()) as {
        worker: WorkerRecord;
      };
      assert.equal(codexWorker.agentProfile, 'codex');
      assert.equal(codexWorker.credential_id, h.openaiCred.credential_id);
      assert.equal(codexWorker.credential_label, 'Codex Primary Key');
      const codexSessionId = codexWorker.acpSessionId;
      assert.ok(codexSessionId?.startsWith('sess-codex-'));
      assert.equal(injectedCreds.length, 1);
      assert.equal(injectedCreds[0].provider, 'openai');
      assert.equal(injectedCreds[0].secret_payload, OPENAI_SECRET);

      const stopResp = await fetch(
        `${h.apiBase}/api/v1/workers/${codexWorker.workerId}/stop`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${h.token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({}),
        },
      );
      assert.equal(stopResp.status, 200);

      // Resume switching from codex -> claude-code
      const resumeResp = await fetch(
        `${h.apiBase}/api/v1/workers/${codexWorker.workerId}/resume`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${h.token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            agentProfile: 'claude-code',
          }),
        },
      );
      assert.equal(resumeResp.status, 200);
      const resumeBody = await resumeResp.text();
      assert.ok(!resumeBody.includes(OPENAI_SECRET), 'must never leak OpenAI secret');
      assert.ok(!resumeBody.includes(ANTHROPIC_SECRET), 'must never leak Anthropic secret');

      const { worker: claudeWorker } = JSON.parse(resumeBody) as {
        worker: WorkerRecord;
      };
      assert.equal(claudeWorker.agentProfile, 'claude-code');
      assert.equal(claudeWorker.credential_id, h.claudeCred.credential_id);
      assert.equal(claudeWorker.credential_label, 'Claude Pro OAuth');
      assert.equal(claudeWorker.resumeMode, 'handoff_fallback');
      assert.notEqual(claudeWorker.acpSessionId, codexSessionId);
      assert.ok(claudeWorker.acpSessionId?.startsWith('sess-claude-code-'));

      // Sidecar must receive Anthropic OAuth secret (not stale OpenAI key!)
      assert.equal(injectedCreds.length, 2);
      assert.equal(injectedCreds[1].provider, 'anthropic');
      assert.equal(injectedCreds[1].auth_mode, 'oauth_subscription');
      assert.equal(injectedCreds[1].secret_payload, ANTHROPIC_SECRET);

      // Verify logs also leak zero plaintext secrets
      const logsResp = await fetch(
        `${h.apiBase}/api/v1/workers/${codexWorker.workerId}/logs`,
        { headers: { Authorization: `Bearer ${h.token}` } },
      );
      const logsText = await logsResp.text();
      assert.ok(!logsText.includes(OPENAI_SECRET));
      assert.ok(!logsText.includes(ANTHROPIC_SECRET));
    } finally {
      await h.server.close();
    }
  });

  it('forwards model and effort on spawn, per-prompt override, and resume, and persists in WorkerStore', async () => {
    acpCalls.length = 0;

    const h = await buildTestHarness();
    try {
      const spawnResp = await fetch(`${h.apiBase}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${h.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          agentProfile: 'claude-code',
          model: 'claude-opus-4-7',
          effort: 'high',
          machineSpec: h.defaultSpec,
          objective: 'Design module interfaces',
        }),
      });
      assert.equal(spawnResp.status, 201);
      const { worker } = (await spawnResp.json()) as { worker: WorkerRecord };
      assert.equal(worker.model, 'claude-opus-4-7');
      assert.equal(worker.effort, 'high');

      // Persisted in WorkerStore
      const stored = await h.workerStore.getWorker(h.tenantId, worker.workerId);
      assert.equal(stored?.record.model, 'claude-opus-4-7');
      assert.equal(stored?.record.effort, 'high');

      // ACP session/new and initial session/prompt received model & effort
      const sessionNewCall = acpCalls.find((c) => c.method === ACP_METHODS.SESSION_NEW);
      assert.equal(sessionNewCall?.params.model, 'claude-opus-4-7');
      assert.equal(sessionNewCall?.params.effort, 'high');

      const initialPromptCall = acpCalls.find(
        (c) => c.method === ACP_METHODS.SESSION_PROMPT,
      );
      assert.equal(initialPromptCall?.params.model, 'claude-opus-4-7');
      assert.equal(initialPromptCall?.params.effort, 'high');

      // Per-prompt override
      const overrideResp = await fetch(
        `${h.apiBase}/api/v1/workers/${worker.workerId}/prompt`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${h.token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            prompt: 'Quick lint fix',
            model: 'claude-sonnet-4-6',
            effort: 'medium',
          }),
        },
      );
      assert.equal(overrideResp.status, 200);
      const promptCallsAfterOverride = acpCalls.filter(
        (c) => c.method === ACP_METHODS.SESSION_PROMPT,
      );
      const lastPrompt = promptCallsAfterOverride[promptCallsAfterOverride.length - 1];
      assert.equal(lastPrompt.params.model, 'claude-sonnet-4-6');
      assert.equal(lastPrompt.params.effort, 'medium');

      // Next prompt without override falls back to worker defaults
      const defaultResp = await fetch(
        `${h.apiBase}/api/v1/workers/${worker.workerId}/prompt`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${h.token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ prompt: 'Deep architecture pass' }),
        },
      );
      assert.equal(defaultResp.status, 200);
      const promptCallsAfterDefault = acpCalls.filter(
        (c) => c.method === ACP_METHODS.SESSION_PROMPT,
      );
      const defaultPrompt =
        promptCallsAfterDefault[promptCallsAfterDefault.length - 1];
      assert.equal(defaultPrompt.params.model, 'claude-opus-4-7');
      assert.equal(defaultPrompt.params.effort, 'high');

      // Stop & resume with updated effort: 'max'
      await fetch(`${h.apiBase}/api/v1/workers/${worker.workerId}/stop`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${h.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
      });

      const resumeResp = await fetch(
        `${h.apiBase}/api/v1/workers/${worker.workerId}/resume`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${h.token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model: 'claude-opus-4-7',
            effort: 'max',
          }),
        },
      );
      assert.equal(resumeResp.status, 200);
      const { worker: resumed } = (await resumeResp.json()) as {
        worker: WorkerRecord;
      };
      assert.equal(resumed.model, 'claude-opus-4-7');
      assert.equal(resumed.effort, 'max');

      const storedResumed = await h.workerStore.getWorker(
        h.tenantId,
        worker.workerId,
      );
      assert.equal(storedResumed?.record.effort, 'max');

      const loadCall = acpCalls.find((c) => c.method === ACP_METHODS.SESSION_LOAD);
      assert.equal(loadCall?.params.model, 'claude-opus-4-7');
      assert.equal(loadCall?.params.effort, 'max');
    } finally {
      await h.server.close();
    }
  });

  it('drains queued prompts sequentially, pauses cleanly on turn error, and supports GET/DELETE /queue', async () => {
    acpCalls.length = 0;
    maxConcurrentPrompts = 0;
    promptDelayMs = 15;

    const h = await buildTestHarness();
    try {
      const spawnResp = await fetch(`${h.apiBase}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${h.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          agentProfile: 'claude-code',
          model: 'claude-opus-4-7',
          effort: 'high',
          machineSpec: h.defaultSpec,
          objective: '',
        }),
      });
      assert.equal(spawnResp.status, 201);
      const { worker } = (await spawnResp.json()) as { worker: WorkerRecord };

      // Enqueue 3 prompts (with per-item model/effort on #2)
      const enqueueResp = await fetch(
        `${h.apiBase}/api/v1/workers/${worker.workerId}/queue`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${h.token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            prompts: [
              'STEP_1: scaffold parser',
              {
                prompt: 'STEP_2: add unit tests',
                model: 'claude-sonnet-4-6',
                effort: 'medium',
              },
              'STEP_3: finalize docs',
            ],
          }),
        },
      );
      assert.equal(enqueueResp.status, 200);
      const enqData = (await enqueueResp.json()) as {
        queued: number;
        queue: Array<{ prompt: string }>;
      };
      assert.equal(enqData.queued, 3);

      // Wait for background drain to execute all 3 prompts sequentially
      await waitFor(async () => {
        const res = await fetch(
          `${h.apiBase}/api/v1/workers/${worker.workerId}/queue`,
          { headers: { Authorization: `Bearer ${h.token}` } },
        );
        const body = (await res.json()) as {
          active_turn: boolean;
          queue: unknown[];
        };
        return !body.active_turn && body.queue.length === 0;
      });

      assert.equal(maxConcurrentPrompts, 1, 'queue must execute strictly sequentially');
      const executedPrompts = acpCalls
        .filter((c) => c.method === ACP_METHODS.SESSION_PROMPT)
        .map((c) => ({
          text: ((c.params.prompt as Array<{ text?: string }>) ?? [])
            .map((p) => p.text ?? '')
            .join(''),
          model: c.params.model,
          effort: c.params.effort,
        }));
      assert.deepEqual(
        executedPrompts.map((p) => p.text),
        [
          'STEP_1: scaffold parser',
          'STEP_2: add unit tests',
          'STEP_3: finalize docs',
        ],
      );
      assert.equal(executedPrompts[0].model, 'claude-opus-4-7');
      assert.equal(executedPrompts[1].model, 'claude-sonnet-4-6');
      assert.equal(executedPrompts[1].effort, 'medium');
      assert.equal(executedPrompts[2].model, 'claude-opus-4-7');

      // Now test error halt: prompt 1 returns stopReason: 'error', prompts 2 & 3 stay queued!
      acpCalls.length = 0;
      const failQueueResp = await fetch(
        `${h.apiBase}/api/v1/workers/${worker.workerId}/queue`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${h.token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            prompts: [
              'FAIL_TURN: broken step',
              'AFTER_FAIL_1: must not run',
              'AFTER_FAIL_2: must not run',
            ],
          }),
        },
      );
      assert.equal(failQueueResp.status, 200);

      // Wait until FAIL_TURN has executed and active_turn is false
      await waitFor(async () => {
        const hasExecutedFail = acpCalls.some(
          (c) => c.method === ACP_METHODS.SESSION_PROMPT,
        );
        if (!hasExecutedFail) return false;
        const res = await fetch(
          `${h.apiBase}/api/v1/workers/${worker.workerId}/queue`,
          { headers: { Authorization: `Bearer ${h.token}` } },
        );
        const body = (await res.json()) as {
          active_turn: boolean;
          queue: Array<{ prompt: string }>;
        };
        return !body.active_turn;
      });

      // Give event loop a brief tick to verify nothing else dequeues
      await new Promise((r) => setTimeout(r, 40));

      const afterErrorPrompts = acpCalls.filter(
        (c) => c.method === ACP_METHODS.SESSION_PROMPT,
      );
      assert.equal(afterErrorPrompts.length, 1, 'queue must pause on turn error');

      const queueStateResp = await fetch(
        `${h.apiBase}/api/v1/workers/${worker.workerId}/queue`,
        { headers: { Authorization: `Bearer ${h.token}` } },
      );
      const queueState = (await queueStateResp.json()) as {
        active_turn: boolean;
        queue: Array<{ prompt: string }>;
      };
      assert.equal(queueState.queue.length, 2);
      assert.equal(queueState.queue[0].prompt, 'AFTER_FAIL_1: must not run');
      assert.equal(queueState.queue[1].prompt, 'AFTER_FAIL_2: must not run');

      // Logs should mention Queue paused
      const logsResp = await fetch(
        `${h.apiBase}/api/v1/workers/${worker.workerId}/logs`,
        { headers: { Authorization: `Bearer ${h.token}` } },
      );
      const logsData = (await logsResp.json()) as WorkerLogsResponse;
      assert.ok(
        logsData.entries.some(
          (e) => e.level === 'error' && e.message.includes('Queue paused'),
        ),
        'should log Queue paused error entry',
      );

      // DELETE /queue clears the 2 remaining items
      const deleteResp = await fetch(
        `${h.apiBase}/api/v1/workers/${worker.workerId}/queue`,
        {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${h.token}` },
        },
      );
      assert.equal(deleteResp.status, 200);
      const deleted = (await deleteResp.json()) as {
        cleared: number;
        queue: unknown[];
      };
      assert.equal(deleted.cleared, 2);
      assert.deepEqual(deleted.queue, []);
    } finally {
      promptDelayMs = 0;
      await h.server.close();
    }
  });

  it('forwards committed_only on manual /push and auto-pushes after every successful turn (creating Draft PR once, skipping error turns)', async () => {
    pushCalls.length = 0;
    acpCalls.length = 0;

    const h = await buildTestHarness();
    try {
      // 1. Spawn worker with auto_push_branch + auto_push_committed_only
      const spawnResp = await fetch(`${h.apiBase}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${h.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          agentProfile: 'claude-code',
          auto_push_branch: 'feat/w21-auto',
          auto_push_committed_only: true,
          auto_push_create_pr: true,
          machineSpec: h.defaultSpec,
          objective: 'Implement auto-push turn 1',
        }),
      });
      assert.equal(spawnResp.status, 201);
      const { worker } = (await spawnResp.json()) as { worker: WorkerRecord };
      assert.equal(worker.auto_push_branch, 'feat/w21-auto');
      assert.equal(worker.auto_push_committed_only, true);
      assert.equal(worker.last_pushed_branch, 'feat/w21-auto');
      assert.equal(
        worker.last_pr_url,
        'https://github.com/exorig/sample-repo/pull/1',
      );

      // Turn 1 auto-pushed with committed_only: true and created 1 Draft PR
      assert.equal(pushCalls.length, 1);
      assert.equal(pushCalls[0].branch, 'feat/w21-auto');
      assert.equal(pushCalls[0].committed_only, true);
      assert.equal(h.prCalls.length, 1);
      assert.equal(h.prCalls[0].draft, true);
      assert.equal(h.prCalls[0].head, 'feat/w21-auto');

      // 2. Turn 2 succeeds -> auto-pushes again, does NOT open a second PR!
      const turn2Resp = await fetch(
        `${h.apiBase}/api/v1/workers/${worker.workerId}/prompt`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${h.token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ prompt: 'Implement auto-push turn 2' }),
        },
      );
      assert.equal(turn2Resp.status, 200);
      assert.equal(pushCalls.length, 2);
      assert.equal(pushCalls[1].branch, 'feat/w21-auto');
      assert.equal(pushCalls[1].committed_only, true);
      assert.equal(h.prCalls.length, 1, 'should not create duplicate PR once last_pr_url exists');

      // 3. Turn 3 fails (stopReason: 'error') -> auto-push is SKIPPED!
      const turn3Resp = await fetch(
        `${h.apiBase}/api/v1/workers/${worker.workerId}/prompt`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${h.token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ prompt: 'FAIL_TURN should not auto-push' }),
        },
      );
      assert.equal(turn3Resp.status, 200);
      assert.equal(pushCalls.length, 2, 'must skip auto-push when turn ends in error');

      // 4. Manual POST /api/v1/workers/:id/push with committed_only: true
      const manualPushResp = await fetch(
        `${h.apiBase}/api/v1/workers/${worker.workerId}/push`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${h.token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            branch: 'feat/manual-committed',
            committed_only: true,
            create_pr: false,
          }),
        },
      );
      assert.equal(manualPushResp.status, 200);
      assert.equal(pushCalls.length, 3);
      assert.equal(pushCalls[2].branch, 'feat/manual-committed');
      assert.equal(pushCalls[2].committed_only, true);
      assert.equal(h.prCalls.length, 1);
    } finally {
      await h.server.close();
    }
  });
});
