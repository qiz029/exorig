import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import WebSocket from 'ws';
import {
  ControlPlaneServer,
  CoordinatorEngine,
  Hs256JwtVerifier,
  signHs256Jwt,
  type ApprovalEvent,
} from '../src/coordinator/index.js';
import { MockMachineProvider } from '../src/machines/index.js';
import { InMemorySnapshotIndexStore } from '../src/snapshot/index.js';
import type { MachineSpec, WorkerRecord } from '../src/types.js';
import { MockAcpServer } from './mock-acp-server.js';

const JWT_SECRET = 'exorig-test-jwt-signing-secret-32chars!';

const linuxCpuSpec: MachineSpec = {
  os: 'linux',
  compute: 'cpu-small',
  display: 'headless',
  scratchNvme: false,
  pricing: 'spot',
  imageId: 'ami-linux-headless-001',
  ttlIdleMinutes: 20,
  ttlMaxMinutes: 240,
};

const winGpuSpec: MachineSpec = {
  os: 'windows',
  compute: 'gpu-l4',
  display: 'virtual-gui',
  scratchNvme: true,
  pricing: 'spot',
  imageId: 'ami-win-vgui-001',
  ttlIdleMinutes: 20,
  ttlMaxMinutes: 240,
};

describe('Coordinator E2E: session/load resume, cross-agent handoff.json, GPU approval pause, and Control Plane API', () => {
  const claudeServer = new MockAcpServer({
    agentName: 'claude-code',
    loadSession: true,
  });
  const codexServer = new MockAcpServer({
    agentName: 'codex',
    loadSession: true,
  });
  const antigravityServer = new MockAcpServer({
    agentName: 'antigravity',
    loadSession: false,
  });

  let claudeUrl = '';
  let codexUrl = '';
  let antigravityUrl = '';
  let activeServerUrl = '';

  before(async () => {
    claudeUrl = await claudeServer.start();
    codexUrl = await codexServer.start();
    antigravityUrl = await antigravityServer.start();
    activeServerUrl = claudeUrl;
  });

  after(async () => {
    await Promise.all([
      claudeServer.stop(),
      codexServer.stop(),
      antigravityServer.stop(),
    ]);
  });

  it('resumes same agent via ACP session/load and falls back to session/new + handoff.json on cross-agent handoff', async () => {
    const machineProvider = new MockMachineProvider({
      sidecarUrlFactory: () => activeServerUrl,
    });
    const snapshotStore = new InMemorySnapshotIndexStore();
    const coordinator = new CoordinatorEngine({
      machineProvider,
      snapshotStore,
    });

    // 1. Start worker with claude-code
    activeServerUrl = claudeUrl;
    const created = await coordinator.createWorker({
      workerId: 'wrk-dual-track-1',
      tenantId: 'tenant-1',
      agentProfile: 'claude-code',
      machineSpec: linuxCpuSpec,
      objective: 'Implement networking module and verify integration tests',
      vcsRevision: 'rev-1042',
      activeLeases: ['src/net/protocol.bin'],
    });

    assert.equal(created.state, 'running');
    assert.equal(created.resumeMode, 'fresh');
    const originalSessionId = created.acpSessionId!;
    assert.ok(originalSessionId.length > 0);

    await coordinator.promptWorker(
      'tenant-1',
      'wrk-dual-track-1',
      'Implement connection handshake',
    );

    // 2. Stop worker -> snapshots dual-track state to S3 index
    const stopped = await coordinator.stopWorker('tenant-1', 'wrk-dual-track-1');
    assert.equal(stopped.state, 'stopped');
    assert.ok(stopped.latestSnapshotSeq >= 2);

    const latestSnap = await snapshotStore.getLatest(
      'tenant-1',
      'wrk-dual-track-1',
    );
    assert.ok(latestSnap);
    assert.equal(latestSnap.agentProfile, 'claude-code');
    assert.equal(latestSnap.acpSessionId, originalSessionId);
    assert.ok(
      latestSnap.nativeArchiveUri.includes(
        'tenant-1/workers/wrk-dual-track-1/snapshots/',
      ),
    );
    assert.equal(latestSnap.handoff.vcsRevision, 'rev-1042');
    assert.deepEqual(latestSnap.handoff.activeLeases, ['src/net/protocol.bin']);

    // 3. Resume SAME agent (claude-code) -> MUST use ACP session/load!
    activeServerUrl = claudeUrl;
    const resumedSame = await coordinator.resumeWorker({
      tenantId: 'tenant-1',
      workerId: 'wrk-dual-track-1',
      agentProfile: 'claude-code',
    });

    assert.equal(resumedSame.state, 'running');
    assert.equal(resumedSame.resumeMode, 'session_load');
    assert.equal(resumedSame.acpSessionId, originalSessionId);
    assert.ok(claudeServer.loadedSessionIds.includes(originalSessionId));

    // 4. Stop again, then hand off CROSS-AGENT (claude-code -> codex) -> MUST use session/new + handoff.json!
    await coordinator.stopWorker('tenant-1', 'wrk-dual-track-1');

    activeServerUrl = codexUrl;
    const resumedCross = await coordinator.resumeWorker({
      tenantId: 'tenant-1',
      workerId: 'wrk-dual-track-1',
      agentProfile: 'codex',
    });

    assert.equal(resumedCross.state, 'running');
    assert.equal(resumedCross.resumeMode, 'handoff_fallback');
    assert.notEqual(resumedCross.acpSessionId, originalSessionId);
    assert.equal(codexServer.loadedSessionIds.length, 0);
    assert.equal(codexServer.newSessionParams.length, 1);

    const injected = coordinator.getInjectedHandoff(
      'tenant-1',
      'wrk-dual-track-1',
    );
    assert.ok(injected);
    assert.equal(injected.sourceAgent, 'claude-code');
    assert.equal(injected.vcsRevision, 'rev-1042');
    assert.ok(
      codexServer.receivedPrompts.some((p) =>
        p.text.includes('Cross-agent session handoff context'),
      ),
    );

    // 5. Stop again, then resume with antigravity (loadSession: false) -> also uses handoff.json fallback
    await coordinator.stopWorker('tenant-1', 'wrk-dual-track-1');
    activeServerUrl = antigravityUrl;
    const resumedAntigravity = await coordinator.resumeWorker({
      tenantId: 'tenant-1',
      workerId: 'wrk-dual-track-1',
      agentProfile: 'antigravity',
    });
    assert.equal(resumedAntigravity.resumeMode, 'handoff_fallback');
    assert.equal(antigravityServer.loadedSessionIds.length, 0);
  });

  it('pauses GPU machine during awaiting_approval to save cost and resumes cleanly when approved', async () => {
    activeServerUrl = claudeUrl;
    const machineProvider = new MockMachineProvider({
      sidecarUrlFactory: () => activeServerUrl,
    });
    const snapshotStore = new InMemorySnapshotIndexStore();
    const coordinator = new CoordinatorEngine({
      machineProvider,
      snapshotStore,
      stopGpuOnApproval: true,
    });

    const worker = await coordinator.createWorker({
      workerId: 'wrk-gpu-approval',
      tenantId: 'tenant-gpu',
      agentProfile: 'claude-code',
      machineSpec: winGpuSpec,
      objective: 'Verify visual pipeline and export checkpoint',
    });

    assert.equal(worker.state, 'running');
    const machineId = worker.machineId!;

    const approvalPromise = new Promise<ApprovalEvent>((resolve) => {
      coordinator.once('approval_requested', resolve);
    });

    // Trigger a prompt that causes the ACP agent to call session/request_permission
    const promptPromise = coordinator.promptWorker(
      'tenant-gpu',
      'wrk-gpu-approval',
      'Prepare export and TRIGGER_PERMISSION',
    );

    const approvalEvent = await approvalPromise;
    assert.equal(approvalEvent.approval.machineStoppedForCost, true);

    const pausedWorker = coordinator.getWorker('tenant-gpu', 'wrk-gpu-approval')!;
    assert.equal(pausedWorker.state, 'awaiting_approval');
    assert.equal(pausedWorker.pendingApprovals.length, 1);

    // Verify GPU machine was stopped to save cost!
    assert.equal(machineProvider.machines.get(machineId)?.status, 'stopped');
    assert.ok(
      machineProvider.calls.some(
        (c) => c.action === 'stop' && c.machineId === machineId,
      ),
    );

    // Approve the pending request -> GPU restarts and prompt completes
    const resumedWorker = await coordinator.resolveApproval(
      'tenant-gpu',
      'wrk-gpu-approval',
      approvalEvent.approval.approvalId,
      { outcome: 'selected', optionId: 'allow_once' },
    );
    assert.equal(resumedWorker.state, 'running');
    assert.equal(resumedWorker.pendingApprovals.length, 0);
    assert.equal(machineProvider.machines.get(machineId)?.status, 'running');
    assert.ok(
      machineProvider.calls.some(
        (c) => c.action === 'start' && c.machineId === machineId,
      ),
    );

    const promptResult = await promptPromise;
    assert.equal(promptResult.stopReason, 'end_turn');
  });

  it('serves tenant-scoped HTTP + WebSocket Control Plane API with JWT auth and emergency stop-all', async () => {
    activeServerUrl = claudeUrl;
    const machineProvider = new MockMachineProvider({
      sidecarUrlFactory: () => activeServerUrl,
    });
    const snapshotStore = new InMemorySnapshotIndexStore();
    const coordinator = new CoordinatorEngine({
      machineProvider,
      snapshotStore,
    });

    const server = new ControlPlaneServer({
      coordinator,
      jwtVerifier: new Hs256JwtVerifier(JWT_SECRET),
    });

    const { url, wsUrl } = await server.listen(0);
    const tokenTenantA = signHs256Jwt(
      { sub: 'user-a', tenant_id: 'tenant-a' },
      JWT_SECRET,
    );
    const tokenTenantB = signHs256Jwt(
      { sub: 'user-b', tenant_id: 'tenant-b' },
      JWT_SECRET,
    );

    try {
      // Unauthenticated request rejected with 401
      const unauthRes = await fetch(`${url}/api/v1/workers`);
      assert.equal(unauthRes.status, 401);

      // Connect tenant-a WebSocket stream
      const wsEvents: Array<{ type: string; workerId?: string }> = [];
      const ws = new WebSocket(`${wsUrl}?token=${encodeURIComponent(tokenTenantA)}`);
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      });
      ws.on('message', (raw) => {
        wsEvents.push(JSON.parse(raw.toString()) as { type: string; workerId?: string });
      });

      // Create worker as tenant-a
      const createRes = await fetch(`${url}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokenTenantA}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'wrk-api-1',
          agentProfile: 'claude-code',
          machineSpec: linuxCpuSpec,
          objective: 'Control plane test',
        }),
      });
      assert.equal(createRes.status, 201);
      const { worker } = (await createRes.json()) as { worker: WorkerRecord };
      assert.equal(worker.workerId, 'wrk-api-1');
      assert.equal(worker.tenantId, 'tenant-a');

      // Cross-tenant isolation: tenant-b cannot read tenant-a's worker
      const crossRes = await fetch(`${url}/api/v1/workers/wrk-api-1`, {
        headers: { Authorization: `Bearer ${tokenTenantB}` },
      });
      assert.equal(crossRes.status, 404);

      // Send prompt -> verify ACP session_update arrives over WS proxy
      const promptRes = await fetch(`${url}/api/v1/workers/wrk-api-1/prompt`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokenTenantA}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ prompt: 'Run unit test suite' }),
      });
      assert.equal(promptRes.status, 200);

      // Wait briefly for WS event flush
      await new Promise((r) => setTimeout(r, 50));
      assert.ok(
        wsEvents.some(
          (e) => e.type === 'acp_session_update' && e.workerId === 'wrk-api-1',
        ),
      );

      // Request display stream URL
      const dcvRes = await fetch(`${url}/api/v1/workers/wrk-api-1/display-stream`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokenTenantA}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ ttlMinutes: 20 }),
      });
      assert.equal(dcvRes.status, 200);
      const dcvJson = (await dcvRes.json()) as { ticket: { protocol: string } };
      assert.equal(dcvJson.ticket.protocol, 'nice-dcv');

      // Emergency stop-all for tenant-a
      const stopAllRes = await fetch(`${url}/api/v1/emergency-stop`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenTenantA}` },
      });
      assert.equal(stopAllRes.status, 200);
      const stopSummary = (await stopAllRes.json()) as {
        stoppedWorkerIds: string[];
      };
      assert.deepEqual(stopSummary.stoppedWorkerIds, ['wrk-api-1']);

      ws.close();
    } finally {
      await server.close();
    }
  });
});
