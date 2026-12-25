import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  DescribeInstancesCommand,
  RunInstancesCommand,
  StartInstancesCommand,
  StopInstancesCommand,
} from '@aws-sdk/client-ec2';
import WebSocket, { WebSocketServer } from 'ws';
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
import {
  AwsEc2MachineProvider,
  InMemoryBudgetGate,
  awsEc2HourlyRateUsd,
  ebsMonthlyStorageUsd,
} from '../src/machines/index.js';
import { InMemorySnapshotIndexStore } from '../src/snapshot/index.js';
import {
  InMemoryByokVault,
  InMemoryTenantStore,
  NoopIdentityAdmin,
  TenantService,
} from '../src/tenants/index.js';
import type { MachineSpec } from '../src/types.js';

const JWT_SECRET = 'exorig-wave20-ec2-dcv-proxy-secret-32chars!';

describe('Wave 20 Track B: Persistent Windows EC2 GPU, AWS Cost Metering & Hub NICE DCV TLS/WS Reverse Proxy', () => {
  let tmpDir = '';
  let sidecarServer: http.Server;
  let sidecarWss: WebSocketServer;
  let sidecarPort = 0;
  let healthzFailuresRemaining = 0;

  let mockDcvServer: https.Server;
  let mockDcvWss: WebSocketServer;
  let mockDcvPort = 0;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'exorig-w20-tls-'));
    const keyPath = path.join(tmpDir, 'dcv.key');
    const certPath = path.join(tmpDir, 'dcv.crt');
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-keyout',
        keyPath,
        '-out',
        certPath,
        '-days',
        '1',
        '-nodes',
        '-subj',
        '/CN=127.0.0.1',
      ],
      { stdio: 'ignore' },
    );

    // 1. Mock local worker sidecar (HTTP /healthz + ACP WS)
    sidecarWss = new WebSocketServer({ noServer: true });
    sidecarServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/healthz') {
        if (healthzFailuresRemaining > 0) {
          healthzFailuresRemaining--;
          res.writeHead(503);
          res.end('booting');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', service: 'exorig-sidecar' }));
        return;
      }
      for await (const _ of req) {
        // drain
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
                result: { sessionId: 'sess-win-01' },
              }),
            );
          } else if (msg.method === ACP_METHODS.SESSION_LOAD) {
            const p = msg.params as { sessionId: string };
            ws.send(
              JSON.stringify({
                jsonrpc: JSONRPC_VERSION,
                id: msg.id,
                result: { sessionId: p.sessionId, loaded: true },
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
    sidecarPort = (sidecarServer.address() as AddressInfo).port;

    // 2. Mock local VPC-internal TLS NICE DCV server (HTTPS + WSS echo)
    mockDcvWss = new WebSocketServer({ noServer: true });
    mockDcvServer = https.createServer(
      {
        key: fs.readFileSync(keyPath),
        cert: fs.readFileSync(certPath),
      },
      (req, res) => {
        if (req.url === '/redirect-test') {
          res.writeHead(302, {
            Location: '/auth/login',
            'Set-Cookie': 'dcv_session=abc; Path=/; HttpOnly',
          });
          res.end();
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Set-Cookie': 'dcv_tok=xyz; Path=/',
        });
        res.end(
          JSON.stringify({
            dcv: 'ok',
            upstreamPath: req.url,
            forwardedPrefix: req.headers['x-forwarded-prefix'],
          }),
        );
      },
    );
    mockDcvServer.on('upgrade', (req, socket, head) => {
      mockDcvWss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('message', (data) => {
          ws.send(`dcv-echo:${data.toString()}:${req.url}`);
        });
      });
    });
    await new Promise<void>((resolve) =>
      mockDcvServer.listen(0, '127.0.0.1', () => resolve()),
    );
    mockDcvPort = (mockDcvServer.address() as AddressInfo).port;
  });

  after(async () => {
    for (const c of sidecarWss.clients) c.terminate();
    for (const c of mockDcvWss.clients) c.terminate();
    await new Promise<void>((resolve) => sidecarWss.close(() => resolve()));
    await new Promise<void>((resolve) => sidecarServer.close(() => resolve()));
    await new Promise<void>((resolve) => mockDcvWss.close(() => resolve()));
    await new Promise<void>((resolve) => mockDcvServer.close(() => resolve()));
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('selects defaultWindowsAmiId, launches On-Demand 150 GB gp3 EBS with PowerShell UserData, polls /healthz on spawn & start (resume), and preserves credentials', async () => {
    healthzFailuresRemaining = 2;
    let describeCalls = 0;
    let runInput: RunInstancesCommand['input'] | undefined;
    let startedInstanceId = '';

    const provider = new AwsEc2MachineProvider({
      region: 'us-east-2',
      budgetGate: new InMemoryBudgetGate(),
      defaultWindowsAmiId: 'ami-0win2022l4golden',
      defaultSubnetId: 'subnet-priv-1',
      defaultSecurityGroupIds: ['sg-worker-1'],
      sidecarPort,
      waitForSidecarHealth: true,
      healthzPollIntervalMs: 10,
      describePollIntervalMs: 5,
      spawnHealthzTimeoutMs: 5_000,
      startHealthzTimeoutMs: 5_000,
      ec2Client: {
        send: async (cmd: unknown) => {
          if (cmd instanceof RunInstancesCommand) {
            runInput = cmd.input;
            // Omit PrivateIpAddress initially to test DescribeInstances IP polling!
            return { Instances: [{ InstanceId: 'i-0winpersistent01' }] };
          }
          if (cmd instanceof DescribeInstancesCommand) {
            describeCalls++;
            return {
              Reservations: [
                {
                  Instances: [
                    {
                      InstanceId: 'i-0winpersistent01',
                      ImageId: 'ami-0win2022l4golden',
                      PrivateIpAddress: '127.0.0.1',
                      State: { Name: 'running' },
                    },
                  ],
                },
              ],
            };
          }
          if (cmd instanceof StopInstancesCommand) {
            return {};
          }
          if (cmd instanceof StartInstancesCommand) {
            startedInstanceId = cmd.input.InstanceIds?.[0] ?? '';
            return {};
          }
          return {};
        },
      } as never,
      ssmClient: { send: async () => ({}) } as never,
    });

    const winSpec: MachineSpec = {
      os: 'windows',
      compute: 'gpu-l4',
      display: 'virtual-gui',
      scratchNvme: false,
      pricing: 'on-demand',
      imageId: '', // empty -> must select defaultWindowsAmiId!
      ttlIdleMinutes: 20,
      ttlMaxMinutes: 240,
    };

    const handle = await provider.spawn('tnt-win', winSpec);
    assert.equal(runInput?.ImageId, 'ami-0win2022l4golden');
    assert.equal(runInput?.InstanceType, 'g6.xlarge');
    assert.equal(runInput?.InstanceMarketOptions, undefined); // On-Demand!
    assert.equal(runInput?.BlockDeviceMappings?.[0]?.Ebs?.VolumeSize, 150);
    assert.equal(runInput?.BlockDeviceMappings?.[0]?.Ebs?.VolumeType, 'gp3');
    assert.equal(
      runInput?.BlockDeviceMappings?.[0]?.Ebs?.DeleteOnTermination,
      true,
    );
    assert.ok(runInput?.UserData);

    const decodedUserData = Buffer.from(runInput.UserData, 'base64').toString(
      'utf8',
    );
    assert.ok(decodedUserData.includes('<powershell>'));
    assert.ok(decodedUserData.includes('C:\\ProgramData\\ExoRig\\sidecar.env'));
    assert.ok(decodedUserData.includes(`EXORIG_SIDECAR_TOKEN=${handle.sidecarAuthToken}`));
    assert.ok(decodedUserData.includes(`net user Administrator '${handle.desktopPassword}'`));
    assert.ok(decodedUserData.includes('dcvserver'));
    assert.ok(decodedUserData.includes('ExoRigSidecar'));

    assert.equal(handle.privateIp, '127.0.0.1');
    assert.equal(handle.sidecarHttpUrl, `http://127.0.0.1:${sidecarPort}`);
    assert.equal(handle.sidecarWsUrl, `ws://127.0.0.1:${sidecarPort}/acp`);
    assert.equal(handle.desktopUser, 'Administrator');
    assert.ok(handle.desktopPassword && handle.desktopPassword.length >= 16);
    assert.equal(healthzFailuresRemaining, 0);
    assert.ok(describeCalls >= 1);

    // Stop -> Start (Resume): waits for /healthz 200 again & preserves token/password!
    await provider.stop(handle.machineId);
    healthzFailuresRemaining = 1;
    const resumed = await provider.start(handle.machineId);
    assert.equal(startedInstanceId, 'i-0winpersistent01');
    assert.equal(resumed.sidecarAuthToken, handle.sidecarAuthToken);
    assert.equal(resumed.desktopPassword, handle.desktopPassword);
    assert.equal(healthzFailuresRemaining, 0);
  });

  it('meters AWS EC2 Windows GPU real-time spend into exorig-tenants and triggers emergencyStopAll at 100% cap, issues tenant-scoped desktop-session tickets, and proxies HTTPS + WSS /dcv/:ticket/* cleanly', async () => {
    healthzFailuresRemaining = 0;
    assert.equal(
      awsEc2HourlyRateUsd({
        os: 'windows',
        compute: 'gpu-l4',
        display: 'virtual-gui',
        scratchNvme: false,
        pricing: 'on-demand',
        imageId: '',
        ttlIdleMinutes: 20,
        ttlMaxMinutes: 240,
      }),
      1.0,
    );
    assert.equal(
      awsEc2HourlyRateUsd({
        os: 'windows',
        compute: 'gpu-l4',
        display: 'virtual-gui',
        scratchNvme: false,
        pricing: 'on-demand',
        imageId: '',
        vcpu: 8,
        ttlIdleMinutes: 20,
        ttlMaxMinutes: 240,
      }),
      1.35,
    );

    const stoppedEc2Ids: string[] = [];
    const provider = new AwsEc2MachineProvider({
      region: 'us-east-2',
      budgetGate: new InMemoryBudgetGate(),
      defaultWindowsAmiId: 'ami-0win2022l4golden',
      sidecarPort,
      waitForSidecarHealth: true,
      healthzPollIntervalMs: 10,
      describePollIntervalMs: 5,
      ec2Client: {
        send: async (cmd: unknown) => {
          if (cmd instanceof RunInstancesCommand) {
            return {
              Instances: [
                {
                  InstanceId: 'i-0windcvproxy01',
                  PrivateIpAddress: '127.0.0.1',
                },
              ],
            };
          }
          if (cmd instanceof StopInstancesCommand) {
            stoppedEc2Ids.push(...(cmd.input.InstanceIds ?? []));
            return {};
          }
          return {};
        },
      } as never,
      ssmClient: { send: async () => ({}) } as never,
    });

    const tenantStore = new InMemoryTenantStore();
    await tenantStore.putTenant({
      tenant_id: 'tnt-dcv-a',
      name: 'Desktop Studio A',
      budget_usd_monthly: 1.0, // $1.00 cap -> 1 hour on g6.xlarge Windows ($1.00/h) hits 100%!
      spent_usd_current_month: 0,
      max_concurrent_machines: 4,
      status: 'active',
      owner_sub: 'u-a',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    const tenantService = new TenantService({
      store: tenantStore,
      identityAdmin: new NoopIdentityAdmin(),
      byokVault: new InMemoryByokVault(),
    });

    const coordinator = new CoordinatorEngine({
      machineProvider: provider,
      snapshotStore: new InMemorySnapshotIndexStore(),
      workerStore: new InMemoryWorkerStore(),
      recordUsageUsd: (tid, delta) => tenantService.recordUsageUsd(tid, delta),
    });

    const server = new ControlPlaneServer({
      coordinator,
      jwtVerifier: new Hs256JwtVerifier(JWT_SECRET),
      tenantService,
      dcvPort: mockDcvPort,
    });
    const { url } = await server.listen(0);
    const jwtA = signHs256Jwt(
      { sub: 'u-a', tenant_id: 'tnt-dcv-a', role: 'admin' },
      JWT_SECRET,
    );
    const jwtB = signHs256Jwt(
      { sub: 'u-b', tenant_id: 'tnt-dcv-b', role: 'admin' },
      JWT_SECRET,
    );

    try {
      // Spawn Windows virtual-gui worker
      const spawnRes = await fetch(`${url}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${jwtA}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'wrk-win-dcv-1',
          agentProfile: 'claude-code',
          machineSpec: {
            os: 'windows',
            compute: 'gpu-l4',
            display: 'virtual-gui',
            scratchNvme: false,
            pricing: 'on-demand',
            imageId: '',
            ttlIdleMinutes: 20,
            ttlMaxMinutes: 240,
          },
          objective: '',
        }),
      });
      assert.equal(spawnRes.status, 201);
      const spawnRaw = await spawnRes.text();

      // SECURITY: desktopPassword & privateIp MUST NEVER appear on public WorkerRecord!
      assert.ok(!spawnRaw.includes('desktopPassword'));
      assert.ok(!spawnRaw.includes('127.0.0.1'));

      // 1. Cross-tenant isolation: Tenant B gets 404 on desktop-session!
      const crossRes = await fetch(
        `${url}/api/v1/workers/wrk-win-dcv-1/desktop-session`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${jwtB}` },
        },
      );
      assert.equal(crossRes.status, 404);

      // 2. Tenant A mints live desktop session ticket
      const sessRes = await fetch(
        `${url}/api/v1/workers/wrk-win-dcv-1/desktop-session`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${jwtA}` },
        },
      );
      assert.equal(sessRes.status, 200);
      const sess = (await sessRes.json()) as {
        url: string;
        username: string;
        password: string;
        expires_at: string;
        protocol: string;
        machine_id: string;
      };
      assert.equal(sess.protocol, 'nice-dcv');
      assert.equal(sess.username, 'Administrator');
      assert.ok(sess.password.length >= 16);
      assert.equal(sess.machine_id, 'i-0windcvproxy01');
      const ticketMatch = sess.url.match(/\/dcv\/([a-f0-9]{64})\/$/);
      assert.ok(ticketMatch, `Unexpected desktop URL: ${sess.url}`);
      const ticket = ticketMatch[1];

      // 3. Invalid ticket -> 401
      const badTicketRes = await fetch(
        `${url}/dcv/${'0'.repeat(64)}/`,
      );
      assert.equal(badTicketRes.status, 401);

      // 4. Bare /dcv/:ticket -> 302 redirect to /dcv/:ticket/
      const bareRes = await fetch(`${url}/dcv/${ticket}`, {
        redirect: 'manual',
      });
      assert.equal(bareRes.status, 302);
      assert.equal(bareRes.headers.get('location'), `/dcv/${ticket}/`);

      // 5. HTTPS reverse proxy strips /dcv/:ticket prefix, sets X-Forwarded-Prefix, and rewrites Set-Cookie Path
      const proxyRes = await fetch(`${url}/dcv/${ticket}/index.html?foo=1`);
      assert.equal(proxyRes.status, 200);
      const setCookie = proxyRes.headers.get('set-cookie') ?? '';
      assert.ok(setCookie.includes(`Path=/dcv/${ticket}/`));
      const proxyBody = (await proxyRes.json()) as {
        dcv: string;
        upstreamPath: string;
        forwardedPrefix: string;
      };
      assert.equal(proxyBody.dcv, 'ok');
      assert.equal(proxyBody.upstreamPath, '/index.html?foo=1');
      assert.equal(proxyBody.forwardedPrefix, `/dcv/${ticket}`);

      // 6. Location redirect header rewritten under /dcv/:ticket prefix
      const redirRes = await fetch(`${url}/dcv/${ticket}/redirect-test`, {
        redirect: 'manual',
      });
      assert.equal(redirRes.status, 302);
      assert.equal(
        redirRes.headers.get('location'),
        `/dcv/${ticket}/auth/login`,
      );

      // 7. WebSocket upgrade reverse proxy tunnels cleanly to local TLS DCV server!
      const wsEcho = await new Promise<string>((resolve, reject) => {
        const ws = new WebSocket(
          `${url.replace(/^http:/, 'ws:')}/dcv/${ticket}/ws?channel=display`,
        );
        ws.once('open', () => ws.send('frame-ping'));
        ws.once('message', (d) => {
          ws.close();
          resolve(d.toString());
        });
        ws.once('error', reject);
      });
      assert.equal(wsEcho, 'dcv-echo:frame-ping:/ws?channel=display');

      // 8. Real-time AWS EC2 cost metering hits $1.00 cap after +1h -> triggers emergencyStopAll -> StopInstances!
      await coordinator.runCostMeteringTick(Date.now() + 3_600_000);
      assert.equal(
        coordinator.getWorker('tnt-dcv-a', 'wrk-win-dcv-1')?.state,
        'stopped',
      );
      assert.deepEqual(stoppedEc2Ids, ['i-0windcvproxy01']);
      const updatedTenant = await tenantStore.getTenant('tnt-dcv-a');
      assert.ok((updatedTenant?.spent_usd_current_month ?? 0) >= 1.0);
    } finally {
      await server.close();
    }
  });

  it('Wave 22: configures persistent root disk (C:) and large HDD/SSD data disk (D:) with BlockDeviceMappings, PowerShell auto-expand/mount, clamping, and monthly storage estimate', async () => {
    healthzFailuresRemaining = 0;

    // 1. Direct deterministic ebsMonthlyStorageUsd checks
    assert.equal(
      ebsMonthlyStorageUsd({
        os: 'windows',
        compute: 'gpu-l4',
        display: 'virtual-gui',
        scratchNvme: false,
        pricing: 'on-demand',
        imageId: '',
        ttlIdleMinutes: 20,
        ttlMaxMinutes: 240,
      }),
      12, // 150 * 0.08
    );
    assert.equal(
      ebsMonthlyStorageUsd({
        os: 'windows',
        compute: 'gpu-l4',
        display: 'virtual-gui',
        scratchNvme: false,
        pricing: 'on-demand',
        imageId: '',
        rootDiskGb: 500,
        dataDiskGb: 1000,
        dataDiskType: 'st1',
        ttlIdleMinutes: 20,
        ttlMaxMinutes: 240,
      }),
      85, // 500 * 0.08 ($40) + 1000 * 0.045 ($45)
    );
    assert.equal(
      ebsMonthlyStorageUsd({
        os: 'windows',
        compute: 'gpu-l4',
        display: 'virtual-gui',
        scratchNvme: false,
        pricing: 'on-demand',
        imageId: '',
        rootDiskGb: 150,
        dataDiskGb: 1000,
        dataDiskType: 'sc1',
        ttlIdleMinutes: 20,
        ttlMaxMinutes: 240,
      }),
      27, // 150 * 0.08 ($12) + 1000 * 0.015 ($15)
    );

    const runInputs: Array<RunInstancesCommand['input']> = [];
    let instanceSeq = 0;
    const provider = new AwsEc2MachineProvider({
      region: 'us-east-2',
      budgetGate: new InMemoryBudgetGate(),
      defaultWindowsAmiId: 'ami-0win2022l4golden',
      sidecarPort,
      waitForSidecarHealth: true,
      healthzPollIntervalMs: 10,
      describePollIntervalMs: 5,
      ec2Client: {
        send: async (cmd: unknown) => {
          if (cmd instanceof RunInstancesCommand) {
            runInputs.push(cmd.input);
            instanceSeq++;
            return {
              Instances: [
                {
                  InstanceId: `i-0windisk0${instanceSeq}`,
                  PrivateIpAddress: '127.0.0.1',
                },
              ],
            };
          }
          return {};
        },
      } as never,
      ssmClient: { send: async () => ({}) } as never,
    });

    const workerStore = new InMemoryWorkerStore();
    const coordinator = new CoordinatorEngine({
      machineProvider: provider,
      snapshotStore: new InMemorySnapshotIndexStore(),
      workerStore,
    });
    const server = new ControlPlaneServer({
      coordinator,
      jwtVerifier: new Hs256JwtVerifier(JWT_SECRET),
    });
    const { url } = await server.listen(0);
    const jwt = signHs256Jwt(
      { sub: 'u-disk', tenant_id: 'tnt-disk', role: 'admin' },
      JWT_SECRET,
    );

    try {
      // Case A: root_disk_gb: 500, data_disk_gb: 1000, data_disk_type: 'st1' via HTTP snake_case
      const resA = await fetch(`${url}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'wrk-disk-st1',
          agentProfile: 'claude-code',
          machineSpec: {
            os: 'windows',
            compute: 'gpu-l4',
            display: 'virtual-gui',
            pricing: 'on-demand',
            root_disk_gb: 500,
            data_disk_gb: 1000,
            data_disk_type: 'st1',
          },
          objective: '',
        }),
      });
      assert.equal(resA.status, 201);
      const { worker: workerA } = (await resA.json()) as {
        worker: {
          machineSpec: MachineSpec;
          estimated_storage_usd_monthly?: number;
        };
      };
      assert.equal(workerA.machineSpec.rootDiskGb, 500);
      assert.equal(workerA.machineSpec.dataDiskGb, 1000);
      assert.equal(workerA.machineSpec.dataDiskType, 'st1');
      assert.equal(workerA.estimated_storage_usd_monthly, 85);

      // Persisted cleanly in WorkerStore
      const storedA = await workerStore.getWorker('tnt-disk', 'wrk-disk-st1');
      assert.equal(storedA?.record.machineSpec.rootDiskGb, 500);
      assert.equal(storedA?.record.machineSpec.dataDiskGb, 1000);
      assert.equal(storedA?.record.machineSpec.dataDiskType, 'st1');

      const ec2A = runInputs[0];
      assert.equal(ec2A.BlockDeviceMappings?.length, 2);
      assert.equal(ec2A.BlockDeviceMappings?.[0]?.DeviceName, '/dev/sda1');
      assert.equal(ec2A.BlockDeviceMappings?.[0]?.Ebs?.VolumeSize, 500);
      assert.equal(ec2A.BlockDeviceMappings?.[0]?.Ebs?.VolumeType, 'gp3');
      assert.equal(
        ec2A.BlockDeviceMappings?.[0]?.Ebs?.DeleteOnTermination,
        true,
      );
      assert.equal(ec2A.BlockDeviceMappings?.[1]?.DeviceName, '/dev/xvdb');
      assert.equal(ec2A.BlockDeviceMappings?.[1]?.Ebs?.VolumeSize, 1000);
      assert.equal(ec2A.BlockDeviceMappings?.[1]?.Ebs?.VolumeType, 'st1');
      assert.equal(
        ec2A.BlockDeviceMappings?.[1]?.Ebs?.DeleteOnTermination,
        true,
      );

      const udA = Buffer.from(ec2A.UserData ?? '', 'base64').toString('utf8');
      assert.ok(udA.includes('Resize-Partition -DriveLetter C'));
      assert.ok(udA.includes('New-Partition'));
      assert.ok(udA.includes('-DriveLetter D'));
      assert.ok(udA.includes('ExoRigData'));
      assert.ok(udA.includes('D:\\workspace'));

      // Case B: sc1 + minimum clamp (root 80 -> 150, data 50 -> 125)
      const resB = await fetch(`${url}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'wrk-disk-sc1-min',
          agentProfile: 'claude-code',
          machineSpec: {
            os: 'windows',
            compute: 'gpu-l4',
            display: 'virtual-gui',
            pricing: 'on-demand',
            root_disk_gb: 80,
            data_disk_gb: 50,
            data_disk_type: 'sc1',
          },
          objective: '',
        }),
      });
      assert.equal(resB.status, 201);
      const ec2B = runInputs[1];
      assert.equal(ec2B.BlockDeviceMappings?.length, 2);
      assert.equal(ec2B.BlockDeviceMappings?.[0]?.Ebs?.VolumeSize, 150);
      assert.equal(ec2B.BlockDeviceMappings?.[1]?.Ebs?.VolumeSize, 125);
      assert.equal(ec2B.BlockDeviceMappings?.[1]?.Ebs?.VolumeType, 'sc1');

      // Case C: maximum clamp (root 5000 -> 2000, data 9999 -> 4096, default type -> st1)
      const resC = await fetch(`${url}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'wrk-disk-max',
          agentProfile: 'claude-code',
          machineSpec: {
            os: 'windows',
            compute: 'gpu-l4',
            display: 'virtual-gui',
            pricing: 'on-demand',
            root_disk_gb: 5000,
            data_disk_gb: 9999,
          },
          objective: '',
        }),
      });
      assert.equal(resC.status, 201);
      const ec2C = runInputs[2];
      assert.equal(ec2C.BlockDeviceMappings?.length, 2);
      assert.equal(ec2C.BlockDeviceMappings?.[0]?.Ebs?.VolumeSize, 2000);
      assert.equal(ec2C.BlockDeviceMappings?.[1]?.Ebs?.VolumeSize, 4096);
      assert.equal(ec2C.BlockDeviceMappings?.[1]?.Ebs?.VolumeType, 'st1');

      // Case D: omitting data_disk_gb produces ONLY /dev/sda1 (150 GB gp3)
      const resD = await fetch(`${url}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'wrk-disk-root-only',
          agentProfile: 'claude-code',
          machineSpec: {
            os: 'windows',
            compute: 'gpu-l4',
            display: 'virtual-gui',
            pricing: 'on-demand',
          },
          objective: '',
        }),
      });
      assert.equal(resD.status, 201);
      const { worker: workerD } = (await resD.json()) as {
        worker: {
          machineSpec: MachineSpec;
          estimated_storage_usd_monthly?: number;
        };
      };
      assert.equal(workerD.machineSpec.rootDiskGb, 150);
      assert.equal(workerD.machineSpec.dataDiskGb, undefined);
      assert.equal(workerD.machineSpec.dataDiskType, undefined);
      assert.equal(workerD.estimated_storage_usd_monthly, 12);

      const ec2D = runInputs[3];
      assert.equal(ec2D.BlockDeviceMappings?.length, 1);
      assert.equal(ec2D.BlockDeviceMappings?.[0]?.DeviceName, '/dev/sda1');
      assert.equal(ec2D.BlockDeviceMappings?.[0]?.Ebs?.VolumeSize, 150);
      assert.equal(ec2D.BlockDeviceMappings?.[0]?.Ebs?.VolumeType, 'gp3');
      const udD = Buffer.from(ec2D.UserData ?? '', 'base64').toString('utf8');
      assert.ok(!udD.includes('Resize-Partition'));
      assert.ok(!udD.includes('New-Partition'));
    } finally {
      await server.close();
    }
  });
});
