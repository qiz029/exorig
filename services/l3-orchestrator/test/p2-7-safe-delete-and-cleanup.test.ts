import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import {
  DeleteVolumeCommand,
  DescribeInstancesCommand,
  DescribeVolumesCommand,
  RunInstancesCommand,
  StopInstancesCommand,
  TerminateInstancesCommand,
} from '@aws-sdk/client-ec2';
import { WebSocketServer } from 'ws';
import {
  ACP_METHODS,
  AcpClient,
  JSONRPC_VERSION,
  isJsonRpcRequest,
  type JsonRpcMessage,
} from '../src/acp/index.js';
import {
  ControlPlaneServer,
  CoordinatorEngine,
  Hs256JwtVerifier,
  InMemoryWorkerStore,
  signHs256Jwt,
  type DestroyWorkerResult,
} from '../src/coordinator/index.js';
import {
  AwsEc2MachineProvider,
  InMemoryBudgetGate,
  type MachineProvider,
} from '../src/machines/index.js';
import { InMemorySnapshotIndexStore } from '../src/snapshot/index.js';
import type { MachineHandle, MachineSpec } from '../src/types.js';

const JWT_SECRET = 'exorig-p2-7-safe-delete-cleanup-32chars!';
const SIDECAR_TOKEN = 'sidecar-p27-token-0123456789abcdef01234';

const LINUX_SPEC: MachineSpec = {
  os: 'linux',
  compute: 'cpu-small',
  display: 'headless',
  scratchNvme: false,
  pricing: 'on-demand',
  imageId: '',
  ttlIdleMinutes: 20,
  ttlMaxMinutes: 60,
};

describe('P2-7: Safe Worker Delete — Verified EC2 Termination + EBS Volume Cleanup & Unpushed Commits Guard', () => {
  let sidecarServer: http.Server;
  let sidecarWss: WebSocketServer;
  let sidecarHttpUrl = '';
  let sidecarWsUrl = '';

  let simulatedUnpushed: {
    branch: string;
    count: number;
    uncommitted_files_count: number;
    commits: Array<{ hash: string; short_hash: string; subject: string }>;
  } = {
    branch: 'feat/p27-local-work',
    count: 0,
    uncommitted_files_count: 0,
    commits: [],
  };

  before(async () => {
    sidecarWss = new WebSocketServer({ noServer: true });
    sidecarServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/healthz') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/workspace/unpushed') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(simulatedUnpushed));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });

    let sessSeq = 0;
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
            sessSeq += 1;
            ws.send(
              JSON.stringify({
                jsonrpc: JSONRPC_VERSION,
                id: msg.id,
                result: { sessionId: `sess-p27-${sessSeq}` },
              }),
            );
          }
        });
      });
    });

    await new Promise<void>((resolve) => {
      sidecarServer.listen(0, '127.0.0.1', () => {
        const addr = sidecarServer.address() as AddressInfo;
        sidecarHttpUrl = `http://127.0.0.1:${addr.port}`;
        sidecarWsUrl = `ws://127.0.0.1:${addr.port}/acp`;
        resolve();
      });
    });
  });

  after(async () => {
    for (const ws of sidecarWss.clients) ws.terminate();
    sidecarServer.closeAllConnections?.();
    await new Promise<void>((resolve) => sidecarWss.close(() => resolve()));
    await new Promise<void>((resolve) => sidecarServer.close(() => resolve()));
  });

  it('(a) + (b) blocks DELETE with 409 unpushed_commits_present when running worker has unpushed commits, and allows DELETE ?force=true', async () => {
    simulatedUnpushed = {
      branch: 'feat/p27-unpushed',
      count: 2,
      uncommitted_files_count: 1,
      commits: [
        {
          hash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          short_hash: 'aaaaaaa',
          subject: 'feat: implement critical fix',
        },
        {
          hash: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          short_hash: 'bbbbbbb',
          subject: 'test: add unit tests',
        },
      ],
    };

    const destroyedMachineIds: string[] = [];
    const provider: MachineProvider = {
      driverName: 'mock-p27',
      async spawn(tenantId, spec): Promise<MachineHandle> {
        return {
          machineId: 'i-p27-unpushed-1',
          tenantId,
          spec,
          status: 'running',
          actualProvider: 'aws-ec2',
          actual_provider: 'aws-ec2',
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
      async getDisplayStreamUrl(machineId) {
        return {
          machineId,
          protocol: 'nice-dcv',
          url: 'https://example.invalid',
          expiresAt: new Date().toISOString(),
        };
      },
      async stop() {},
      async destroy(machineId) {
        destroyedMachineIds.push(machineId);
        return {
          instanceState: 'terminated',
          verified: true,
          checkedVolumeIds: ['vol-root1'],
          deletedVolumeIds: [],
        };
      },
    };

    const coordinator = new CoordinatorEngine({
      machineProvider: provider,
      snapshotStore: new InMemorySnapshotIndexStore(),
      workerStore: new InMemoryWorkerStore(),
      sidecarAuthToken: SIDECAR_TOKEN,
      autoSnapshotIntervalMinutes: 0,
      costMeterIntervalMs: 0,
    });
    const server = new ControlPlaneServer({
      coordinator,
      jwtVerifier: new Hs256JwtVerifier(JWT_SECRET),
    });
    const { url } = await server.listen(0, '127.0.0.1');
    const jwt = signHs256Jwt(
      { sub: 'owner-p27', tenant_id: 'ten-p27', role: 'admin' },
      JWT_SECRET,
    );

    try {
      const spawnRes = await fetch(`${url}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'wrk-p27-guard',
          agentProfile: 'claude-code',
          machineSpec: LINUX_SPEC,
          objective: '',
        }),
      });
      assert.equal(spawnRes.status, 201);

      // (a) Default DELETE without force -> 409 unpushed_commits_present, worker untouched & still running!
      const blockedDel = await fetch(`${url}/api/v1/workers/wrk-p27-guard`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${jwt}` },
      });
      assert.equal(blockedDel.status, 409);
      const errBody = (await blockedDel.json()) as {
        error: string;
        code: string;
        message: string;
        details: {
          worker_id: string;
          branch: string;
          count: number;
          uncommitted_files_count: number;
          commits: Array<{ short_hash: string; subject: string }>;
        };
      };
      assert.equal(errBody.error, 'unpushed_commits_present');
      assert.equal(errBody.details.worker_id, 'wrk-p27-guard');
      assert.equal(errBody.details.branch, 'feat/p27-unpushed');
      assert.equal(errBody.details.count, 2);
      assert.equal(errBody.details.uncommitted_files_count, 1);
      assert.equal(errBody.details.commits.length, 2);
      assert.equal(errBody.details.commits[0].short_hash, 'aaaaaaa');

      // Worker MUST remain running and machine MUST NOT be destroyed
      assert.equal(
        coordinator.getWorker('ten-p27', 'wrk-p27-guard')?.state,
        'running',
      );
      assert.equal(destroyedMachineIds.length, 0);

      // (b) DELETE ?force=true -> succeeds cleanly and returns rich DestroyWorkerResult!
      const forceDel = await fetch(
        `${url}/api/v1/workers/wrk-p27-guard?force=true`,
        {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${jwt}` },
        },
      );
      assert.equal(forceDel.status, 200);
      const delBody = (await forceDel.json()) as DestroyWorkerResult;
      assert.equal(delBody.status, 'deleted');
      assert.equal(delBody.worker_id, 'wrk-p27-guard');
      assert.equal(delBody.force, true);
      assert.equal(delBody.cleanup_verified, true);
      assert.equal(delBody.instance_state, 'terminated');
      assert.deepEqual(delBody.checked_volume_ids, ['vol-root1']);
      assert.deepEqual(destroyedMachineIds, ['i-p27-unpushed-1']);
      assert.equal(coordinator.getWorker('ten-p27', 'wrk-p27-guard'), undefined);
    } finally {
      await server.close();
    }
  });

  it('(c) stop-then-delete on AwsEc2MachineProvider waits for terminated state, verifies EBS cleanup, and actively deletes orphaned available volumes', async () => {
    simulatedUnpushed = {
      branch: 'main',
      count: 0,
      uncommitted_files_count: 0,
      commits: [],
    };

    let instanceState = 'running';
    let describeCountAfterTerminate = 0;
    const volumeStates = new Map<string, string>([
      ['vol-0root-auto', 'in-use'],
      ['vol-0orphan-keep', 'in-use'],
    ]);
    const deletedVolumes: string[] = [];
    const seenCommands: string[] = [];
    let volumeTagProject = '';

    const ec2Provider = new AwsEc2MachineProvider({
      region: 'us-east-2',
      budgetGate: new InMemoryBudgetGate(),
      defaultLinuxAmiId: 'ami-0p27linux',
      waitForSidecarHealth: false,
      waitForTerminate: true,
      describePollIntervalMs: 1,
      terminateTimeoutMs: 2_000,
      ec2Client: {
        send: async (cmd: unknown) => {
          if (cmd instanceof RunInstancesCommand) {
            seenCommands.push('RunInstances');
            const volSpec = cmd.input.TagSpecifications?.find(
              (s) => s.ResourceType === 'volume',
            );
            volumeTagProject =
              volSpec?.Tags?.find((t) => t.Key === 'Project')?.Value ?? '';
            return {
              Instances: [
                { InstanceId: 'i-0p27ec2clean', PrivateIpAddress: '127.0.0.1' },
              ],
            };
          }
          if (cmd instanceof StopInstancesCommand) {
            seenCommands.push('StopInstances');
            instanceState = 'stopped';
            return {};
          }
          if (cmd instanceof TerminateInstancesCommand) {
            seenCommands.push('TerminateInstances');
            instanceState = 'shutting-down';
            return {};
          }
          if (cmd instanceof DescribeInstancesCommand) {
            seenCommands.push('DescribeInstances');
            if (instanceState === 'shutting-down') {
              describeCountAfterTerminate += 1;
              if (describeCountAfterTerminate >= 2) {
                instanceState = 'terminated';
                volumeStates.set('vol-0root-auto', 'deleting');
                volumeStates.set('vol-0orphan-keep', 'available');
              }
            }
            return {
              Reservations: [
                {
                  Instances: [
                    {
                      InstanceId: 'i-0p27ec2clean',
                      State: { Name: instanceState },
                      BlockDeviceMappings: [
                        {
                          DeviceName: '/dev/sda1',
                          Ebs: { VolumeId: 'vol-0root-auto' },
                        },
                        {
                          DeviceName: '/dev/xvdf',
                          Ebs: { VolumeId: 'vol-0orphan-keep' },
                        },
                      ],
                    },
                  ],
                },
              ],
            };
          }
          if (cmd instanceof DescribeVolumesCommand) {
            seenCommands.push('DescribeVolumes');
            return {
              Volumes: Array.from(volumeStates.entries()).map(([id, st]) => ({
                VolumeId: id,
                State: st,
              })),
            };
          }
          if (cmd instanceof DeleteVolumeCommand) {
            seenCommands.push('DeleteVolume');
            const vid = cmd.input.VolumeId!;
            deletedVolumes.push(vid);
            volumeStates.set(vid, 'deleting');
            return {};
          }
          return {};
        },
      } as never,
      ssmClient: { send: async () => ({}) } as never,
    });

    const realLocalAcpFactory = () => new AcpClient({ url: sidecarWsUrl });
    const noopFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ ok: true, count: 0, commits: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });

    const coordinator = new CoordinatorEngine({
      machineProvider: ec2Provider,
      snapshotStore: new InMemorySnapshotIndexStore(),
      workerStore: new InMemoryWorkerStore(),
      autoSnapshotIntervalMinutes: 0,
      costMeterIntervalMs: 0,
      acpClientFactory: realLocalAcpFactory,
      fetchFn: noopFetch,
    });

    const created = await coordinator.createWorker({
      workerId: 'wrk-p27-ec2',
      tenantId: 'ten-p27',
      agentProfile: 'claude-code',
      machineSpec: LINUX_SPEC,
      objective: '',
    });
    assert.equal(created.machineId, 'i-0p27ec2clean');
    assert.equal(volumeTagProject, 'exorig');

    // Step 1: Stop the worker FIRST (instance enters 'stopped', machineId remains persisted)
    const stopped = await coordinator.stopWorker('ten-p27', 'wrk-p27-ec2');
    assert.equal(stopped.state, 'stopped');
    assert.equal(stopped.machineId, 'i-0p27ec2clean');

    // Step 2: Delete the ALREADY-STOPPED worker -> MUST still terminate EC2, wait for 'terminated',
    // check both EBS volumes, and actively delete the orphaned 'available' volume!
    const destroyRes = await coordinator.destroyWorker('ten-p27', 'wrk-p27-ec2');
    assert.equal(destroyRes.status, 'deleted');
    assert.equal(destroyRes.cleanup_verified, true);
    assert.equal(destroyRes.instance_state, 'terminated');
    assert.deepEqual(destroyRes.checked_volume_ids.sort(), [
      'vol-0orphan-keep',
      'vol-0root-auto',
    ]);
    assert.deepEqual(destroyRes.deleted_volume_ids, ['vol-0orphan-keep']);
    assert.deepEqual(deletedVolumes, ['vol-0orphan-keep']);
    assert.ok(seenCommands.includes('TerminateInstances'));
    assert.ok(seenCommands.includes('DescribeVolumes'));
    assert.ok(seenCommands.includes('DeleteVolume'));
    assert.equal(coordinator.getWorker('ten-p27', 'wrk-p27-ec2'), undefined);
  });

  it('(d) fails loudly without deleting the worker record if EC2 termination or EBS volume verification fails', async () => {
    const ec2Provider = new AwsEc2MachineProvider({
      region: 'us-east-2',
      budgetGate: new InMemoryBudgetGate(),
      defaultLinuxAmiId: 'ami-0p27linux',
      waitForSidecarHealth: false,
      waitForTerminate: true,
      describePollIntervalMs: 1,
      terminateTimeoutMs: 25,
      ec2Client: {
        send: async (cmd: unknown) => {
          if (cmd instanceof RunInstancesCommand) {
            return {
              Instances: [
                { InstanceId: 'i-0p27stuck', PrivateIpAddress: '127.0.0.1' },
              ],
            };
          }
          if (cmd instanceof TerminateInstancesCommand) {
            return {};
          }
          if (cmd instanceof DescribeInstancesCommand) {
            return {
              Reservations: [
                {
                  Instances: [
                    {
                      InstanceId: 'i-0p27stuck',
                      State: { Name: 'shutting-down' },
                      BlockDeviceMappings: [
                        {
                          DeviceName: '/dev/sda1',
                          Ebs: { VolumeId: 'vol-0stuck' },
                        },
                      ],
                    },
                  ],
                },
              ],
            };
          }
          return {};
        },
      } as never,
      ssmClient: { send: async () => ({}) } as never,
    });

    const realLocalAcpFactory = () => new AcpClient({ url: sidecarWsUrl });
    const noopFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ ok: true, count: 0, commits: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });

    const workerStore = new InMemoryWorkerStore();
    const coordinator = new CoordinatorEngine({
      machineProvider: ec2Provider,
      snapshotStore: new InMemorySnapshotIndexStore(),
      workerStore,
      autoSnapshotIntervalMinutes: 0,
      costMeterIntervalMs: 0,
      acpClientFactory: realLocalAcpFactory,
      fetchFn: noopFetch,
    });

    await coordinator.createWorker({
      workerId: 'wrk-p27-stuck',
      tenantId: 'ten-p27',
      agentProfile: 'claude-code',
      machineSpec: LINUX_SPEC,
      objective: '',
    });

    await assert.rejects(
      () => coordinator.destroyWorker('ten-p27', 'wrk-p27-stuck', { force: true }),
      /did not reach terminated state/,
    );

    // Worker record MUST still exist in memory AND in WorkerStore so the billing EC2 instance is NEVER orphaned silently!
    assert.ok(
      coordinator.getWorker('ten-p27', 'wrk-p27-stuck'),
      'worker must remain tracked when termination verification fails',
    );
    const persisted = await workerStore.listAllWorkers();
    assert.ok(
      persisted.some((p) => p.record.workerId === 'wrk-p27-stuck'),
      'worker must remain persisted in WorkerStore when termination verification fails',
    );
  });
});
