#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import {
  ExorigHubRuntimeStack,
  type HubAuthProvider,
  type HubMachineProvider,
  type HubTenantMode,
} from '../hub';
import { ExorigEdgeCertsStack, ExorigL0SubstrateStack } from '../l0-substrate';
import { ExorigL1MachineRuntimeStack } from '../l1-machine-runtime';
import { ExorigWebEdgeStack } from '../web-edge';

const DEFAULT_REGION = 'us-east-2';
const EDGE_CERT_REGION = 'us-east-1';

const app = new cdk.App();

const account = process.env.EXORIG_AWS_ACCOUNT ?? process.env.CDK_DEFAULT_ACCOUNT;
const region = process.env.EXORIG_AWS_REGION ?? process.env.CDK_DEFAULT_REGION ?? DEFAULT_REGION;
const primaryEnv: cdk.Environment = { account, region };
const edgeCertEnv: cdk.Environment = { account, region: EDGE_CERT_REGION };

const enableDomainRaw = app.node.tryGetContext('enableDomain');
const enableDomain =
  enableDomainRaw === undefined ? true : String(enableDomainRaw).toLowerCase() !== 'false';
const domainName = enableDomain
  ? ((app.node.tryGetContext('domainName') as string | undefined) ?? 'exorig.dev')
  : undefined;

const linuxAmiId = app.node.tryGetContext('linuxAmiId') as string | undefined;
const windowsAmiId = app.node.tryGetContext('windowsAmiId') as string | undefined;
const dcvClientCidr = app.node.tryGetContext('dcvClientCidr') as string | undefined;
const dcvGatewayHostname =
  (app.node.tryGetContext('dcvGatewayHostname') as string | undefined) ??
  (domainName ? `dcv.${domainName}` : undefined);
const bootstrapAdminEmail = app.node.tryGetContext('bootstrapAdminEmail') as string | undefined;
const edgeCertArn = app.node.tryGetContext('edgeCertArn') as string | undefined;

const rawAuthProvider = (app.node.tryGetContext('authProvider') as string | undefined) ?? 'cognito';
if (rawAuthProvider !== 'cognito' && rawAuthProvider !== 'workos') {
  throw new Error(`Invalid CDK context authProvider="${rawAuthProvider}" (expected "cognito" or "workos")`);
}
const authProvider: HubAuthProvider = rawAuthProvider;

const rawTenantMode = (app.node.tryGetContext('tenantMode') as string | undefined) ?? 'invite';
if (rawTenantMode !== 'invite' && rawTenantMode !== 'workos-org') {
  throw new Error(`Invalid CDK context tenantMode="${rawTenantMode}" (expected "invite" or "workos-org")`);
}
const tenantMode: HubTenantMode = rawTenantMode;

const oidcIssuerUrlOverride = app.node.tryGetContext('oidcIssuerUrl') as string | undefined;
const oidcJwksUrl = app.node.tryGetContext('oidcJwksUrl') as string | undefined;
const oidcClientIds = app.node.tryGetContext('oidcClientIds') as string | undefined;

const rawMachineProvider =
  (app.node.tryGetContext('machineProvider') as string | undefined) ?? 'aws-ec2';
if (
  rawMachineProvider !== 'hybrid' &&
  rawMachineProvider !== 'modal' &&
  rawMachineProvider !== 'aws-ec2' &&
  rawMachineProvider !== 'mock'
) {
  throw new Error(
    `Invalid CDK context machineProvider="${rawMachineProvider}" (expected "hybrid", "modal", "aws-ec2", or "mock")`,
  );
}
const machineProvider: HubMachineProvider = rawMachineProvider;
const modalSecretId =
  (app.node.tryGetContext('modalSecretId') as string | undefined) ?? 'exorig/platform/modal';
const githubAppSecretId =
  (app.node.tryGetContext('githubAppSecretId') as string | undefined) ??
  'exorig/platform/github-app';
const awsGpuQuotaVcpus = Number(
  (app.node.tryGetContext('awsGpuQuotaVcpus') as string | undefined) ?? '0',
);
const modalMaxGpus = Number((app.node.tryGetContext('modalMaxGpus') as string | undefined) ?? '10');
if (!Number.isFinite(awsGpuQuotaVcpus) || awsGpuQuotaVcpus < 0) {
  throw new Error(`Invalid CDK context awsGpuQuotaVcpus="${awsGpuQuotaVcpus}"`);
}
if (!Number.isFinite(modalMaxGpus) || modalMaxGpus < 0) {
  throw new Error(`Invalid CDK context modalMaxGpus="${modalMaxGpus}"`);
}

const edgeCertsStack =
  domainName && !edgeCertArn
    ? new ExorigEdgeCertsStack(app, 'ExorigEdgeCertsStack', {
        env: edgeCertEnv,
        domainName,
        description:
          'ExoRig Cross-Region Edge ACM Certificate (us-east-1) for CloudFront & Cognito custom domain',
      })
    : undefined;

const l0Stack = new ExorigL0SubstrateStack(app, 'ExorigL0SubstrateStack', {
  env: primaryEnv,
  crossRegionReferences: true,
  description: 'ExoRig L0 Cloud Substrate (VPC, Cognito OIDC, S3/DynamoDB, Tenant ABAC, Budget Guard)',
  auth: {
    baseDomain: domainName ?? 'exorig.dev',
    // Disable Cognito prefix domain when attaching custom domain `auth.<domainName>` in ExorigWebEdgeStack.
    enablePrefixDomain: !enableDomain,
  },
});

const l1Stack = new ExorigL1MachineRuntimeStack(app, 'ExorigL1MachineRuntimeStack', {
  env: primaryEnv,
  description:
    'ExoRig L1 Machine Runtime (Zero-SSH SG, Worker IAM, IMDSv2 Launch Templates, Idle Reaper, Spot Handler, NICE DCV Gateway)',
  vpc: l0Stack.network.vpc,
  stateBucket: l0Stack.storage.stateBucket,
  artifactsBucket: l0Stack.storage.artifactsBucket,
  machinesTable: l0Stack.storage.machinesTable,
  encryptionKey: l0Stack.encryptionKey,
  eventBus: l0Stack.eventBus,
  oidcIssuerUrl: l0Stack.auth.oidcIssuerUrl,
  tenantPermissionsBoundary: l0Stack.tenantIsolation.tenantPermissionsBoundary,
  linuxAmiId,
  windowsAmiId,
  dcvClientCidr,
  dcvGatewayHostname,
});
l1Stack.addStackDependency(l0Stack);

const webEdgeStack = new ExorigWebEdgeStack(app, 'ExorigWebEdgeStack', {
  env: primaryEnv,
  crossRegionReferences: true,
  description:
    'ExoRig Web Console Edge (S3 + CloudFront OAC + SPA fallback + Route 53 + Cognito custom auth domain)',
  userPool: l0Stack.auth.userPool,
  domainName,
  edgeCertificate: edgeCertsStack?.edgeCertificate,
  edgeCertificateArn: edgeCertArn,
});
webEdgeStack.addStackDependency(l0Stack);
if (edgeCertsStack) {
  webEdgeStack.addStackDependency(edgeCertsStack);
}

const hubRuntimeStack = new ExorigHubRuntimeStack(app, 'ExorigHubRuntimeStack', {
  env: primaryEnv,
  description:
    'ExoRig Persistent Hub Runtime (t3.medium x86_64, IMDSv2, zero SSH, HTTPS TLS 1.3 ALB with 3600s WebSocket timeout)',
  vpc: l0Stack.network.vpc,
  encryptionKey: l0Stack.encryptionKey,
  eventBus: l0Stack.eventBus,
  userPool: l0Stack.auth.userPool,
  oidcIssuerUrl: l0Stack.auth.oidcIssuerUrl,
  webSpaClientId: l0Stack.auth.webSpaClient.userPoolClientId,
  cliClientId: l0Stack.auth.cliClient.userPoolClientId,
  stateBucket: l0Stack.storage.stateBucket,
  loreBlobsBucket: l0Stack.storage.loreBlobsBucket,
  artifactsBucket: l0Stack.storage.artifactsBucket,
  tenantsTable: l0Stack.storage.tenantsTable,
  machinesTable: l0Stack.storage.machinesTable,
  leasesTable: l0Stack.storage.leasesTable,
  checkpointsTable: l0Stack.storage.checkpointsTable,
  workersTable: l0Stack.storage.workersTable,
  boardTable: l0Stack.storage.boardTable,
  hubSecurityGroup: l1Stack.securityGroups.hubSecurityGroup,
  workerSecurityGroup: l1Stack.securityGroups.workerSecurityGroup,
  workerRole: l1Stack.workerIdentity.role,
  workerInstanceProfileArn: l1Stack.workerIdentity.instanceProfile.instanceProfileArn,
  linuxLaunchTemplateId: l1Stack.launchTemplates.linuxHeadlessTemplate.launchTemplateId ?? '',
  windowsLaunchTemplateId: l1Stack.launchTemplates.windowsVirtualGuiTemplate.launchTemplateId ?? '',
  dcvConfigParameterName: l1Stack.dcvGateway.configParameter.parameterName,
  domainName,
  bootstrapAdminEmail,
  authProvider,
  oidcIssuerUrlOverride,
  oidcJwksUrl,
  oidcClientIds,
  tenantMode,
  machineProvider,
  modalSecretId,
  githubAppSecretId,
  awsGpuQuotaVcpus,
  modalMaxGpus,
});
hubRuntimeStack.addStackDependency(l0Stack);
hubRuntimeStack.addStackDependency(l1Stack);
