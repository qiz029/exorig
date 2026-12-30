import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { ExorigHubRuntimeStack } from '../hub';
import { ExorigEdgeCertsStack, ExorigL0SubstrateStack } from '../l0-substrate';
import { ExorigL1MachineRuntimeStack } from '../l1-machine-runtime';
import { ExorigWebEdgeStack } from '../web-edge';

const ACCOUNT = '123456789012';
const PRIMARY_ENV: cdk.Environment = { account: ACCOUNT, region: 'us-east-2' };
const EDGE_ENV: cdk.Environment = { account: ACCOUNT, region: 'us-east-1' };

const MOCK_CONTEXT = {
  'availability-zones:account=123456789012:region=us-east-2': [
    'us-east-2a',
    'us-east-2b',
    'us-east-2c',
  ],
  'hosted-zone:account=123456789012:domainName=exorig.dev:region=us-east-1': {
    Id: '/hostedzone/Z000000000000MOCKZONE',
    Name: 'exorig.dev.',
  },
  'hosted-zone:account=123456789012:domainName=exorig.dev:region=us-east-2': {
    Id: '/hostedzone/Z000000000000MOCKZONE',
    Name: 'exorig.dev.',
  },
};

function synthWave3Stacks(enableDomain: boolean) {
  const app = new cdk.App({ context: MOCK_CONTEXT });
  const domainName = enableDomain ? 'exorig.dev' : undefined;

  const edgeCerts = domainName
    ? new ExorigEdgeCertsStack(app, 'TestEdgeCertsStack', {
        env: EDGE_ENV,
        domainName,
      })
    : undefined;

  const l0 = new ExorigL0SubstrateStack(app, 'TestL0Stack', {
    env: PRIMARY_ENV,
    crossRegionReferences: true,
    auth: {
      baseDomain: 'exorig.dev',
      enablePrefixDomain: !enableDomain,
    },
  });

  const l1 = new ExorigL1MachineRuntimeStack(app, 'TestL1Stack', {
    env: PRIMARY_ENV,
    vpc: l0.network.vpc,
    stateBucket: l0.storage.stateBucket,
    artifactsBucket: l0.storage.artifactsBucket,
    machinesTable: l0.storage.machinesTable,
    encryptionKey: l0.encryptionKey,
    eventBus: l0.eventBus,
    oidcIssuerUrl: l0.auth.oidcIssuerUrl,
    tenantPermissionsBoundary: l0.tenantIsolation.tenantPermissionsBoundary,
  });

  const webEdge = new ExorigWebEdgeStack(app, 'TestWebEdgeStack', {
    env: PRIMARY_ENV,
    crossRegionReferences: true,
    userPool: l0.auth.userPool,
    domainName,
    edgeCertificate: edgeCerts?.edgeCertificate,
  });

  const hub = new ExorigHubRuntimeStack(app, 'TestHubRuntimeStack', {
    env: PRIMARY_ENV,
    vpc: l0.network.vpc,
    encryptionKey: l0.encryptionKey,
    eventBus: l0.eventBus,
    userPool: l0.auth.userPool,
    oidcIssuerUrl: l0.auth.oidcIssuerUrl,
    webSpaClientId: l0.auth.webSpaClient.userPoolClientId,
    cliClientId: l0.auth.cliClient.userPoolClientId,
    stateBucket: l0.storage.stateBucket,
    loreBlobsBucket: l0.storage.loreBlobsBucket,
    artifactsBucket: l0.storage.artifactsBucket,
    tenantsTable: l0.storage.tenantsTable,
    machinesTable: l0.storage.machinesTable,
    leasesTable: l0.storage.leasesTable,
    checkpointsTable: l0.storage.checkpointsTable,
    workersTable: l0.storage.workersTable,
    boardTable: l0.storage.boardTable,
    hubSecurityGroup: l1.securityGroups.hubSecurityGroup,
    workerSecurityGroup: l1.securityGroups.workerSecurityGroup,
    workerRole: l1.workerIdentity.role,
    linuxLaunchTemplateId: l1.launchTemplates.linuxHeadlessTemplate.launchTemplateId ?? '',
    windowsLaunchTemplateId: l1.launchTemplates.windowsVirtualGuiTemplate.launchTemplateId ?? '',
    dcvConfigParameterName: l1.dcvGateway.configParameter.parameterName,
    domainName,
  });

  return {
    edgeCertsTemplate: edgeCerts ? Template.fromStack(edgeCerts) : undefined,
    l0Template: Template.fromStack(l0),
    webEdgeTemplate: Template.fromStack(webEdge),
    hubTemplate: Template.fromStack(hub),
  };
}

describe('Wave 3: Domain, Cross-Region Certs, Web Edge & Hub Runtime (exorig.dev enabled)', () => {
  const { edgeCertsTemplate, l0Template, webEdgeTemplate, hubTemplate } = synthWave3Stacks(true);

  it('retains a private asset library with expiry confined to staging and a recoverable tenant catalog', () => {
    hubTemplate.hasResource('AWS::S3::Bucket', {
      DeletionPolicy: 'Retain',
      Properties: {
        LifecycleConfiguration: { Rules: [{ Prefix: 'staging/', ExpirationInDays: 1, Status: 'Enabled' }] },
        PublicAccessBlockConfiguration: { BlockPublicAcls: true, BlockPublicPolicy: true },
      },
    });
    hubTemplate.hasResourceProperties('AWS::DynamoDB::Table', {
      KeySchema: [
        { AttributeName: 'tenant', KeyType: 'HASH' },
        { AttributeName: 'key', KeyType: 'RANGE' },
      ],
      PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
    });
    const launch = JSON.stringify(hubTemplate.findResources('AWS::EC2::LaunchTemplate'));
    expect(launch).toContain('EXORIG_ASSETS_TABLE=');
    expect(launch).toContain('EXORIG_ASSETS_BUCKET=');
  });

  it('provisions DNS-validated ACM certificate in us-east-1 covering apex, app, auth, and wildcard subdomains', () => {
    expect(edgeCertsTemplate).toBeDefined();
    edgeCertsTemplate!.hasResourceProperties('AWS::CertificateManager::Certificate', {
      DomainName: 'exorig.dev',
      SubjectAlternativeNames: ['app.exorig.dev', 'auth.exorig.dev', '*.exorig.dev'],
      ValidationMethod: 'DNS',
    });
  });

  it('aligns Cognito Web SPA and CLI callback URLs with app.exorig.dev and localhost', () => {
    l0Template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      ClientName: 'exorig-web-spa',
      CallbackURLs: Match.arrayWith([
        'https://app.exorig.dev/auth/callback',
        'https://app.exorig.dev',
        'http://localhost:5173/auth/callback',
      ]),
    });

    l0Template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      ClientName: 'exorig-cli',
      CallbackURLs: Match.arrayWith([
        'http://127.0.0.1:8765/callback',
        'https://app.exorig.dev/cli-auth',
        'http://localhost:5173/cli-auth',
      ]),
    });

    // Prefix domain disabled in L0 when custom domain is attached in WebEdgeStack
    l0Template.resourceCountIs('AWS::Cognito::UserPoolDomain', 0);
  });

  it('provisions Web Edge S3 (enforceSSL + private), CloudFront OAC + SPA fallback, apex A record, and Cognito custom auth domain depending on apex A record', () => {
    webEdgeTemplate.hasResourceProperties('AWS::S3::Bucket', {
      BucketName: 'exorig-web-console-123456789012-us-east-2',
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
    });

    // Enforce SSL on Web Console bucket
    const policies = webEdgeTemplate.findResources('AWS::S3::BucketPolicy');
    const hasSslDeny = Object.values(policies).some((p) => {
      const stmts = p.Properties.PolicyDocument.Statement as Array<{
        Effect: string;
        Condition?: { Bool?: Record<string, string> };
      }>;
      return stmts.some(
        (s) => s.Effect === 'Deny' && s.Condition?.Bool?.['aws:SecureTransport'] === 'false',
      );
    });
    expect(hasSslDeny).toBe(true);

    // Modern Origin Access Control (OAC)
    webEdgeTemplate.resourceCountIs('AWS::CloudFront::OriginAccessControl', 1);

    // CloudFront SPA fallback (403 & 404 -> /index.html) & custom aliases (incl. wildcard showcase)
    webEdgeTemplate.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({
        DefaultRootObject: 'index.html',
        Aliases: ['app.exorig.dev', 'exorig.dev', '*.exorig.dev'],
        CustomErrorResponses: Match.arrayWith([
          Match.objectLike({
            ErrorCode: 403,
            ResponseCode: 200,
            ResponsePagePath: '/index.html',
          }),
          Match.objectLike({
            ErrorCode: 404,
            ResponseCode: 200,
            ResponsePagePath: '/index.html',
          }),
        ]),
      }),
    });

    // Apex A record for exorig.dev MUST exist and Cognito custom domain MUST depend on it
    const recordSets = webEdgeTemplate.findResources('AWS::Route53::RecordSet');
    const apexEntry = Object.entries(recordSets).find(
      ([, res]) => res.Properties.Name === 'exorig.dev.' && res.Properties.Type === 'A',
    );
    expect(apexEntry).toBeDefined();
    const apexLogicalId = apexEntry![0];

    // Wave 32: Wildcard A and AAAA alias records for *.exorig.dev -> CloudFront
    webEdgeTemplate.hasResourceProperties('AWS::Route53::RecordSet', {
      Name: '*.exorig.dev.',
      Type: 'A',
    });
    webEdgeTemplate.hasResourceProperties('AWS::Route53::RecordSet', {
      Name: '*.exorig.dev.',
      Type: 'AAAA',
    });

    const customDomains = webEdgeTemplate.findResources('AWS::Cognito::UserPoolDomain');
    const customDomainEntries = Object.entries(customDomains);
    expect(customDomainEntries.length).toBe(1);
    const [, customDomainRes] = customDomainEntries[0];
    expect(customDomainRes.Properties.Domain).toBe('auth.exorig.dev');
    expect(customDomainRes.DependsOn).toContain(apexLogicalId);

    // app.exorig.dev and auth.exorig.dev A records
    webEdgeTemplate.hasResourceProperties('AWS::Route53::RecordSet', {
      Name: 'app.exorig.dev.',
      Type: 'A',
    });
    webEdgeTemplate.hasResourceProperties('AWS::Route53::RecordSet', {
      Name: 'auth.exorig.dev.',
      Type: 'A',
    });
  });

  it('provisions Hub Runtime t3.medium x86_64 with IMDSv2 (hop=2), zero port 22, encrypted EBS, TLS 1.3 ALB (3600s idle timeout), and strict least-privilege IAM', () => {
    // Regional us-east-2 ACM cert for api & dcv
    hubTemplate.hasResourceProperties('AWS::CertificateManager::Certificate', {
      DomainName: 'api.exorig.dev',
      SubjectAlternativeNames: ['dcv.exorig.dev'],
      ValidationMethod: 'DNS',
    });

    // Launch Template: t3.medium, IMDSv2 required + hop limit 2, encrypted gp3 DeleteOnTermination, no SSH key
    hubTemplate.hasResourceProperties('AWS::EC2::LaunchTemplate', {
      LaunchTemplateName: 'exorig-hub-runtime-x86-64',
      LaunchTemplateData: Match.objectLike({
        InstanceType: 't3.medium',
        MetadataOptions: {
          HttpEndpoint: 'enabled',
          HttpTokens: 'required',
          HttpPutResponseHopLimit: 2,
        },
        BlockDeviceMappings: [
          Match.objectLike({
            DeviceName: '/dev/xvda',
            Ebs: Match.objectLike({
              VolumeSize: 100,
              VolumeType: 'gp3',
              Encrypted: true,
              DeleteOnTermination: true,
            }),
          }),
        ],
      }),
    });

    const hubLts = hubTemplate.findResources('AWS::EC2::LaunchTemplate');
    for (const lt of Object.values(hubLts)) {
      expect(lt.Properties.LaunchTemplateData.KeyName).toBeUndefined();
    }

    // ZERO inbound port 22 across all Hub SGs
    const sgs = hubTemplate.findResources('AWS::EC2::SecurityGroup');
    const standaloneIngress = hubTemplate.findResources('AWS::EC2::SecurityGroupIngress');
    const assertNotPort22 = (rule: { FromPort?: number; ToPort?: number; IpProtocol?: string }) => {
      if (rule.IpProtocol === '-1') {
        throw new Error('Wildcard all-ports ingress rule forbidden in Hub SGs');
      }
      if (typeof rule.FromPort === 'number' && typeof rule.ToPort === 'number') {
        expect(rule.FromPort <= 22 && rule.ToPort >= 22).toBe(false);
      }
    };
    for (const sg of Object.values(sgs)) {
      for (const rule of (sg.Properties.SecurityGroupIngress ?? []) as Array<{
        FromPort?: number;
        ToPort?: number;
        IpProtocol?: string;
      }>) {
        assertNotPort22(rule);
      }
    }
    for (const rule of Object.values(standaloneIngress)) {
      assertNotPort22(
        rule.Properties as { FromPort?: number; ToPort?: number; IpProtocol?: string },
      );
    }

    // ALB: 3600s idle timeout, TLS 1.3 HTTPS listener, /healthz target groups, api.exorig.dev DNS
    hubTemplate.hasResourceProperties('AWS::ElasticLoadBalancingV2::LoadBalancer', {
      Name: 'exorig-hub-alb',
      Scheme: 'internet-facing',
      LoadBalancerAttributes: Match.arrayWith([
        { Key: 'idle_timeout.timeout_seconds', Value: '3600' },
        { Key: 'routing.http.drop_invalid_header_fields.enabled', Value: 'true' },
      ]),
    });

    hubTemplate.hasResourceProperties('AWS::ElasticLoadBalancingV2::Listener', {
      Port: 443,
      Protocol: 'HTTPS',
      SslPolicy: 'ELBSecurityPolicy-TLS13-1-2-Res-2021-06',
    });

    hubTemplate.hasResourceProperties('AWS::ElasticLoadBalancingV2::TargetGroup', {
      Port: 8080,
      HealthCheckPath: '/healthz',
    });

    hubTemplate.hasResourceProperties('AWS::ElasticLoadBalancingV2::TargetGroup', {
      Port: 8081,
      HealthCheckPath: '/healthz',
    });

    hubTemplate.hasResourceProperties('AWS::Route53::RecordSet', {
      Name: 'api.exorig.dev.',
      Type: 'A',
    });

    // Hub ECR private repositories for l2-vcs-gateway & l3-orchestrator
    hubTemplate.hasResourceProperties('AWS::ECR::Repository', {
      RepositoryName: 'exorig/l2-vcs-gateway',
      ImageScanningConfiguration: { ScanOnPush: true },
    });
    hubTemplate.hasResourceProperties('AWS::ECR::Repository', {
      RepositoryName: 'exorig/l3-orchestrator',
      ImageScanningConfiguration: { ScanOnPush: true },
    });

    // Hub IAM Role scoping checks: Secrets Manager prefix, Cognito pool, EC2 Project=exorig, PassRole
    hubTemplate.hasResourceProperties('AWS::IAM::ManagedPolicy', {
      ManagedPolicyName: 'exorig-hub-control-plane-us-east-2',
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Sid: 'AllowTenantByokSecretsPrefixOnly',
            Effect: 'Allow',
            Resource: {
              'Fn::Join': [
                '',
                [
                  'arn:',
                  { Ref: 'AWS::Partition' },
                  ':secretsmanager:us-east-2:123456789012:secret:exorig/tenants/*',
                ],
              ],
            },
          }),
          Match.objectLike({
            Sid: 'AllowCognitoTenantAttributeAdminOnPoolOnly',
            Effect: 'Allow',
            Action: [
              'cognito-idp:AdminUpdateUserAttributes',
              'cognito-idp:AdminGetUser',
              'cognito-idp:ListUsers',
            ],
          }),
          Match.objectLike({
            Sid: 'AllowRunTaggedExorigWorkerInstances',
            Effect: 'Allow',
            Action: 'ec2:RunInstances',
            Condition: {
              StringEquals: {
                'aws:RequestTag/Project': 'exorig',
              },
            },
          }),
          Match.objectLike({
            Sid: 'AllowPassWorkerRoleToEc2Only',
            Effect: 'Allow',
            Action: 'iam:PassRole',
            Condition: {
              StringEquals: {
                'iam:PassedToService': 'ec2.amazonaws.com',
              },
            },
          }),
        ]),
      },
    });
  });
});


describe('Wave 3: Fallback mode without custom domain (enableDomain=false)', () => {
  const { edgeCertsTemplate, l0Template, webEdgeTemplate, hubTemplate } = synthWave3Stacks(false);

  it('synthesizes cleanly without Route 53 HostedZone lookups or ACM certificates', () => {
    expect(edgeCertsTemplate).toBeUndefined();
    l0Template.resourceCountIs('AWS::Cognito::UserPoolDomain', 1);
    webEdgeTemplate.resourceCountIs('AWS::Route53::RecordSet', 0);
    webEdgeTemplate.resourceCountIs('AWS::Cognito::UserPoolDomain', 0);
    webEdgeTemplate.resourceCountIs('AWS::CloudFront::Distribution', 1);
    hubTemplate.resourceCountIs('AWS::CertificateManager::Certificate', 0);
    hubTemplate.resourceCountIs('AWS::Route53::RecordSet', 0);
    hubTemplate.resourceCountIs('AWS::ElasticLoadBalancingV2::LoadBalancer', 1);
  });
});

describe('Wave 3: Imported us-east-1 edgeCertificateArn mode (SCP-compatible us-east-2 only CFN)', () => {
  it('imports a pre-validated us-east-1 ACM ARN cleanly without requiring a us-east-1 CFN stack', () => {
    const app = new cdk.App({ context: MOCK_CONTEXT });
    const l0 = new ExorigL0SubstrateStack(app, 'TestImportedL0', {
      env: PRIMARY_ENV,
      auth: { baseDomain: 'exorig.dev', enablePrefixDomain: false },
    });
    const certArn =
      'arn:aws:acm:us-east-1:123456789012:certificate/b73d2987-559b-47ea-ba81-56a331f396e3';
    const webEdge = new ExorigWebEdgeStack(app, 'TestImportedWebEdge', {
      env: PRIMARY_ENV,
      userPool: l0.auth.userPool,
      domainName: 'exorig.dev',
      edgeCertificateArn: certArn,
    });
    const template = Template.fromStack(webEdge);
    template.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({
        Aliases: ['app.exorig.dev', 'exorig.dev', '*.exorig.dev'],
        ViewerCertificate: Match.objectLike({
          AcmCertificateArn: certArn,
        }),
      }),
    });
    template.hasResourceProperties('AWS::Route53::RecordSet', {
      Name: '*.exorig.dev.',
      Type: 'A',
    });
    template.hasResourceProperties('AWS::Route53::RecordSet', {
      Name: '*.exorig.dev.',
      Type: 'AAAA',
    });
    template.hasResourceProperties('AWS::Cognito::UserPoolDomain', {
      Domain: 'auth.exorig.dev',
      CustomDomainConfig: {
        CertificateArn: certArn,
      },
    });
  });
});


describe('Wave 5: Hub Runtime WorkOS AuthKit parameterization vs Cognito default', () => {
  function extractHubUserDataText(template: Template): string {
    const lts = template.findResources('AWS::EC2::LaunchTemplate');
    const hubLt = Object.values(lts).find(
      (lt) => lt.Properties.LaunchTemplateName === 'exorig-hub-runtime-x86-64',
    );
    expect(hubLt).toBeDefined();
    return JSON.stringify(hubLt!.Properties.LaunchTemplateData.UserData);
  }

  it('defaults to authProvider=cognito and tenantMode=invite without altering existing Cognito wiring', () => {
    const { hubTemplate } = synthWave3Stacks(true);
    const userDataText = extractHubUserDataText(hubTemplate);
    expect(userDataText).toContain('EXORIG_AUTH_PROVIDER=cognito');
    expect(userDataText).toContain('EXORIG_TENANT_MODE=invite');
    expect(userDataText).toContain('/.well-known/jwks.json');
  });

  it('synthesizes cleanly with authProvider=workos, custom WorkOS issuer/JWKS/client IDs, and workos-org tenantMode', () => {
    const app = new cdk.App({ context: MOCK_CONTEXT });
    const l0 = new ExorigL0SubstrateStack(app, 'TestWorkosL0', {
      env: PRIMARY_ENV,
      auth: { baseDomain: 'exorig.dev', enablePrefixDomain: false },
    });
    const l1 = new ExorigL1MachineRuntimeStack(app, 'TestWorkosL1', {
      env: PRIMARY_ENV,
      vpc: l0.network.vpc,
      stateBucket: l0.storage.stateBucket,
      artifactsBucket: l0.storage.artifactsBucket,
      machinesTable: l0.storage.machinesTable,
      encryptionKey: l0.encryptionKey,
      eventBus: l0.eventBus,
      oidcIssuerUrl: l0.auth.oidcIssuerUrl,
      tenantPermissionsBoundary: l0.tenantIsolation.tenantPermissionsBoundary,
    });
    const hub = new ExorigHubRuntimeStack(app, 'TestWorkosHub', {
      env: PRIMARY_ENV,
      vpc: l0.network.vpc,
      encryptionKey: l0.encryptionKey,
      eventBus: l0.eventBus,
      userPool: l0.auth.userPool,
      oidcIssuerUrl: l0.auth.oidcIssuerUrl,
      webSpaClientId: l0.auth.webSpaClient.userPoolClientId,
      cliClientId: l0.auth.cliClient.userPoolClientId,
      stateBucket: l0.storage.stateBucket,
      loreBlobsBucket: l0.storage.loreBlobsBucket,
      artifactsBucket: l0.storage.artifactsBucket,
      tenantsTable: l0.storage.tenantsTable,
      machinesTable: l0.storage.machinesTable,
      leasesTable: l0.storage.leasesTable,
      checkpointsTable: l0.storage.checkpointsTable,
      workersTable: l0.storage.workersTable,
      hubSecurityGroup: l1.securityGroups.hubSecurityGroup,
      workerSecurityGroup: l1.securityGroups.workerSecurityGroup,
      workerRole: l1.workerIdentity.role,
      workerInstanceProfileArn: l1.workerIdentity.instanceProfile.instanceProfileArn,
      linuxLaunchTemplateId: l1.launchTemplates.linuxHeadlessTemplate.launchTemplateId ?? '',
      windowsLaunchTemplateId: l1.launchTemplates.windowsVirtualGuiTemplate.launchTemplateId ?? '',
      dcvConfigParameterName: l1.dcvGateway.configParameter.parameterName,
      domainName: 'exorig.dev',
      authProvider: 'workos',
      oidcIssuerUrlOverride: 'https://example.authkit.app',
      oidcClientIds: 'client_test_123',
      tenantMode: 'workos-org',
    });

    const hubTemplate = Template.fromStack(hub);
    const userDataText = extractHubUserDataText(hubTemplate);
    expect(userDataText).toContain('EXORIG_AUTH_PROVIDER=workos');
    expect(userDataText).toContain('EXORIG_OIDC_ISSUER_URL=https://example.authkit.app');
    expect(userDataText).toContain('EXORIG_OIDC_JWKS_URL=https://example.authkit.app/oauth2/jwks');
    expect(userDataText).toContain('EXORIG_OIDC_CLIENT_IDS=client_test_123');
    expect(userDataText).toContain('EXORIG_TENANT_MODE=workos-org');
    expect(userDataText).toContain('OIDC_ISSUER_URL=https://example.authkit.app');
    expect(userDataText).toContain('OIDC_JWKS_URL=https://example.authkit.app/oauth2/jwks');
    expect(userDataText).toContain('OIDC_ALLOWED_CLIENT_IDS=client_test_123');
  });
});

describe('Wave 9: Hub-only platform Modal secret IAM & Hybrid Machine Provider wiring', () => {
  it('grants HubControlPlanePolicy read-only access to exorig/platform/modal* while L1 Worker role has ZERO access', () => {
    const app = new cdk.App({ context: MOCK_CONTEXT });
    const l0 = new ExorigL0SubstrateStack(app, 'TestModalL0', {
      env: PRIMARY_ENV,
      auth: { baseDomain: 'exorig.dev', enablePrefixDomain: false },
    });
    const l1 = new ExorigL1MachineRuntimeStack(app, 'TestModalL1', {
      env: PRIMARY_ENV,
      vpc: l0.network.vpc,
      stateBucket: l0.storage.stateBucket,
      artifactsBucket: l0.storage.artifactsBucket,
      machinesTable: l0.storage.machinesTable,
      encryptionKey: l0.encryptionKey,
      eventBus: l0.eventBus,
      oidcIssuerUrl: l0.auth.oidcIssuerUrl,
      tenantPermissionsBoundary: l0.tenantIsolation.tenantPermissionsBoundary,
    });
    const hub = new ExorigHubRuntimeStack(app, 'TestModalHub', {
      env: PRIMARY_ENV,
      vpc: l0.network.vpc,
      encryptionKey: l0.encryptionKey,
      eventBus: l0.eventBus,
      userPool: l0.auth.userPool,
      oidcIssuerUrl: l0.auth.oidcIssuerUrl,
      webSpaClientId: l0.auth.webSpaClient.userPoolClientId,
      cliClientId: l0.auth.cliClient.userPoolClientId,
      stateBucket: l0.storage.stateBucket,
      loreBlobsBucket: l0.storage.loreBlobsBucket,
      artifactsBucket: l0.storage.artifactsBucket,
      tenantsTable: l0.storage.tenantsTable,
      machinesTable: l0.storage.machinesTable,
      leasesTable: l0.storage.leasesTable,
      checkpointsTable: l0.storage.checkpointsTable,
      workersTable: l0.storage.workersTable,
      hubSecurityGroup: l1.securityGroups.hubSecurityGroup,
      workerSecurityGroup: l1.securityGroups.workerSecurityGroup,
      workerRole: l1.workerIdentity.role,
      workerInstanceProfileArn: l1.workerIdentity.instanceProfile.instanceProfileArn,
      linuxLaunchTemplateId: l1.launchTemplates.linuxHeadlessTemplate.launchTemplateId ?? '',
      windowsLaunchTemplateId: l1.launchTemplates.windowsVirtualGuiTemplate.launchTemplateId ?? '',
      dcvConfigParameterName: l1.dcvGateway.configParameter.parameterName,
      domainName: 'exorig.dev',
      machineProvider: 'hybrid',
      modalSecretId: 'exorig/platform/modal',
      awsGpuQuotaVcpus: 0,
      modalMaxGpus: 10,
    });

    const hubTemplate = Template.fromStack(hub);
    const l1Template = Template.fromStack(l1);

    // Hub policy grants strictly read-only GetSecretValue/DescribeSecret on exorig/platform/modal*
    hubTemplate.hasResourceProperties('AWS::IAM::ManagedPolicy', {
      ManagedPolicyName: 'exorig-hub-control-plane-us-east-2',
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Sid: 'AllowReadPlatformModalSecretOnly',
            Effect: 'Allow',
            Action: ['secretsmanager:GetSecretValue', 'secretsmanager:DescribeSecret'],
            Resource: {
              'Fn::Join': [
                '',
                [
                  'arn:',
                  { Ref: 'AWS::Partition' },
                  ':secretsmanager:us-east-2:123456789012:secret:exorig/platform/modal*',
                ],
              ],
            },
          }),
        ]),
      },
    });

    // Hub UserData carries Hybrid Machine Provider env vars
    const lts = hubTemplate.findResources('AWS::EC2::LaunchTemplate');
    const hubLt = Object.values(lts).find(
      (lt) => lt.Properties.LaunchTemplateName === 'exorig-hub-runtime-x86-64',
    );
    expect(hubLt).toBeDefined();
    const userDataText = JSON.stringify(hubLt!.Properties.LaunchTemplateData.UserData);
    expect(userDataText).toContain('EXORIG_MACHINE_PROVIDER=hybrid');
    expect(userDataText).toContain('EXORIG_MODAL_SECRET_ID=exorig/platform/modal');
    expect(userDataText).toContain('EXORIG_AWS_GPU_QUOTA_VCPUS=0');
    expect(userDataText).toContain('EXORIG_MODAL_MAX_GPUS=10');

    // L1 Worker IAM Role MUST have ZERO access to exorig/platform/* or secretsmanager
    const l1Policies = l1Template.findResources('AWS::IAM::Policy');
    for (const policy of Object.values(l1Policies)) {
      const json = JSON.stringify(policy.Properties.PolicyDocument);
      expect(json).not.toContain('exorig/platform');
      const statements = policy.Properties.PolicyDocument.Statement as Array<{
        Effect: string;
        Action: string | string[];
      }>;
      for (const stmt of statements) {
        if (stmt.Effect === 'Allow') {
          const actions = Array.isArray(stmt.Action) ? stmt.Action : [stmt.Action];
          for (const action of actions) {
            expect(action.toLowerCase()).not.toContain('secretsmanager');
          }
        }
      }
    }
  });
});

describe('Wave 11: Hub-only platform GitHub App secret IAM & L2 Gateway URL wiring', () => {
  it('grants HubControlPlanePolicy read-only access to exorig/platform/github-app* and wires L2 Gateway URL while L1 Worker role has ZERO access', () => {
    const app = new cdk.App({ context: MOCK_CONTEXT });
    const l0 = new ExorigL0SubstrateStack(app, 'TestGitHubAppL0', {
      env: PRIMARY_ENV,
      auth: { baseDomain: 'exorig.dev', enablePrefixDomain: false },
    });
    const l1 = new ExorigL1MachineRuntimeStack(app, 'TestGitHubAppL1', {
      env: PRIMARY_ENV,
      vpc: l0.network.vpc,
      stateBucket: l0.storage.stateBucket,
      artifactsBucket: l0.storage.artifactsBucket,
      machinesTable: l0.storage.machinesTable,
      encryptionKey: l0.encryptionKey,
      eventBus: l0.eventBus,
      oidcIssuerUrl: l0.auth.oidcIssuerUrl,
      tenantPermissionsBoundary: l0.tenantIsolation.tenantPermissionsBoundary,
    });
    const hub = new ExorigHubRuntimeStack(app, 'TestGitHubAppHub', {
      env: PRIMARY_ENV,
      vpc: l0.network.vpc,
      encryptionKey: l0.encryptionKey,
      eventBus: l0.eventBus,
      userPool: l0.auth.userPool,
      oidcIssuerUrl: l0.auth.oidcIssuerUrl,
      webSpaClientId: l0.auth.webSpaClient.userPoolClientId,
      cliClientId: l0.auth.cliClient.userPoolClientId,
      stateBucket: l0.storage.stateBucket,
      loreBlobsBucket: l0.storage.loreBlobsBucket,
      artifactsBucket: l0.storage.artifactsBucket,
      tenantsTable: l0.storage.tenantsTable,
      machinesTable: l0.storage.machinesTable,
      leasesTable: l0.storage.leasesTable,
      checkpointsTable: l0.storage.checkpointsTable,
      workersTable: l0.storage.workersTable,
      hubSecurityGroup: l1.securityGroups.hubSecurityGroup,
      workerSecurityGroup: l1.securityGroups.workerSecurityGroup,
      workerRole: l1.workerIdentity.role,
      workerInstanceProfileArn: l1.workerIdentity.instanceProfile.instanceProfileArn,
      linuxLaunchTemplateId: l1.launchTemplates.linuxHeadlessTemplate.launchTemplateId ?? '',
      windowsLaunchTemplateId: l1.launchTemplates.windowsVirtualGuiTemplate.launchTemplateId ?? '',
      dcvConfigParameterName: l1.dcvGateway.configParameter.parameterName,
      domainName: 'exorig.dev',
    });

    const hubTemplate = Template.fromStack(hub);
    const l1Template = Template.fromStack(l1);

    // Hub policy grants strictly read-only GetSecretValue/DescribeSecret on exorig/platform/github-app*
    hubTemplate.hasResourceProperties('AWS::IAM::ManagedPolicy', {
      ManagedPolicyName: 'exorig-hub-control-plane-us-east-2',
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Sid: 'AllowReadPlatformGitHubAppSecretOnly',
            Effect: 'Allow',
            Action: ['secretsmanager:GetSecretValue', 'secretsmanager:DescribeSecret'],
            Resource: {
              'Fn::Join': [
                '',
                [
                  'arn:',
                  { Ref: 'AWS::Partition' },
                  ':secretsmanager:us-east-2:123456789012:secret:exorig/platform/github-app*',
                ],
              ],
            },
          }),
        ]),
      },
    });

    // Hub UserData writes EXORIG_GITHUB_APP_SECRET_ID and EXORIG_L2_GATEWAY_URL into /opt/exorig-hub/.env
    const lts = hubTemplate.findResources('AWS::EC2::LaunchTemplate');
    const hubLt = Object.values(lts).find(
      (lt) => lt.Properties.LaunchTemplateName === 'exorig-hub-runtime-x86-64',
    );
    expect(hubLt).toBeDefined();
    const userDataText = JSON.stringify(hubLt!.Properties.LaunchTemplateData.UserData);
    expect(userDataText).toContain('EXORIG_GITHUB_APP_SECRET_ID=exorig/platform/github-app');
    expect(userDataText).toContain('EXORIG_L2_GATEWAY_URL=http://l2-vcs-gateway:8081');

    // L1 Worker IAM Role MUST have ZERO access to exorig/platform/github-app* or secretsmanager
    const l1AllPolicies = [
      ...Object.values(l1Template.findResources('AWS::IAM::Policy')),
      ...Object.values(l1Template.findResources('AWS::IAM::ManagedPolicy')),
    ];
    for (const policy of l1AllPolicies) {
      const json = JSON.stringify(policy.Properties.PolicyDocument);
      expect(json).not.toContain('exorig/platform/github-app');
      expect(json).not.toContain('exorig/platform');
      const statements = policy.Properties.PolicyDocument.Statement as Array<{
        Effect: string;
        Action: string | string[];
      }>;
      for (const stmt of statements) {
        if (stmt.Effect === 'Allow') {
          const actions = Array.isArray(stmt.Action) ? stmt.Action : [stmt.Action];
          for (const action of actions) {
            expect(action.toLowerCase()).not.toContain('secretsmanager');
          }
        }
      }
    }
  });
});

describe('Wave 13: Worker Linux & Packs ECR Repositories + Hub ECR Token/Pull IAM', () => {
  it('provisions exorig/worker-linux and exorig/packs ECR repos and grants HubControlPlanePolicy ECR GetAuthorizationToken + exorig/* pull permissions', () => {
    const { hubTemplate } = synthWave3Stacks(true);

    hubTemplate.hasResourceProperties('AWS::ECR::Repository', {
      RepositoryName: 'exorig/worker-linux',
      ImageScanningConfiguration: { ScanOnPush: true },
    });

    hubTemplate.hasResourceProperties('AWS::ECR::Repository', {
      RepositoryName: 'exorig/packs',
      ImageScanningConfiguration: { ScanOnPush: true },
    });

    hubTemplate.hasResourceProperties('AWS::IAM::ManagedPolicy', {
      ManagedPolicyName: 'exorig-hub-control-plane-us-east-2',
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Sid: 'AllowEcrGetAuthorizationToken',
            Effect: 'Allow',
            Action: 'ecr:GetAuthorizationToken',
            Resource: '*',
          }),
          Match.objectLike({
            Sid: 'AllowPullExorigEcrRepositories',
            Effect: 'Allow',
            Action: [
              'ecr:BatchCheckLayerAvailability',
              'ecr:GetDownloadUrlForLayer',
              'ecr:BatchGetImage',
              'ecr:DescribeRepositories',
              'ecr:DescribeImages',
            ],
            Resource: {
              'Fn::Join': [
                '',
                [
                  'arn:',
                  { Ref: 'AWS::Partition' },
                  ':ecr:us-east-2:123456789012:repository/exorig/*',
                ],
              ],
            },
          }),
        ]),
      },
    });

    hubTemplate.hasOutput('WorkerLinuxRepoUri', {});
    hubTemplate.hasOutput('PacksRepoUri', {});
  });
});

describe('Wave 14: Hub DynamoDB exorig-workers IAM & Environment Wiring', () => {
  it('defines exorig-workers table (PK tenant_id, SK worker_id, GSI by-machine), grants HubRole read/write, and exports EXORIG_WORKERS_TABLE into Hub .env', () => {
    const { l0Template, hubTemplate } = synthWave3Stacks(true);

    // L0 defines exorig-workers with tenant_id PK, worker_id SK, and by-machine GSI
    l0Template.hasResourceProperties('AWS::DynamoDB::Table', {
      TableName: 'exorig-workers',
      KeySchema: [
        { AttributeName: 'tenant_id', KeyType: 'HASH' },
        { AttributeName: 'worker_id', KeyType: 'RANGE' },
      ],
      GlobalSecondaryIndexes: Match.arrayWith([
        Match.objectLike({
          IndexName: 'by-machine',
          KeySchema: [{ AttributeName: 'machine_id', KeyType: 'HASH' }],
        }),
      ]),
    });

    // HubRole default policy grants DynamoDB read/write on exorig-workers table + indexes
    const hubPolicies = hubTemplate.findResources('AWS::IAM::Policy');
    const grantsWorkersTable = Object.values(hubPolicies).some((policy) => {
      const statements = policy.Properties.PolicyDocument.Statement as Array<{
        Effect: string;
        Action: string | string[];
        Resource: unknown;
      }>;
      return statements.some((stmt) => {
        if (stmt.Effect !== 'Allow') return false;
        const actions = Array.isArray(stmt.Action) ? stmt.Action : [stmt.Action];
        const hasRw =
          actions.includes('dynamodb:GetItem') &&
          actions.includes('dynamodb:PutItem') &&
          actions.includes('dynamodb:Query') &&
          actions.includes('dynamodb:UpdateItem') &&
          actions.includes('dynamodb:DeleteItem');
        return hasRw && JSON.stringify(stmt.Resource).includes('StorageWorkersTable');
      });
    });
    expect(grantsWorkersTable).toBe(true);

    // Hub UserData writes EXORIG_WORKERS_TABLE into /opt/exorig-hub/.env
    const lts = hubTemplate.findResources('AWS::EC2::LaunchTemplate');
    const hubLt = Object.values(lts).find(
      (lt) => lt.Properties.LaunchTemplateName === 'exorig-hub-runtime-x86-64',
    );
    expect(hubLt).toBeDefined();
    const userDataText = JSON.stringify(hubLt!.Properties.LaunchTemplateData.UserData);
    expect(userDataText).toContain('EXORIG_WORKERS_TABLE=');
  });
});

describe('Wave 28: Hub DynamoDB exorig-board IAM & Compose Wiring', () => {
  it('defines exorig-board table (PK board_pk, SK sk, PAY_PER_REQUEST, PITR), grants HubRole read/write, and configures EXORIG_BOARD_TABLE in docker-compose.hub.yml', () => {
    const { l0Template, hubTemplate } = synthWave3Stacks(true);

    l0Template.hasResourceProperties('AWS::DynamoDB::Table', {
      TableName: 'exorig-board',
      BillingMode: 'PAY_PER_REQUEST',
      KeySchema: [
        { AttributeName: 'board_pk', KeyType: 'HASH' },
        { AttributeName: 'sk', KeyType: 'RANGE' },
      ],
      PointInTimeRecoverySpecification: {
        PointInTimeRecoveryEnabled: true,
      },
    });

    const hubPolicies = hubTemplate.findResources('AWS::IAM::Policy');
    const grantsBoardTable = Object.values(hubPolicies).some((policy) => {
      const statements = policy.Properties.PolicyDocument.Statement as Array<{
        Effect: string;
        Action: string | string[];
        Resource: unknown;
      }>;
      return statements.some((stmt) => {
        if (stmt.Effect !== 'Allow') return false;
        const actions = Array.isArray(stmt.Action) ? stmt.Action : [stmt.Action];
        const hasRw =
          actions.includes('dynamodb:GetItem') &&
          actions.includes('dynamodb:PutItem') &&
          actions.includes('dynamodb:Query') &&
          actions.includes('dynamodb:UpdateItem') &&
          actions.includes('dynamodb:DeleteItem');
        return hasRw && JSON.stringify(stmt.Resource).includes('StorageBoardTable');
      });
    });
    expect(grantsBoardTable).toBe(true);

    const fs = require('node:fs') as typeof import('node:fs');
    const path = require('node:path') as typeof import('node:path');
    const composeText = fs.readFileSync(
      path.join(__dirname, '../hub/docker-compose.hub.yml'),
      'utf8',
    );
    expect(composeText).toContain('EXORIG_BOARD_TABLE: "${EXORIG_BOARD_TABLE:-exorig-board}"');
  });
});

describe('Wave 28.2: Hub Control Plane EC2 Spot Lifecycle IAM', () => {
  it('grants HubControlPlanePolicy spot-instances-request/* on RunInstances/CreateTags plus DescribeSpotInstanceRequests & CancelSpotInstanceRequests', () => {
    const { hubTemplate } = synthWave3Stacks(true);

    hubTemplate.hasResourceProperties('AWS::IAM::ManagedPolicy', {
      ManagedPolicyName: 'exorig-hub-control-plane-us-east-2',
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Sid: 'AllowDescribeEc2ComputeMetadata',
            Action: Match.arrayWith(['ec2:DescribeSpotInstanceRequests']),
          }),
          Match.objectLike({
            Sid: 'AllowRunInstancesSupportingResources',
            Action: 'ec2:RunInstances',
            Resource: Match.arrayWith([
              {
                'Fn::Join': [
                  '',
                  [
                    'arn:',
                    { Ref: 'AWS::Partition' },
                    ':ec2:us-east-2:123456789012:spot-instances-request/*',
                  ],
                ],
              },
            ]),
          }),
          Match.objectLike({
            Sid: 'AllowTagExorigInstancesOnLaunch',
            Action: 'ec2:CreateTags',
            Resource: Match.arrayWith([
              {
                'Fn::Join': [
                  '',
                  [
                    'arn:',
                    { Ref: 'AWS::Partition' },
                    ':ec2:us-east-2:123456789012:spot-instances-request/*',
                  ],
                ],
              },
            ]),
          }),
          Match.objectLike({
            Sid: 'AllowCancelExorigSpotRequests',
            Action: 'ec2:CancelSpotInstanceRequests',
            Resource: {
              'Fn::Join': [
                '',
                [
                  'arn:',
                  { Ref: 'AWS::Partition' },
                  ':ec2:us-east-2:123456789012:spot-instances-request/*',
                ],
              ],
            },
          }),
        ]),
      },
    });
  });
});

describe('Wave 29: Zero-Leak Tool Connector Secrets Manager IAM & Worker Deny', () => {
  it('grants HubControlPlanePolicy scoped Secrets Manager CRUD on exorig/tool-connectors/* + KMS encrypt/decrypt while L1 WorkerRole explicitly denies exorig/tool-connectors/*', () => {
    const app = new cdk.App({ context: MOCK_CONTEXT });
    const l0 = new ExorigL0SubstrateStack(app, 'TestWave29L0', {
      env: PRIMARY_ENV,
      auth: { baseDomain: 'exorig.dev', enablePrefixDomain: false },
    });
    const l1 = new ExorigL1MachineRuntimeStack(app, 'TestWave29L1', {
      env: PRIMARY_ENV,
      vpc: l0.network.vpc,
      stateBucket: l0.storage.stateBucket,
      artifactsBucket: l0.storage.artifactsBucket,
      machinesTable: l0.storage.machinesTable,
      encryptionKey: l0.encryptionKey,
      eventBus: l0.eventBus,
      oidcIssuerUrl: l0.auth.oidcIssuerUrl,
      tenantPermissionsBoundary: l0.tenantIsolation.tenantPermissionsBoundary,
    });
    const hub = new ExorigHubRuntimeStack(app, 'TestWave29Hub', {
      env: PRIMARY_ENV,
      vpc: l0.network.vpc,
      encryptionKey: l0.encryptionKey,
      eventBus: l0.eventBus,
      userPool: l0.auth.userPool,
      oidcIssuerUrl: l0.auth.oidcIssuerUrl,
      webSpaClientId: l0.auth.webSpaClient.userPoolClientId,
      cliClientId: l0.auth.cliClient.userPoolClientId,
      stateBucket: l0.storage.stateBucket,
      loreBlobsBucket: l0.storage.loreBlobsBucket,
      artifactsBucket: l0.storage.artifactsBucket,
      tenantsTable: l0.storage.tenantsTable,
      machinesTable: l0.storage.machinesTable,
      leasesTable: l0.storage.leasesTable,
      checkpointsTable: l0.storage.checkpointsTable,
      workersTable: l0.storage.workersTable,
      boardTable: l0.storage.boardTable,
      hubSecurityGroup: l1.securityGroups.hubSecurityGroup,
      workerSecurityGroup: l1.securityGroups.workerSecurityGroup,
      workerRole: l1.workerIdentity.role,
      workerInstanceProfileArn: l1.workerIdentity.instanceProfile.instanceProfileArn,
      linuxLaunchTemplateId: l1.launchTemplates.linuxHeadlessTemplate.launchTemplateId ?? '',
      windowsLaunchTemplateId: l1.launchTemplates.windowsVirtualGuiTemplate.launchTemplateId ?? '',
      dcvConfigParameterName: l1.dcvGateway.configParameter.parameterName,
      domainName: 'exorig.dev',
    });

    const hubTemplate = Template.fromStack(hub);
    const l1Template = Template.fromStack(l1);

    hubTemplate.hasResourceProperties('AWS::IAM::ManagedPolicy', {
      ManagedPolicyName: 'exorig-hub-control-plane-us-east-2',
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Sid: 'AllowToolConnectorSecretsPrefixOnly',
            Effect: 'Allow',
            Action: [
              'secretsmanager:CreateSecret',
              'secretsmanager:PutSecretValue',
              'secretsmanager:GetSecretValue',
              'secretsmanager:DescribeSecret',
              'secretsmanager:DeleteSecret',
              'secretsmanager:TagResource',
              'secretsmanager:UpdateSecret',
              'secretsmanager:RestoreSecret',
            ],
            Resource: {
              'Fn::Join': [
                '',
                [
                  'arn:',
                  { Ref: 'AWS::Partition' },
                  ':secretsmanager:us-east-2:123456789012:secret:exorig/tool-connectors/*',
                ],
              ],
            },
          }),
        ]),
      },
    });

    // HubRole has KMS Encrypt/Decrypt/GenerateDataKey permissions
    const hubPolicies = hubTemplate.findResources('AWS::IAM::Policy');
    const hasHubKms = Object.values(hubPolicies).some((policy) => {
      const statements = policy.Properties.PolicyDocument.Statement as Array<{
        Effect: string;
        Action: string | string[];
      }>;
      return statements.some((stmt) => {
        if (stmt.Effect !== 'Allow') return false;
        const actions = Array.isArray(stmt.Action) ? stmt.Action : [stmt.Action];
        return (
          actions.includes('kms:Decrypt') &&
          actions.includes('kms:Encrypt') &&
          actions.includes('kms:GenerateDataKey*')
        );
      });
    });
    expect(hasHubKms).toBe(true);

    // L1 WorkerRole explicitly denies secretsmanager:* on exorig/tool-connectors/*
    const l1Policies = l1Template.findResources('AWS::IAM::Policy');
    const hasWorkerDeny = Object.values(l1Policies).some((policy) => {
      const statements = policy.Properties.PolicyDocument.Statement as Array<{
        Sid?: string;
        Effect: string;
        Action: string | string[];
        Resource?: unknown;
      }>;
      return statements.some((stmt) => {
        const actions = Array.isArray(stmt.Action) ? stmt.Action : [stmt.Action];
        return (
          stmt.Sid === 'DenyToolConnectorSecretsAccess' &&
          stmt.Effect === 'Deny' &&
          actions.includes('secretsmanager:*') &&
          JSON.stringify(stmt.Resource ?? '').includes('exorig/tool-connectors/*')
        );
      });
    });
    expect(hasWorkerDeny).toBe(true);
  });
});

describe('P2-7: Hub Control Plane EBS Volume Describe & Tagged Cleanup IAM', () => {
  it('grants HubControlPlanePolicy ec2:DescribeVolumes and least-privilege ec2:DeleteVolume strictly conditioned on Project=exorig', () => {
    const app = new cdk.App({ context: MOCK_CONTEXT });
    const l0 = new ExorigL0SubstrateStack(app, 'TestP27L0', {
      env: PRIMARY_ENV,
      auth: { baseDomain: 'exorig.dev', enablePrefixDomain: false },
    });
    const l1 = new ExorigL1MachineRuntimeStack(app, 'TestP27L1', {
      env: PRIMARY_ENV,
      vpc: l0.network.vpc,
      stateBucket: l0.storage.stateBucket,
      artifactsBucket: l0.storage.artifactsBucket,
      machinesTable: l0.storage.machinesTable,
      encryptionKey: l0.encryptionKey,
      eventBus: l0.eventBus,
      oidcIssuerUrl: l0.auth.oidcIssuerUrl,
      tenantPermissionsBoundary: l0.tenantIsolation.tenantPermissionsBoundary,
    });
    const hub = new ExorigHubRuntimeStack(app, 'TestP27Hub', {
      env: PRIMARY_ENV,
      vpc: l0.network.vpc,
      encryptionKey: l0.encryptionKey,
      eventBus: l0.eventBus,
      userPool: l0.auth.userPool,
      oidcIssuerUrl: l0.auth.oidcIssuerUrl,
      webSpaClientId: l0.auth.webSpaClient.userPoolClientId,
      cliClientId: l0.auth.cliClient.userPoolClientId,
      stateBucket: l0.storage.stateBucket,
      loreBlobsBucket: l0.storage.loreBlobsBucket,
      artifactsBucket: l0.storage.artifactsBucket,
      tenantsTable: l0.storage.tenantsTable,
      machinesTable: l0.storage.machinesTable,
      leasesTable: l0.storage.leasesTable,
      checkpointsTable: l0.storage.checkpointsTable,
      workersTable: l0.storage.workersTable,
      boardTable: l0.storage.boardTable,
      hubSecurityGroup: l1.securityGroups.hubSecurityGroup,
      workerSecurityGroup: l1.securityGroups.workerSecurityGroup,
      workerRole: l1.workerIdentity.role,
      workerInstanceProfileArn: l1.workerIdentity.instanceProfile.instanceProfileArn,
      linuxLaunchTemplateId: l1.launchTemplates.linuxHeadlessTemplate.launchTemplateId ?? '',
      windowsLaunchTemplateId: l1.launchTemplates.windowsVirtualGuiTemplate.launchTemplateId ?? '',
      dcvConfigParameterName: l1.dcvGateway.configParameter.parameterName,
      domainName: 'exorig.dev',
    });

    const hubTemplate = Template.fromStack(hub);

    hubTemplate.hasResourceProperties('AWS::IAM::ManagedPolicy', {
      ManagedPolicyName: 'exorig-hub-control-plane-us-east-2',
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Sid: 'AllowDescribeEc2ComputeMetadata',
            Effect: 'Allow',
            Action: Match.arrayWith(['ec2:DescribeInstances', 'ec2:DescribeVolumes']),
            Resource: '*',
          }),
          Match.objectLike({
            Sid: 'AllowDeleteTaggedExorigVolumes',
            Effect: 'Allow',
            Action: 'ec2:DeleteVolume',
            Resource: {
              'Fn::Join': [
                '',
                ['arn:', { Ref: 'AWS::Partition' }, ':ec2:us-east-2:123456789012:volume/*'],
              ],
            },
            Condition: {
              StringEquals: {
                'ec2:ResourceTag/Project': 'exorig',
              },
            },
          }),
        ]),
      },
    });
  });
});
