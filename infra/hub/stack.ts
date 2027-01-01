import * as fs from 'node:fs';
import * as path from 'node:path';
import * as cdk from 'aws-cdk-lib';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as elbv2Targets from 'aws-cdk-lib/aws-elasticloadbalancingv2-targets';
import * as events from 'aws-cdk-lib/aws-events';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as route53Targets from 'aws-cdk-lib/aws-route53-targets';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';
import { RegionalDomainCert, TENANT_SECRETS_PREFIX } from '../l0-substrate';

export type HubAuthProvider = 'cognito' | 'workos';
export type HubTenantMode = 'invite' | 'workos-org';
export type HubMachineProvider = 'hybrid' | 'modal' | 'aws-ec2' | 'mock';

export interface ExorigHubRuntimeStackProps extends cdk.StackProps {
  readonly vpc: ec2.IVpc;
  readonly encryptionKey: kms.IKey;
  readonly eventBus: events.IEventBus;
  readonly userPool: cognito.IUserPool;
  readonly oidcIssuerUrl: string;
  readonly webSpaClientId: string;
  readonly cliClientId: string;

  readonly stateBucket: s3.IBucket;
  readonly loreBlobsBucket: s3.IBucket;
  readonly artifactsBucket: s3.IBucket;

  readonly tenantsTable: dynamodb.ITable;
  readonly machinesTable: dynamodb.ITable;
  readonly leasesTable: dynamodb.ITable;
  readonly checkpointsTable: dynamodb.ITable;
  readonly workersTable: dynamodb.ITable;
  readonly boardTable?: dynamodb.ITable;

  readonly hubSecurityGroup: ec2.ISecurityGroup;
  readonly workerSecurityGroup: ec2.ISecurityGroup;
  readonly workerRole: iam.IRole;
  readonly workerInstanceProfileArn?: string;
  readonly linuxLaunchTemplateId: string;
  readonly windowsLaunchTemplateId: string;
  readonly dcvConfigParameterName: string;

  /**
   * Optional primary domain name (e.g. `exorig.dev`). When set, provisions a regional
   * `us-east-2` ACM certificate (`api.<domainName>`, `dcv.<domainName>`), HTTPS TLS 1.3 ALB
   * listener, HTTP->HTTPS redirect, and Route 53 alias records for `api.<domainName>`.
   */
  readonly domainName?: string;
  /**
   * Optional pre-looked-up Hosted Zone.
   */
  readonly hostedZone?: route53.IHostedZone;
  /**
   * Optional bootstrap admin email passed to `l3-orchestrator` (`EXORIG_BOOTSTRAP_ADMIN_EMAIL`).
   */
  readonly bootstrapAdminEmail?: string;
  /**
   * Active OIDC identity provider for L2/L3 services on the Hub.
   * Defaults to `'cognito'` so existing deployments remain unchanged.
   * @default 'cognito'
   */
  readonly authProvider?: HubAuthProvider;
  /**
   * Optional OIDC issuer URL override (e.g. `https://<subdomain>.authkit.app` for WorkOS AuthKit).
   * Falls back to `oidcIssuerUrl` (L0 Cognito issuer) when omitted.
   */
  readonly oidcIssuerUrlOverride?: string;
  /**
   * Optional explicit JWKS URL override (e.g. `https://<subdomain>.authkit.app/oauth2/jwks`).
   * When omitted in `'workos'` mode, defaults to `<effectiveIssuer>/oauth2/jwks`.
   */
  readonly oidcJwksUrl?: string;
  /**
   * Optional comma-separated allowed OIDC client IDs (e.g. `client_...`).
   * Falls back to `${webSpaClientId},${cliClientId}` when omitted.
   */
  readonly oidcClientIds?: string;
  /**
   * Tenant binding mode for L3 (`'invite'` or `'workos-org'`).
   * @default 'invite'
   */
  readonly tenantMode?: HubTenantMode;
  /**
   * Compute machine provider routing mode (`'hybrid'`, `'modal'`, `'aws-ec2'`, or `'mock'`).
   * @default 'hybrid'
   */
  readonly machineProvider?: HubMachineProvider;
  /**
   * Secrets Manager secret ID holding platform Modal API credentials (Hub-only read access).
   * @default 'exorig/platform/modal'
   */
  readonly modalSecretId?: string;
  /**
   * Active AWS G/VT GPU vCPU quota used by HybridMachineRouter for capacity spillover.
   * @default 0
   */
  readonly awsGpuQuotaVcpus?: number;
  /**
   * Maximum concurrent Modal GPUs permitted by HybridMachineRouter.
   * @default 10
   */
  readonly modalMaxGpus?: number;
  /**
   * Secrets Manager secret ID holding platform GitHub App credentials (Hub-only read access).
   * @default 'exorig/platform/github-app'
   */
  readonly githubAppSecretId?: string;
}

/**
 * Persistent Hub Runtime Stack (`ExorigHubRuntimeStack`, `us-east-2`).
 *
 * Hosts the low-cost persistent control plane (`loreserver`, `l2-vcs-gateway`, `l3-orchestrator`):
 * - 1x `t3.medium` (`x86_64`, 2 vCPU / 4 GiB RAM, required by `ghcr.io/epicgames/lore/loreserver:0.16.0`)
 * - IMDSv2 strictly enforced (`HttpTokens=required`, `HttpPutResponseHopLimit=2` for Docker containers)
 * - ZERO inbound port 22 (AWS SSM Session Manager only)
 * - KMS-encrypted GP3 EBS volume with `DeleteOnTermination: true`
 * - Internet-facing HTTPS ALB (`api.exorig.dev`, TLS 1.3, 3600s WebSocket idle timeout, `/healthz`)
 * - Strict least-privilege Hub IAM Role (L0 tables/buckets, `exorig/tenants/*` Secrets Manager,
 *   Cognito admin scoped to User Pool ARN, EC2 worker spawn/stop conditioned on `Project=exorig`,
 *   `iam:PassRole` scoped strictly to L1 Worker Role ARN)
 */
export class ExorigHubRuntimeStack extends cdk.Stack {
  public readonly regionalCert?: RegionalDomainCert;
  public readonly albSecurityGroup: ec2.SecurityGroup;
  public readonly hubIngressSecurityGroup: ec2.SecurityGroup;
  public readonly hubRole: iam.Role;
  public readonly hubInstanceProfile: iam.InstanceProfile;
  public readonly l2VcsGatewayRepo: ecr.Repository;
  public readonly l3OrchestratorRepo: ecr.Repository;
  public readonly workerLinuxRepo: ecr.Repository;
  public readonly packsRepo: ecr.Repository;
  public readonly hubLaunchTemplate: ec2.LaunchTemplate;
  public readonly hubInstance: ec2.CfnInstance;
  public readonly alb: elbv2.ApplicationLoadBalancer;
  public readonly apiARecord?: route53.ARecord;

  constructor(scope: Construct, id: string, props: ExorigHubRuntimeStackProps) {
    super(scope, id, props);

    cdk.Tags.of(this).add('Project', 'exorig');
    cdk.Tags.of(this).add('Layer', 'L1');
    cdk.Tags.of(this).add('Role', 'hub');
    cdk.Tags.of(this).add('ManagedBy', 'cdk');

    // --- Security Groups (ZERO inbound port 22!) ---
    this.albSecurityGroup = new ec2.SecurityGroup(this, 'HubAlbSecurityGroup', {
      vpc: props.vpc,
      securityGroupName: 'exorig-hub-alb-sg',
      description: 'Internet-facing HTTPS ALB for ExoRig Hub API & WebSockets (no SSH)',
      allowAllOutbound: false,
    });

    this.hubIngressSecurityGroup = new ec2.SecurityGroup(this, 'HubAlbIngressSecurityGroup', {
      vpc: props.vpc,
      securityGroupName: 'exorig-hub-alb-ingress-sg',
      description: 'Allows ALB traffic on ports 8080/8081 to Hub EC2 instance (no SSH)',
      allowAllOutbound: false,
    });

    this.albSecurityGroup.addIngressRule(
      ec2.Peer.anyIpv4(),
      ec2.Port.tcp(443),
      'HTTPS API and WebSocket clients',
    );
    this.albSecurityGroup.addIngressRule(
      ec2.Peer.anyIpv4(),
      ec2.Port.tcp(80),
      'HTTP redirect to HTTPS',
    );
    this.albSecurityGroup.addEgressRule(
      this.hubIngressSecurityGroup,
      ec2.Port.tcp(8080),
      'Forward API & ACP WebSocket traffic to l3-orchestrator',
    );
    this.albSecurityGroup.addEgressRule(
      this.hubIngressSecurityGroup,
      ec2.Port.tcp(8081),
      'Forward VCS Gateway traffic to l2-vcs-gateway',
    );

    this.hubIngressSecurityGroup.addIngressRule(
      this.albSecurityGroup,
      ec2.Port.tcp(8080),
      'Allow l3-orchestrator traffic strictly from Hub ALB',
    );
    this.hubIngressSecurityGroup.addIngressRule(
      this.albSecurityGroup,
      ec2.Port.tcp(8081),
      'Allow l2-vcs-gateway traffic strictly from Hub ALB',
    );

    // --- Hub Least-Privilege IAM Role ---
    this.hubRole = new iam.Role(this, 'HubRole', {
      roleName: `exorig-hub-runtime-role-${this.region}`,
      description: 'Least-privilege role for ExoRig persistent Hub runtime (L2 Lore/VCS + L3 Orchestrator)',
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore'),
      ],
    });

    // L0 DynamoDB tables
    props.tenantsTable.grantReadWriteData(this.hubRole);
    props.machinesTable.grantReadWriteData(this.hubRole);
    props.leasesTable.grantReadWriteData(this.hubRole);
    props.checkpointsTable.grantReadWriteData(this.hubRole);
    props.workersTable.grantReadWriteData(this.hubRole);
    props.boardTable?.grantReadWriteData(this.hubRole);

    // L0 S3 buckets & KMS key
    props.stateBucket.grantReadWrite(this.hubRole);
    props.loreBlobsBucket.grantReadWrite(this.hubRole);
    props.artifactsBucket.grantReadWrite(this.hubRole);
    // Library versions must outlive the worker artifact expiration policy.
    const assets = new s3.Bucket(this, 'AssetLibrary', {
      encryption: s3.BucketEncryption.KMS,
      encryptionKey: props.encryptionKey,
      bucketKeyEnabled: true,
      enforceSSL: true,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      lifecycleRules: [{ prefix: 'staging/', expiration: cdk.Duration.days(1) }],
      cors: [{
        allowedMethods: [s3.HttpMethods.GET, s3.HttpMethods.HEAD, s3.HttpMethods.PUT],
        allowedOrigins: ['https://app.exorig.dev', 'https://*.exorig.dev', 'http://localhost:5173', 'http://127.0.0.1:5173'],
        allowedHeaders: ['*'],
      }],
    });
    const catalog = new dynamodb.Table(this, 'AssetCatalog', {
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      partitionKey: { name: 'tenant', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'key', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      encryption: dynamodb.TableEncryption.CUSTOMER_MANAGED,
      encryptionKey: props.encryptionKey,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });
    assets.grantReadWrite(this.hubRole);
    catalog.grantReadWriteData(this.hubRole);
    props.encryptionKey.grantEncryptDecrypt(this.hubRole);
    props.eventBus.grantPutEventsTo(this.hubRole);

    // Dedicated Managed Policy for Hub control-plane privileges (prevents inline policy size overflow):
    // - Secrets Manager strictly scoped to `exorig/tenants/*` prefix (BYOK vault)
    // - Cognito Admin strictly scoped to our L0 User Pool ARN
    // - EC2 Worker spawn/stop conditioned on `Project=exorig` tags + strict `iam:PassRole` on Worker Role
    // - SSM worker command execution & DCV config read
    const controlPlanePolicy = new iam.ManagedPolicy(this, 'HubControlPlanePolicy', {
      managedPolicyName: `exorig-hub-control-plane-${this.region}`,
      description: 'Least-privilege control-plane permissions for ExoRig Hub runtime',
      statements: [
        new iam.PolicyStatement({
          sid: 'AllowTenantByokSecretsPrefixOnly',
          effect: iam.Effect.ALLOW,
          actions: [
            'secretsmanager:GetSecretValue',
            'secretsmanager:DescribeSecret',
            'secretsmanager:CreateSecret',
            'secretsmanager:PutSecretValue',
            'secretsmanager:UpdateSecret',
            'secretsmanager:DeleteSecret',
            'secretsmanager:TagResource',
          ],
          resources: [
            `arn:${this.partition}:secretsmanager:${this.region}:${this.account}:secret:${TENANT_SECRETS_PREFIX}/*`,
          ],
        }),
        new iam.PolicyStatement({
          sid: 'AllowToolConnectorSecretsPrefixOnly',
          effect: iam.Effect.ALLOW,
          actions: [
            'secretsmanager:CreateSecret',
            'secretsmanager:PutSecretValue',
            'secretsmanager:GetSecretValue',
            'secretsmanager:DescribeSecret',
            'secretsmanager:DeleteSecret',
            'secretsmanager:TagResource',
            'secretsmanager:UpdateSecret',
            'secretsmanager:RestoreSecret',
          ],
          resources: [
            `arn:${this.partition}:secretsmanager:${this.region}:${this.account}:secret:exorig/tool-connectors/*`,
          ],
        }),
        new iam.PolicyStatement({
          sid: 'AllowReadPlatformModalSecretOnly',
          effect: iam.Effect.ALLOW,
          actions: ['secretsmanager:GetSecretValue', 'secretsmanager:DescribeSecret'],
          resources: [
            `arn:${this.partition}:secretsmanager:${this.region}:${this.account}:secret:exorig/platform/modal*`,
          ],
        }),
        new iam.PolicyStatement({
          sid: 'AllowReadPlatformGitHubAppSecretOnly',
          effect: iam.Effect.ALLOW,
          actions: ['secretsmanager:GetSecretValue', 'secretsmanager:DescribeSecret'],
          resources: [
            `arn:${this.partition}:secretsmanager:${this.region}:${this.account}:secret:exorig/platform/github-app*`,
          ],
        }),
        new iam.PolicyStatement({
          sid: 'AllowCognitoTenantAttributeAdminOnPoolOnly',
          effect: iam.Effect.ALLOW,
          actions: [
            'cognito-idp:AdminUpdateUserAttributes',
            'cognito-idp:AdminGetUser',
            'cognito-idp:ListUsers',
          ],
          resources: [props.userPool.userPoolArn],
        }),
        new iam.PolicyStatement({
          sid: 'AllowDescribeEc2ComputeMetadata',
          effect: iam.Effect.ALLOW,
          actions: [
            'ec2:DescribeInstances',
            'ec2:DescribeVolumes',
            'ec2:DescribeLaunchTemplates',
            'ec2:DescribeLaunchTemplateVersions',
            'ec2:DescribeImages',
            'ec2:DescribeSubnets',
            'ec2:DescribeSecurityGroups',
            'ec2:DescribeSpotInstanceRequests',
          ],
          resources: ['*'],
        }),
        new iam.PolicyStatement({
          sid: 'AllowRunTaggedExorigWorkerInstances',
          effect: iam.Effect.ALLOW,
          actions: ['ec2:RunInstances'],
          resources: [
            `arn:${this.partition}:ec2:${this.region}:${this.account}:instance/*`,
            `arn:${this.partition}:ec2:${this.region}:${this.account}:volume/*`,
          ],
          conditions: {
            StringEquals: {
              'aws:RequestTag/Project': 'exorig',
            },
          },
        }),
        new iam.PolicyStatement({
          sid: 'AllowRunInstancesSupportingResources',
          effect: iam.Effect.ALLOW,
          actions: ['ec2:RunInstances'],
          resources: [
            `arn:${this.partition}:ec2:${this.region}:${this.account}:launch-template/*`,
            `arn:${this.partition}:ec2:${this.region}:${this.account}:subnet/*`,
            `arn:${this.partition}:ec2:${this.region}:${this.account}:security-group/*`,
            `arn:${this.partition}:ec2:${this.region}:${this.account}:network-interface/*`,
            `arn:${this.partition}:ec2:${this.region}:${this.account}:spot-instances-request/*`,
            `arn:${this.partition}:ec2:${this.region}::image/*`,
          ],
        }),
        new iam.PolicyStatement({
          sid: 'AllowTagExorigInstancesOnLaunch',
          effect: iam.Effect.ALLOW,
          actions: ['ec2:CreateTags'],
          resources: [
            `arn:${this.partition}:ec2:${this.region}:${this.account}:instance/*`,
            `arn:${this.partition}:ec2:${this.region}:${this.account}:volume/*`,
            `arn:${this.partition}:ec2:${this.region}:${this.account}:network-interface/*`,
            `arn:${this.partition}:ec2:${this.region}:${this.account}:spot-instances-request/*`,
          ],
          conditions: {
            StringEquals: {
              'ec2:CreateAction': 'RunInstances',
              'aws:RequestTag/Project': 'exorig',
            },
          },
        }),
        new iam.PolicyStatement({
          sid: 'AllowCancelExorigSpotRequests',
          effect: iam.Effect.ALLOW,
          actions: ['ec2:CancelSpotInstanceRequests'],
          resources: [
            `arn:${this.partition}:ec2:${this.region}:${this.account}:spot-instances-request/*`,
          ],
        }),
        new iam.PolicyStatement({
          sid: 'AllowLifecycleOnTaggedExorigInstances',
          effect: iam.Effect.ALLOW,
          actions: ['ec2:StartInstances', 'ec2:StopInstances', 'ec2:TerminateInstances'],
          resources: [`arn:${this.partition}:ec2:${this.region}:${this.account}:instance/*`],
          conditions: {
            StringEquals: {
              'ec2:ResourceTag/Project': 'exorig',
            },
          },
        }),
        new iam.PolicyStatement({
          sid: 'AllowDeleteTaggedExorigVolumes',
          effect: iam.Effect.ALLOW,
          actions: ['ec2:DeleteVolume'],
          resources: [`arn:${this.partition}:ec2:${this.region}:${this.account}:volume/*`],
          conditions: {
            StringEquals: {
              'ec2:ResourceTag/Project': 'exorig',
            },
          },
        }),
        new iam.PolicyStatement({
          sid: 'AllowPassWorkerRoleToEc2Only',
          effect: iam.Effect.ALLOW,
          actions: ['iam:PassRole'],
          resources: [props.workerRole.roleArn],
          conditions: {
            StringEquals: {
              'iam:PassedToService': 'ec2.amazonaws.com',
            },
          },
        }),
        new iam.PolicyStatement({
          sid: 'AllowSsmWorkerCommandAndDcvConfigRead',
          effect: iam.Effect.ALLOW,
          actions: ['ssm:SendCommand', 'ssm:GetCommandInvocation', 'ssm:GetParameter'],
          resources: [
            `arn:${this.partition}:ssm:${this.region}::document/AWS-RunShellScript`,
            `arn:${this.partition}:ssm:${this.region}::document/AWS-RunPowerShellScript`,
            `arn:${this.partition}:ec2:${this.region}:${this.account}:instance/*`,
            `arn:${this.partition}:ssm:${this.region}:${this.account}:parameter/exorig/l1/dcv/*`,
          ],
        }),
        new iam.PolicyStatement({
          sid: 'AllowEcrGetAuthorizationToken',
          effect: iam.Effect.ALLOW,
          actions: ['ecr:GetAuthorizationToken'],
          resources: ['*'],
        }),
        new iam.PolicyStatement({
          sid: 'AllowPullExorigEcrRepositories',
          effect: iam.Effect.ALLOW,
          actions: [
            'ecr:BatchCheckLayerAvailability',
            'ecr:GetDownloadUrlForLayer',
            'ecr:BatchGetImage',
            'ecr:DescribeRepositories',
            'ecr:DescribeImages',
          ],
          resources: [
            `arn:${this.partition}:ecr:${this.region}:${this.account}:repository/exorig/*`,
          ],
        }),
      ],
    });
    this.hubRole.addManagedPolicy(controlPlanePolicy);

    this.hubInstanceProfile = new iam.InstanceProfile(this, 'HubInstanceProfile', {
      instanceProfileName: `exorig-hub-runtime-profile-${this.region}`,
      role: this.hubRole,
    });

    // --- ECR Private Repositories for Hub Services ---
    this.l2VcsGatewayRepo = new ecr.Repository(this, 'L2VcsGatewayRepository', {
      repositoryName: 'exorig/l2-vcs-gateway',
      encryption: ecr.RepositoryEncryption.AES_256,
      imageScanOnPush: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      lifecycleRules: [{ maxImageCount: 10 }],
    });
    this.l2VcsGatewayRepo.grantPull(this.hubRole);

    this.l3OrchestratorRepo = new ecr.Repository(this, 'L3OrchestratorRepository', {
      repositoryName: 'exorig/l3-orchestrator',
      encryption: ecr.RepositoryEncryption.AES_256,
      imageScanOnPush: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      lifecycleRules: [{ maxImageCount: 10 }],
    });
    this.l3OrchestratorRepo.grantPull(this.hubRole);

    // --- ECR Private Repositories for Cloud Worker & Environment Pack Images ---
    this.workerLinuxRepo = new ecr.Repository(this, 'WorkerLinuxRepository', {
      repositoryName: 'exorig/worker-linux',
      encryption: ecr.RepositoryEncryption.AES_256,
      imageScanOnPush: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      lifecycleRules: [{ maxImageCount: 15 }],
    });
    this.workerLinuxRepo.grantPull(this.hubRole);

    this.packsRepo = new ecr.Repository(this, 'PacksRepository', {
      repositoryName: 'exorig/packs',
      encryption: ecr.RepositoryEncryption.AES_256,
      imageScanOnPush: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      lifecycleRules: [{ maxImageCount: 25 }],
    });
    this.packsRepo.grantPull(this.hubRole);

    // --- Hub EC2 Launch Template + x86_64 t3.medium Instance ---
    const composeYaml = fs.readFileSync(path.join(__dirname, 'docker-compose.hub.yml'), 'utf8');
    const composeBase64 = Buffer.from(composeYaml, 'utf8').toString('base64');
    const workerSubnetIds = props.vpc.publicSubnets.map((s) => s.subnetId).join(',');

    const authProvider: HubAuthProvider = props.authProvider ?? 'cognito';
    const tenantMode: HubTenantMode = props.tenantMode ?? 'invite';
    const machineProvider: HubMachineProvider = props.machineProvider ?? 'aws-ec2';
    const modalSecretId = props.modalSecretId ?? 'exorig/platform/modal';
    const githubAppSecretId = props.githubAppSecretId ?? 'exorig/platform/github-app';
    const awsGpuQuotaVcpus = props.awsGpuQuotaVcpus ?? 0;
    const modalMaxGpus = props.modalMaxGpus ?? 10;
    const effectiveIssuer = (props.oidcIssuerUrlOverride ?? props.oidcIssuerUrl).replace(/\/+$/, '');
    const effectiveJwksUrl =
      props.oidcJwksUrl ??
      (authProvider === 'workos'
        ? `${effectiveIssuer}/oauth2/jwks`
        : `${effectiveIssuer}/.well-known/jwks.json`);
    const effectiveClientIds =
      props.oidcClientIds ?? `${props.webSpaClientId},${props.cliClientId}`;

    const hubUserData = ec2.UserData.forLinux();
    hubUserData.addCommands(
      'set -euo pipefail',
      'dnf update -y',
      'dnf install -y docker jq git amazon-ssm-agent',
      'mkdir -p /usr/local/lib/docker/cli-plugins',
      'if ! docker compose version >/dev/null 2>&1; then dnf install -y docker-compose-plugin || true; fi',
      'systemctl enable --now docker',
      'systemctl enable --now amazon-ssm-agent',
      'systemctl disable --now sshd || true',
      'mkdir -p /opt/exorig-hub',
      `echo '${composeBase64}' | base64 -d > /opt/exorig-hub/docker-compose.hub.yml`,
      'cat <<EOF > /opt/exorig-hub/.env',
      `AWS_REGION=${this.region}`,
      `EXORIG_AUTH_PROVIDER=${authProvider}`,
      `EXORIG_OIDC_ISSUER=${effectiveIssuer}`,
      `EXORIG_OIDC_ISSUER_URL=${effectiveIssuer}`,
      `EXORIG_OIDC_JWKS_URL=${effectiveJwksUrl}`,
      `EXORIG_OIDC_CLIENT_IDS=${effectiveClientIds}`,
      `EXORIG_TENANT_MODE=${tenantMode}`,
      `OIDC_ISSUER_URL=${effectiveIssuer}`,
      `OIDC_JWKS_URL=${effectiveJwksUrl}`,
      `OIDC_ALLOWED_CLIENT_IDS=${effectiveClientIds}`,
      `EXORIG_COGNITO_USER_POOL_ID=${props.userPool.userPoolId}`,
      `EXORIG_WEB_CLIENT_ID=${props.webSpaClientId}`,
      `EXORIG_CLI_CLIENT_ID=${props.cliClientId}`,
      `EXORIG_BOOTSTRAP_ADMIN_EMAIL=${props.bootstrapAdminEmail ?? ''}`,
      `EXORIG_TENANTS_TABLE=${props.tenantsTable.tableName}`,
      `EXORIG_MACHINES_TABLE=${props.machinesTable.tableName}`,
      `EXORIG_LEASES_TABLE=${props.leasesTable.tableName}`,
      `EXORIG_CHECKPOINTS_TABLE=${props.checkpointsTable.tableName}`,
      `EXORIG_WORKERS_TABLE=${props.workersTable.tableName}`,
      `EXORIG_STATE_BUCKET=${props.stateBucket.bucketName}`,
      `EXORIG_LORE_BLOBS_BUCKET=${props.loreBlobsBucket.bucketName}`,
      `EXORIG_ASSETS_BUCKET=${assets.bucketName}`,
      `EXORIG_ASSETS_TABLE=${catalog.tableName}`,
      `EXORIG_ARTIFACTS_BUCKET=${props.artifactsBucket.bucketName}`,
      `EXORIG_LINUX_LAUNCH_TEMPLATE_ID=${props.linuxLaunchTemplateId}`,
      `EXORIG_WINDOWS_LAUNCH_TEMPLATE_ID=${props.windowsLaunchTemplateId}`,
      `EXORIG_WORKER_SECURITY_GROUP_ID=${props.workerSecurityGroup.securityGroupId}`,
      `EXORIG_WORKER_SUBNET_IDS=${workerSubnetIds}`,
      `EXORIG_WORKER_INSTANCE_PROFILE_ARN=${props.workerInstanceProfileArn ?? ''}`,
      `EXORIG_DCV_CONFIG_PARAM=${props.dcvConfigParameterName}`,
      `EXORIG_L2_IMAGE=${this.l2VcsGatewayRepo.repositoryUri}:latest`,
      `EXORIG_L3_IMAGE=${this.l3OrchestratorRepo.repositoryUri}:latest`,
      'L2_LEASE_STORE=dynamodb',
      'ALLOW_TENANT_HEADER=false',
      `EXORIG_CORS_ORIGINS=${props.domainName ? `https://app.${props.domainName},http://localhost:5173` : 'http://localhost:5173'}`,
      `EXORIG_MACHINE_PROVIDER=${machineProvider}`,
      `EXORIG_MODAL_SECRET_ID=${modalSecretId}`,
      `EXORIG_GITHUB_APP_SECRET_ID=${githubAppSecretId}`,
      'EXORIG_L2_GATEWAY_URL=http://l2-vcs-gateway:8081',
      `EXORIG_AWS_GPU_QUOTA_VCPUS=${awsGpuQuotaVcpus}`,
      `EXORIG_MODAL_MAX_GPUS=${modalMaxGpus}`,
      'EOF',
      'chmod 0600 /opt/exorig-hub/.env',
    );

    this.hubLaunchTemplate = new ec2.LaunchTemplate(this, 'HubLaunchTemplate', {
      launchTemplateName: 'exorig-hub-runtime-x86-64',
      versionDescription:
        'ExoRig Hub t3.medium x86_64 (IMDSv2 hop=2 for Docker, encrypted EBS, zero SSH)',
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T3, ec2.InstanceSize.MEDIUM),
      machineImage: ec2.MachineImage.fromSsmParameter(
        '/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64',
        { os: ec2.OperatingSystemType.LINUX },
      ),
      instanceProfile: this.hubInstanceProfile,
      securityGroup: this.hubIngressSecurityGroup,
      httpEndpoint: true,
      httpTokens: ec2.LaunchTemplateHttpTokens.REQUIRED,
      httpPutResponseHopLimit: 2,
      ebsOptimized: true,
      userData: hubUserData,
      blockDevices: [
        {
          deviceName: '/dev/xvda',
          volume: ec2.BlockDeviceVolume.ebs(100, {
            volumeType: ec2.EbsDeviceVolumeType.GP3,
            encrypted: true,
            kmsKey: props.encryptionKey,
            deleteOnTermination: true,
          }),
        },
      ],
    });

    // Attach both the ALB ingress SG and the L1 Hub SG (internal Lore 41337/41339 + sidecar 9443).
    const cfnLt = this.hubLaunchTemplate.node.defaultChild as ec2.CfnLaunchTemplate;
    cfnLt.addPropertyOverride('LaunchTemplateData.SecurityGroupIds', [
      this.hubIngressSecurityGroup.securityGroupId,
      props.hubSecurityGroup.securityGroupId,
    ]);

    const hubSubnet = props.vpc.publicSubnets[0];
    this.hubInstance = new ec2.CfnInstance(this, 'HubInstance', {
      subnetId: hubSubnet.subnetId,
      launchTemplate: {
        launchTemplateId: this.hubLaunchTemplate.launchTemplateId,
        version: this.hubLaunchTemplate.latestVersionNumber,
      },
      tags: [
        { key: 'Name', value: 'exorig-hub-runtime' },
        { key: 'Project', value: 'exorig' },
        { key: 'Layer', value: 'L1' },
        { key: 'Role', value: 'hub' },
      ],
    });

    // --- Internet-facing Application Load Balancer (TLS 1.3, 3600s WebSocket idle timeout) ---
    this.alb = new elbv2.ApplicationLoadBalancer(this, 'HubAlb', {
      loadBalancerName: 'exorig-hub-alb',
      vpc: props.vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      internetFacing: true,
      securityGroup: this.albSecurityGroup,
      idleTimeout: cdk.Duration.seconds(3600),
      dropInvalidHeaderFields: true,
    });

    const orchestratorTargetGroup = new elbv2.ApplicationTargetGroup(
      this,
      'OrchestratorTargetGroup',
      {
        targetGroupName: 'exorig-hub-l3-orchestrator',
        vpc: props.vpc,
        protocol: elbv2.ApplicationProtocol.HTTP,
        port: 8080,
        targetType: elbv2.TargetType.INSTANCE,
        targets: [new elbv2Targets.InstanceIdTarget(this.hubInstance.ref, 8080)],
        stickinessCookieDuration: cdk.Duration.hours(1),
        healthCheck: {
          path: '/healthz',
          protocol: elbv2.Protocol.HTTP,
          healthyHttpCodes: '200',
          interval: cdk.Duration.seconds(30),
          timeout: cdk.Duration.seconds(5),
          healthyThresholdCount: 2,
          unhealthyThresholdCount: 3,
        },
      },
    );

    const vcsGatewayTargetGroup = new elbv2.ApplicationTargetGroup(
      this,
      'VcsGatewayTargetGroup',
      {
        targetGroupName: 'exorig-hub-l2-vcs-gateway',
        vpc: props.vpc,
        protocol: elbv2.ApplicationProtocol.HTTP,
        port: 8081,
        targetType: elbv2.TargetType.INSTANCE,
        targets: [new elbv2Targets.InstanceIdTarget(this.hubInstance.ref, 8081)],
        healthCheck: {
          path: '/healthz',
          protocol: elbv2.Protocol.HTTP,
          healthyHttpCodes: '200',
          interval: cdk.Duration.seconds(30),
          timeout: cdk.Duration.seconds(5),
          healthyThresholdCount: 2,
          unhealthyThresholdCount: 3,
        },
      },
    );

    if (props.domainName) {
      this.regionalCert = new RegionalDomainCert(this, 'RegionalDomainCert', {
        domainName: props.domainName,
        hostedZone: props.hostedZone,
      });

      const httpsListener = this.alb.addListener('HttpsListener', {
        port: 443,
        protocol: elbv2.ApplicationProtocol.HTTPS,
        certificates: [this.regionalCert.certificate],
        sslPolicy: elbv2.SslPolicy.TLS13_RES,
        defaultTargetGroups: [orchestratorTargetGroup],
      });

      httpsListener.addAction('VcsGatewayRouting', {
        priority: 10,
        conditions: [
          elbv2.ListenerCondition.pathPatterns([
            '/v1/leases*',
            '/v1/checkpoints*',
            '/v1/bridge*',
            '/mcp',
          ]),
        ],
        action: elbv2.ListenerAction.forward([vcsGatewayTargetGroup]),
      });

      this.alb.addRedirect({
        sourceProtocol: elbv2.ApplicationProtocol.HTTP,
        sourcePort: 80,
        targetProtocol: elbv2.ApplicationProtocol.HTTPS,
        targetPort: 443,
      });

      const apiDomain = `api.${props.domainName}`;
      const albTarget = route53.RecordTarget.fromAlias(
        new route53Targets.LoadBalancerTarget(this.alb),
      );

      this.apiARecord = new route53.ARecord(this, 'ApiARecord', {
        zone: this.regionalCert.hostedZone,
        recordName: apiDomain,
        target: albTarget,
      });

      new route53.AaaaRecord(this, 'ApiAaaaRecord', {
        zone: this.regionalCert.hostedZone,
        recordName: apiDomain,
        target: albTarget,
      });

      new cdk.CfnOutput(this, 'HubApiUrl', {
        value: `https://${apiDomain}`,
      });
      new cdk.CfnOutput(this, 'RegionalCertificateArn', {
        value: this.regionalCert.certificate.certificateArn,
        description: 'us-east-2 ACM certificate covering api and dcv subdomains',
      });
    } else {
      const httpListener = this.alb.addListener('HttpFallbackListener', {
        port: 80,
        protocol: elbv2.ApplicationProtocol.HTTP,
        defaultTargetGroups: [orchestratorTargetGroup],
      });

      httpListener.addAction('VcsGatewayFallbackRouting', {
        priority: 10,
        conditions: [
          elbv2.ListenerCondition.pathPatterns([
            '/v1/leases*',
            '/v1/checkpoints*',
            '/v1/bridge*',
            '/mcp',
          ]),
        ],
        action: elbv2.ListenerAction.forward([vcsGatewayTargetGroup]),
      });

      new cdk.CfnOutput(this, 'HubApiUrl', {
        value: `http://${this.alb.loadBalancerDnsName}`,
      });
    }

    new cdk.CfnOutput(this, 'HubInstanceId', {
      value: this.hubInstance.ref,
    });
    new cdk.CfnOutput(this, 'HubAlbDnsName', {
      value: this.alb.loadBalancerDnsName,
    });
    new cdk.CfnOutput(this, 'HubRoleArn', {
      value: this.hubRole.roleArn,
    });
    new cdk.CfnOutput(this, 'L2VcsGatewayRepoUri', {
      value: this.l2VcsGatewayRepo.repositoryUri,
    });
    new cdk.CfnOutput(this, 'L3OrchestratorRepoUri', {
      value: this.l3OrchestratorRepo.repositoryUri,
    });
    new cdk.CfnOutput(this, 'WorkerLinuxRepoUri', {
      value: this.workerLinuxRepo.repositoryUri,
    });
    new cdk.CfnOutput(this, 'PacksRepoUri', {
      value: this.packsRepo.repositoryUri,
    });
  }
}
