import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import {
  DescribeInstancesCommand,
  RunInstancesCommand,
  StartInstancesCommand,
} from '@aws-sdk/client-ec2';
import { SendCommandCommand } from '@aws-sdk/client-ssm';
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
import {
  AwsEc2MachineProvider,
  InMemoryBudgetGate,
  buildWindowsPasswordlessUpgradeScript,
  buildWindowsUserDataBase64,
} from '../src/machines/index.js';
import { InMemorySnapshotIndexStore } from '../src/snapshot/index.js';
import type { MachineSpec } from '../src/types.js';

const JWT_SECRET = 'exorig-wave43-windows-passwordless-test-32chars!';

describe('Wave 43: Passwordless Windows Desktop, Session 1 Agent Runtime & Reusable 8h DCV Tickets', () => {
  it('generates Windows UserData with AutoAdminLogon, passwordless DCV, CLAUDE_CODE_GIT_BASH_PATH, Session 1 sidecar, and 1-time reboot', () => {
    const b64 = buildWindowsUserDataBase64({
      sidecarAuthToken: 'tok-sidecar-123',
      desktopPassword: 'WinPass!Test43',
      sidecarPort: 9443,
      tenantId: 'tnt-win',
      workerId: 'wrk-win-43',
    });
    const decoded = Buffer.from(b64, 'base64').toString('utf8');

    // Stops pre-existing AMI sidecar before modifying binaries / rebooting
    assert.ok(decoded.includes('Stop-ScheduledTask -TaskName "ExoRigSidecar"'));
    // AutoAdminLogon + lock-screen suppression
    assert.ok(decoded.includes('"AutoAdminLogon" -Value "1"'));
    assert.ok(decoded.includes('"DefaultUserName" -Value "Administrator"'));
    assert.ok(decoded.includes("'WinPass!Test43'"));
    assert.ok(decoded.includes('"ForceAutoLogon" -Value "1"'));
    assert.ok(decoded.includes('"DisableCAD" -Value 1'));
    assert.ok(decoded.includes('"NoLockScreen" -Value 1'));
    // Passwordless Hub-proxied NICE DCV
    assert.ok(decoded.includes('"authentication" -Value "none"'));
    assert.ok(decoded.includes('automatic-console-session'));
    // Claude Code Git Bash detection + shared Administrator home
    assert.ok(decoded.includes('CLAUDE_CODE_GIT_BASH_PATH'));
    assert.ok(decoded.includes('EXORIG_USER_HOME=C:\\Users\\Administrator'));
    // Interactive Session 1 sidecar task + 60s SYSTEM watchdog fallback
    assert.ok(decoded.includes('-LogonType Interactive'));
    assert.ok(decoded.includes('ExoRigSidecarWatchdog'));
    // Auto-updates sidecar & CLI binaries from releases
    assert.ok(decoded.includes('exorig-sidecar-windows-amd64.exe'));
    assert.ok(decoded.includes('exorig-windows-amd64.exe'));
    // 1-time first-boot reboot into Session 1
    assert.ok(decoded.includes('autologon-v1.flag'));
    assert.ok(decoded.includes('Restart-Computer -Force'));
  });

  it('auto-upgrades pre-existing Windows instances via SSM on start() when autoUpgradeWindowsDesktopOnStart is enabled', async () => {
    const ssmCommands: SendCommandCommand[] = [];
    const ec2Mock = {
      send: async (cmd: unknown) => {
        if (cmd instanceof RunInstancesCommand) {
          return {
            Instances: [{ InstanceId: 'i-win-legacy-43', PrivateIpAddress: '10.42.1.55' }],
          };
        }
        if (cmd instanceof StartInstancesCommand) {
          return { StartingInstances: [{ InstanceId: 'i-win-legacy-43' }] };
        }
        if (cmd instanceof DescribeInstancesCommand) {
          return {
            Reservations: [
              {
                Instances: [
                  {
                    InstanceId: 'i-win-legacy-43',
                    PrivateIpAddress: '10.42.1.55',
                    ImageId: 'ami-win-43',
                    State: { Name: 'running' },
                  },
                ],
              },
            ],
          };
        }
        return {};
      },
    };
    const ssmMock = {
      send: async (cmd: unknown) => {
        if (cmd instanceof SendCommandCommand) {
          ssmCommands.push(cmd);
        }
        return { Command: { CommandId: 'cmd-upgrade-43' } };
      },
    };

    const provider = new AwsEc2MachineProvider({
      region: 'us-east-2',
      ec2Client: ec2Mock,
      ssmClient: ssmMock,
      budgetGate: new InMemoryBudgetGate(),
      defaultWindowsAmiId: 'ami-win-43',
      waitForSidecarHealth: false,
      autoUpgradeWindowsDesktopOnStart: true,
    });

    const spec: MachineSpec = {
      os: 'windows',
      compute: 'gpu-l4',
      display: 'virtual-gui',
      scratchNvme: false,
      pricing: 'on-demand',
      imageId: 'ami-win-43',
      ttlIdleMinutes: 20,
      ttlMaxMinutes: 240,
    };

    const handle = await provider.spawn('tnt-win', spec);
    assert.equal(handle.machineId, 'i-win-legacy-43');
    await provider.start(handle.machineId);

    assert.equal(ssmCommands.length, 1);
    const cmds = (ssmCommands[0].input.Parameters?.commands ?? []).join('\n');
    assert.ok(cmds.includes('"authentication" -Value "none"'));
    assert.ok(cmds.includes('"AutoAdminLogon" -Value "1"'));
    assert.ok(cmds.includes('CLAUDE_CODE_GIT_BASH_PATH'));

    const standalone = buildWindowsPasswordlessUpgradeScript({
      desktopPassword: 'LegacyPass!123',
    });
    assert.ok(standalone.includes('ALREADY_UPGRADED'));
    assert.ok(standalone.includes('UPGRADED_WINDOWS_PASSWORDLESS'));
  });

  describe('ControlPlaneServer /desktop-session ticket reuse and 8h default TTL', () => {
    let server: ControlPlaneServer;
    let sidecarHttp: http.Server;
    let sidecarWss: WebSocketServer;
    let baseUrl = '';
    let token = '';

    before(async () => {
      sidecarWss = new WebSocketServer({ noServer: true });
      sidecarHttp = http.createServer(async (req, res) => {
        for await (const _ of req) {
          // drain
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok' }));
      });
      sidecarHttp.on('upgrade', (req, socket, head) => {
        sidecarWss.handleUpgrade(req, socket, head, (ws) => {
          ws.on('message', (raw) => {
            const msg = JSON.parse(raw.toString('utf8')) as JsonRpcMessage;
            if (!isJsonRpcRequest(msg)) return;
            if (msg.method === ACP_METHODS.INITIALIZE) {
              ws.send(JSON.stringify({ jsonrpc: JSONRPC_VERSION, id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } }));
            } else if (msg.method === ACP_METHODS.SESSION_NEW) {
              ws.send(JSON.stringify({ jsonrpc: JSONRPC_VERSION, id: msg.id, result: { sessionId: 'sess-win-43' } }));
            }
          });
        });
      });
      await new Promise<void>((resolve) => sidecarHttp.listen(0, '127.0.0.1', () => resolve()));
      const sidecarPort = (sidecarHttp.address() as AddressInfo).port;

      const budgetGate = new InMemoryBudgetGate();
      const ec2Mock = {
        send: async (cmd: unknown) => {
          if (cmd instanceof RunInstancesCommand) {
            return {
              Instances: [
                { InstanceId: 'i-win-reuse-43', PrivateIpAddress: '127.0.0.1' },
              ],
            };
          }
          if (cmd instanceof DescribeInstancesCommand) {
            return {
              Reservations: [
                {
                  Instances: [
                    {
                      InstanceId: 'i-win-reuse-43',
                      PrivateIpAddress: '127.0.0.1',
                      ImageId: 'ami-win-43',
                      State: { Name: 'running' },
                    },
                  ],
                },
              ],
            };
          }
          return {};
        },
      };
      const provider = new AwsEc2MachineProvider({
        region: 'us-east-2',
        ec2Client: ec2Mock,
        budgetGate,
        defaultWindowsAmiId: 'ami-win-43',
        sidecarPort,
        waitForSidecarHealth: false,
      });
      const coordinator = new CoordinatorEngine({
        machineProvider: provider,
        snapshotStore: new InMemorySnapshotIndexStore(),
        workerStore: new InMemoryWorkerStore(),
      });
      server = new ControlPlaneServer({
        coordinator,
        jwtVerifier: new Hs256JwtVerifier(JWT_SECRET),
      });
      const started = await server.listen(0, '127.0.0.1');
      baseUrl = started.url;
      token = signHs256Jwt(
        {
          sub: 'usr-win-43',
          tenant_id: 'tnt-win-43',
          exp: Math.floor(Date.now() / 1000) + 3600,
        },
        JWT_SECRET,
      );

      const spawnRes = await fetch(`${baseUrl}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'wrk-win-reuse',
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
    });

    after(async () => {
      await server.close();
      for (const client of sidecarWss.clients) {
        client.terminate();
      }
      sidecarWss.close();
      sidecarHttp.closeAllConnections();
      await new Promise<void>((resolve) => sidecarHttp.close(() => resolve()));
    });

    it('issues auto_login=true with 8h TTL and reuses the same ticket URL on repeat opens', async () => {
      const res1 = await fetch(`${baseUrl}/api/v1/workers/wrk-win-reuse/desktop-session`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(res1.status, 200);
      const body1 = (await res1.json()) as {
        url: string;
        auto_login: boolean;
        expires_at: string;
      };
      assert.equal(body1.auto_login, true);
      const ttlMs = Date.parse(body1.expires_at) - Date.now();
      assert.ok(ttlMs > 7.5 * 60 * 60_000 && ttlMs <= 8.1 * 60 * 60_000);

      await new Promise((r) => setTimeout(r, 25));

      const res2 = await fetch(`${baseUrl}/api/v1/workers/wrk-win-reuse/desktop-session`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(res2.status, 200);
      const body2 = (await res2.json()) as {
        url: string;
        auto_login: boolean;
        expires_at: string;
      };
      // Ticket URL is reused cleanly and expiry slides forward
      assert.equal(body2.url, body1.url);
      assert.equal(body2.auto_login, true);
      assert.ok(Date.parse(body2.expires_at) >= Date.parse(body1.expires_at));
    });
  });
});
