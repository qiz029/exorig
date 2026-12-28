import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { ExorigL0SubstrateStack } from '../l0-substrate';
import { ExorigL1MachineRuntimeStack } from '../l1-machine-runtime';
import { evaluateMachineReap } from '../l1-machine-runtime/lambdas/idle-reaper';

function synthL1Template(): Template {
  const app = new cdk.App();
  const env = { account: '908244052941', region: 'us-east-2' };

  const l0 = new ExorigL0SubstrateStack(app, 'TestL0ForL1', { env });
  const l1 = new ExorigL1MachineRuntimeStack(app, 'TestExorigL1MachineRuntimeStack', {
    env,
    vpc: l0.network.vpc,
    stateBucket: l0.storage.stateBucket,
    artifactsBucket: l0.storage.artifactsBucket,
    machinesTable: l0.storage.machinesTable,
    encryptionKey: l0.encryptionKey,
    eventBus: l0.eventBus,
    oidcIssuerUrl: l0.auth.oidcIssuerUrl,
    tenantPermissionsBoundary: l0.tenantIsolation.tenantPermissionsBoundary,
  });

  return Template.fromStack(l1);
}

describe('ExorigL1MachineRuntimeStack', () => {
  const template = synthL1Template();

  it('has ZERO inbound port 22 (SSH) rules across all security groups', () => {
    const securityGroups = template.findResources('AWS::EC2::SecurityGroup');
    const standaloneIngress = template.findResources('AWS::EC2::SecurityGroupIngress');

    expect(Object.keys(securityGroups).length).toBeGreaterThanOrEqual(3);

    const assertNotPort22 = (rule: {
      FromPort?: number;
      ToPort?: number;
      IpProtocol?: string;
    }) => {
      if (rule.IpProtocol === '-1') {
        throw new Error('Wildcard all-ports ingress rule is forbidden in L1 security groups');
      }
      if (typeof rule.FromPort === 'number' && typeof rule.ToPort === 'number') {
        const covers22 = rule.FromPort <= 22 && rule.ToPort >= 22;
        expect(covers22).toBe(false);
      }
    };

    for (const sg of Object.values(securityGroups)) {
      const ingressList = (sg.Properties.SecurityGroupIngress ?? []) as Array<{
        FromPort?: number;
        ToPort?: number;
        IpProtocol?: string;
      }>;
      for (const rule of ingressList) {
        assertNotPort22(rule);
      }
    }

    for (const rule of Object.values(standaloneIngress)) {
      assertNotPort22(
        rule.Properties as { FromPort?: number; ToPort?: number; IpProtocol?: string },
      );
    }
  });

  it('configures internal VPC Lore (41337/41339) and DCV Gateway (8443) security group rules', () => {
    template.hasResourceProperties('AWS::EC2::SecurityGroup', {
      GroupName: 'exorig-l1-worker-sg',
      SecurityGroupIngress: Match.arrayWith([
        Match.objectLike({ IpProtocol: 'udp', FromPort: 41337, ToPort: 41337 }),
        Match.objectLike({ IpProtocol: 'tcp', FromPort: 41337, ToPort: 41337 }),
        Match.objectLike({ IpProtocol: 'tcp', FromPort: 41339, ToPort: 41339 }),
      ]),
    });

    template.hasResourceProperties('AWS::EC2::SecurityGroupIngress', {
      IpProtocol: 'tcp',
      FromPort: 8443,
      ToPort: 8443,
      Description: 'NICE DCV TCP stream from DCV Connection Gateway',
    });

    template.hasResourceProperties('AWS::EC2::SecurityGroupIngress', {
      IpProtocol: 'tcp',
      FromPort: 8443,
      ToPort: 8443,
      Description: 'NICE DCV HTTPS/WSS reverse proxy from internal Hub',
    });

    template.hasResourceProperties('AWS::EC2::SecurityGroupIngress', {
      IpProtocol: 'tcp',
      FromPort: 9443,
      ToPort: 9443,
      Description: 'Worker sidecar encrypted WebSocket channel from internal Hub',
    });

    template.hasResourceProperties('AWS::EC2::SecurityGroupEgress', {
      IpProtocol: 'tcp',
      FromPort: 8443,
      ToPort: 8443,
      Description: 'Hub to worker NICE DCV HTTPS/WSS reverse proxy',
    });

    // ZERO public inbound rules and ZERO port 3389 (RDP) on Worker SG
    const standaloneIngress = template.findResources('AWS::EC2::SecurityGroupIngress');
    for (const rule of Object.values(standaloneIngress)) {
      const p = rule.Properties as {
        FromPort?: number;
        ToPort?: number;
        CidrIp?: string;
        GroupId?: unknown;
      };
      if (typeof p.FromPort === 'number' && typeof p.ToPort === 'number') {
        expect(p.FromPort <= 3389 && p.ToPort >= 3389).toBe(false);
      }
      if (JSON.stringify(p.GroupId ?? '').includes('WorkerSecurityGroup')) {
        expect(p.CidrIp).not.toBe('0.0.0.0/0');
      }
    }
  });

  it('enforces IMDSv2 (HttpTokens=required, HopLimit=2), EBS encryption, and DeleteOnTermination on ALL Launch Templates', () => {
    const launchTemplates = template.findResources('AWS::EC2::LaunchTemplate');
    expect(Object.keys(launchTemplates).length).toBe(3); // linux-headless, windows-virtual-gui, dcv-gateway

    for (const lt of Object.values(launchTemplates)) {
      const data = lt.Properties.LaunchTemplateData;
      expect(data.MetadataOptions).toMatchObject({
        HttpEndpoint: 'enabled',
        HttpTokens: 'required',
        HttpPutResponseHopLimit: 2,
      });

      const blockDevices = data.BlockDeviceMappings as Array<{
        Ebs: { Encrypted: boolean; DeleteOnTermination: boolean };
      }>;
      expect(blockDevices.length).toBeGreaterThanOrEqual(1);
      for (const bd of blockDevices) {
        expect(bd.Ebs.Encrypted).toBe(true);
        expect(bd.Ebs.DeleteOnTermination).toBe(true);
      }

      // Zero SSH key pairs attached
      expect(data.KeyName).toBeUndefined();
    }

    template.hasResourceProperties('AWS::EC2::LaunchTemplate', {
      LaunchTemplateName: 'exorig-l1-linux-headless',
    });
    template.hasResourceProperties('AWS::EC2::LaunchTemplate', {
      LaunchTemplateName: 'exorig-l1-windows-virtual-gui',
    });
  });

  it('grants Worker IAM Role AmazonSSMManagedInstanceCore and explicitly forbids ec2:RunInstances, IAM, and billing', () => {
    template.hasResourceProperties('AWS::IAM::Role', {
      RoleName: 'exorig-l1-worker-role-us-east-2',
      ManagedPolicyArns: Match.arrayWith([
        Match.objectLike({
          'Fn::Join': Match.arrayWith([
            Match.arrayWith([Match.stringLikeRegexp('AmazonSSMManagedInstanceCore')]),
          ]),
        }),
      ]),
    });

    // Inspect inline policies attached to the worker role
    const policies = template.findResources('AWS::IAM::Policy');
    const workerPolicies = Object.entries(policies).filter(([logicalId]) =>
      logicalId.includes('WorkerRole'),
    );
    expect(workerPolicies.length).toBeGreaterThanOrEqual(1);

    let hasExplicitDenyOnRunInstances = false;
    for (const [, policy] of workerPolicies) {
      const statements = policy.Properties.PolicyDocument.Statement as Array<{
        Effect: string;
        Action: string | string[];
      }>;
      for (const stmt of statements) {
        const actions = Array.isArray(stmt.Action) ? stmt.Action : [stmt.Action];
        if (stmt.Effect === 'Allow') {
          expect(actions).not.toContain('ec2:RunInstances');
          expect(actions).not.toContain('ec2:*');
          expect(actions).not.toContain('iam:*');
          expect(actions).not.toContain('*');
        }
        if (stmt.Effect === 'Deny' && actions.includes('ec2:RunInstances')) {
          hasExplicitDenyOnRunInstances = true;
        }
      }
    }
    expect(hasExplicitDenyOnRunInstances).toBe(true);

    // Worker role can pull ExoRig container images from ECR read-only (no push/delete)
    const workerPoliciesJson = JSON.stringify(workerPolicies);
    expect(workerPoliciesJson).toContain('ecr:GetAuthorizationToken');
    expect(workerPoliciesJson).toContain('ecr:BatchGetImage');
    expect(workerPoliciesJson).toContain('repository/exorig/*');
    expect(workerPoliciesJson).not.toContain('ecr:PutImage');

    // Worker role explicitly denies access to Hub tool-connector secrets
    const hasExplicitDenyToolConnectorSecrets = workerPolicies.some(([, policy]) => {
      const statements = policy.Properties.PolicyDocument.Statement as Array<{
        Sid?: string;
        Effect: string;
        Action: string | string[];
        Resource?: unknown;
      }>;
      return statements.some((stmt) => {
        const actions = Array.isArray(stmt.Action) ? stmt.Action : [stmt.Action];
        return (
          stmt.Effect === 'Deny' &&
          actions.includes('secretsmanager:*') &&
          JSON.stringify(stmt.Resource ?? '').includes('exorig/tool-connectors/*')
        );
      });
    });
    expect(hasExplicitDenyToolConnectorSecrets).toBe(true);

    template.hasResourceProperties('AWS::IAM::InstanceProfile', {
      InstanceProfileName: 'exorig-l1-worker-profile-us-east-2',
    });
  });

  it('provisions Idle Reaper Lambda and EC2 Spot Instance Interruption Warning EventBridge rule', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'exorig-l1-idle-reaper',
      Runtime: 'nodejs22.x',
    });

    template.hasResourceProperties('AWS::Events::Rule', {
      Name: 'exorig-l1-idle-reaper-5m',
      ScheduleExpression: 'rate(5 minutes)',
    });

    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'exorig-l1-spot-interruption',
      Runtime: 'nodejs22.x',
    });

    template.hasResourceProperties('AWS::Events::Rule', {
      Name: 'exorig-l1-spot-interruption-warning',
      EventPattern: {
        source: ['aws.ec2'],
        'detail-type': ['EC2 Spot Instance Interruption Warning'],
      },
    });
  });

  it('wires NICE DCV Connection Gateway SSM configuration and Launch Template', () => {
    template.hasResourceProperties('AWS::SSM::Parameter', {
      Name: '/exorig/l1/dcv/config',
    });
    template.hasResourceProperties('AWS::EC2::LaunchTemplate', {
      LaunchTemplateName: 'exorig-l1-dcv-connection-gateway',
    });
  });
});

describe('Idle Reaper TTL decision logic', () => {
  const now = new Date('2026-12-23T12:00:00Z');

  it('keeps active machines within idle and max TTL alive', () => {
    const decision = evaluateMachineReap(
      {
        tenant_id: 'tenant-a',
        machine_id: 'm-1',
        state: 'running',
        started_at: '2026-12-23T11:30:00Z',
        last_activity_at: '2026-12-23T11:50:00Z',
        ttl_idle_minutes: 20,
        ttl_max_minutes: 240,
      },
      now,
    );
    expect(decision.shouldReap).toBe(false);
  });

  it('reaps machines exceeding ttl_idle_minutes', () => {
    const decision = evaluateMachineReap(
      {
        tenant_id: 'tenant-a',
        machine_id: 'm-2',
        state: 'idle',
        started_at: '2026-12-23T11:00:00Z',
        last_activity_at: '2026-12-23T11:35:00Z',
        ttl_idle_minutes: 20,
        ttl_max_minutes: 240,
      },
      now,
    );
    expect(decision.shouldReap).toBe(true);
    expect(decision.reason).toBe('idle_timeout');
  });

  it('reaps machines exceeding ttl_max_minutes even if recently active', () => {
    const decision = evaluateMachineReap(
      {
        tenant_id: 'tenant-a',
        machine_id: 'm-3',
        state: 'running',
        started_at: '2026-12-23T07:55:00Z',
        last_activity_at: '2026-12-23T11:59:00Z',
        ttl_idle_minutes: 20,
        ttl_max_minutes: 240,
      },
      now,
    );
    expect(decision.shouldReap).toBe(true);
    expect(decision.reason).toBe('max_ttl_exceeded');
  });
});

describe('Wave 29.1: worker-linux pre-registered exorig MCP setup', () => {
  const workerLinuxDir = path.resolve(__dirname, '../images/worker-linux');
  const dockerfilePath = path.join(workerLinuxDir, 'Dockerfile');
  const entrypointPath = path.join(workerLinuxDir, 'exorig-worker-entrypoint.sh');

  it('wires non-clobbering MCP bootstrap entrypoint in Dockerfile at build time and container boot', () => {
    const dockerfile = fs.readFileSync(dockerfilePath, 'utf8');
    expect(dockerfile).toContain(
      'COPY --chmod=0755 infra/images/worker-linux/exorig-worker-entrypoint.sh /usr/local/bin/exorig-worker-entrypoint.sh',
    );
    expect(dockerfile).toContain(
      'HOME=/home/exorig /usr/local/bin/exorig-worker-entrypoint.sh --init-only',
    );
    expect(dockerfile).toContain(
      'ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/exorig-worker-entrypoint.sh"]',
    );
  });

  it('idempotently registers exorig mcp for Claude Code and Codex without clobbering existing config or credentials', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'exorig-mcp-init-'));
    try {
      // 1. Fresh home initialization
      execFileSync('bash', [entrypointPath, '--init-only'], {
        env: { ...process.env, HOME: tmpHome },
      });

      const claudeJsonPath = path.join(tmpHome, '.claude.json');
      const codexTomlPath = path.join(tmpHome, '.codex', 'config.toml');

      const freshClaude = JSON.parse(fs.readFileSync(claudeJsonPath, 'utf8'));
      expect(freshClaude.mcpServers.exorig).toEqual({
        type: 'stdio',
        command: 'exorig',
        args: ['mcp'],
      });

      const freshCodex = fs.readFileSync(codexTomlPath, 'utf8');
      expect(freshCodex).toContain('[mcp_servers.exorig]');
      expect(freshCodex).toContain('command = "exorig"');
      expect(freshCodex).toContain('args = ["mcp"]');

      // 2. Merge into existing configs without clobbering user keys, other MCPs, or ~/.codex/auth.json
      const existingHome = fs.mkdtempSync(path.join(os.tmpdir(), 'exorig-mcp-merge-'));
      try {
        fs.mkdirSync(path.join(existingHome, '.codex'), { recursive: true });
        fs.writeFileSync(
          path.join(existingHome, '.claude.json'),
          JSON.stringify({
            theme: 'dark',
            mcpServers: { other: { command: 'other-mcp', args: [] } },
          }),
        );
        fs.writeFileSync(
          path.join(existingHome, '.codex', 'config.toml'),
          'model = "o3"\n\n[mcp_servers.other]\ncommand = "other-mcp"\n',
        );
        const authPath = path.join(existingHome, '.codex', 'auth.json');
        fs.writeFileSync(authPath, '{"access_token":"keep-untouched"}', { mode: 0o600 });

        execFileSync('bash', [entrypointPath, '--init-only'], {
          env: { ...process.env, HOME: existingHome },
        });
        // Run a second time to verify idempotency (no duplicate blocks)
        execFileSync('bash', [entrypointPath, '--init-only'], {
          env: { ...process.env, HOME: existingHome },
        });

        const mergedClaude = JSON.parse(
          fs.readFileSync(path.join(existingHome, '.claude.json'), 'utf8'),
        );
        expect(mergedClaude.theme).toBe('dark');
        expect(mergedClaude.mcpServers.other).toEqual({ command: 'other-mcp', args: [] });
        expect(mergedClaude.mcpServers.exorig).toEqual({
          type: 'stdio',
          command: 'exorig',
          args: ['mcp'],
        });

        const mergedCodex = fs.readFileSync(
          path.join(existingHome, '.codex', 'config.toml'),
          'utf8',
        );
        expect(mergedCodex).toContain('model = "o3"');
        expect(mergedCodex).toContain('[mcp_servers.other]');
        expect(mergedCodex.match(/\[mcp_servers\.exorig\]/g)?.length).toBe(1);

        // Credentials file must remain completely untouched
        expect(fs.readFileSync(authPath, 'utf8')).toBe('{"access_token":"keep-untouched"}');
      } finally {
        fs.rmSync(existingHome, { recursive: true, force: true });
      }

      // 3. Respect custom existing exorig MCP entry & fail-soft on malformed .claude.json
      const malformedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'exorig-mcp-malformed-'));
      try {
        fs.writeFileSync(path.join(malformedHome, '.claude.json'), '{not-valid-json');
        execFileSync('bash', [entrypointPath, '--init-only'], {
          env: { ...process.env, HOME: malformedHome },
          stdio: 'pipe',
        });
        expect(fs.readFileSync(path.join(malformedHome, '.claude.json'), 'utf8')).toBe(
          '{not-valid-json',
        );
        expect(
          fs.readFileSync(path.join(malformedHome, '.codex', 'config.toml'), 'utf8'),
        ).toContain('[mcp_servers.exorig]');
      } finally {
        fs.rmSync(malformedHome, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});

describe('Wave 30: L1 AWS Linux GPU Golden AMI & Vulkan/Graphics passthrough', () => {
  const awsLinuxDir = path.resolve(__dirname, '../images/aws-linux-worker');
  const bootScriptPath = path.join(awsLinuxDir, 'exorig-linux-worker-boot.sh');
  const gpuAmiScriptPath = path.join(awsLinuxDir, 'build-linux-gpu-ami.sh');

  it('enables full NVIDIA graphics/Vulkan/compute capabilities and /dev/dri passthrough in boot script', () => {
    const bootScript = fs.readFileSync(bootScriptPath, 'utf8');
    expect(bootScript).toContain('--gpus all');
    expect(bootScript).toContain('NVIDIA_VISIBLE_DEVICES=all');
    expect(bootScript).toContain('NVIDIA_DRIVER_CAPABILITIES=all');
    expect(bootScript).toContain('--device /dev/dri:/dev/dri');
    expect(bootScript).toContain('nvidia-modprobe');
    execFileSync('bash', ['-n', bootScriptPath]);
  });

  it('provides a valid L1 generic Linux GPU AMI builder configuring nvidia-container-toolkit and verifying Vulkan L4', () => {
    const gpuScript = fs.readFileSync(gpuAmiScriptPath, 'utf8');
    expect(gpuScript).toContain('nvidia-container-toolkit');
    expect(gpuScript).toContain('nvidia-ctk runtime configure --runtime=docker');
    expect(gpuScript).toContain('vulkaninfo --summary');
    expect(gpuScript).toContain('exorig-linux-gpu-worker-ubuntu2404-v1');
    execFileSync('bash', ['-n', gpuAmiScriptPath]);
  });
});
