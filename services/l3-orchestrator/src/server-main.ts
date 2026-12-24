import {
  CognitoJwtVerifier,
  OidcJwtVerifier,
  detectAuthProvider,
  type AuthProvider,
} from './auth/index.js';
import {
  ControlPlaneServer,
  CoordinatorEngine,
  Hs256JwtVerifier,
  type JwtVerifier,
} from './coordinator/index.js';
import {
  AwsEc2MachineProvider,
  InMemoryBudgetGate,
  MockMachineProvider,
  type MachineProvider,
} from './machines/index.js';
import {
  InMemorySnapshotIndexStore,
  S3SnapshotIndexStore,
  type SnapshotIndexStore,
} from './snapshot/index.js';
import {
  DynamoDbProjectStore,
  InMemoryProjectStore,
  ProjectService,
} from './projects/index.js';
import {
  CognitoIdentityAdmin,
  DynamoDbTenantStore,
  InMemoryByokVault,
  InMemoryIdentityAdmin,
  InMemoryTenantStore,
  NoopIdentityAdmin,
  SecretsManagerByokVault,
  TenantService,
  type IdentityAdmin,
  type TenantMode,
} from './tenants/index.js';

function parseCsvEnv(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function parseAuthProviderEnv(value: string | undefined): AuthProvider | undefined {
  if (!value) return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'workos' || normalized === 'cognito') {
    return normalized;
  }
  throw new Error(
    `Unsupported EXORIG_AUTH_PROVIDER="${value}" (expected "workos" or "cognito")`,
  );
}

function parseTenantModeEnv(value: string | undefined): TenantMode {
  if (!value || value.trim().length === 0) return 'invite';
  const normalized = value.trim().toLowerCase();
  if (normalized === 'invite' || normalized === 'workos-org') {
    return normalized;
  }
  throw new Error(
    `Unsupported EXORIG_TENANT_MODE="${value}" (expected "invite" or "workos-org")`,
  );
}

async function main(): Promise<void> {
  const port = Number(process.env.PORT ?? '8080');
  const host = process.env.HOST ?? '0.0.0.0';
  const region = process.env.AWS_REGION ?? 'us-east-2';

  const explicitAuthProvider = parseAuthProviderEnv(
    process.env.EXORIG_AUTH_PROVIDER,
  );
  const tenantMode = parseTenantModeEnv(process.env.EXORIG_TENANT_MODE);
  const cognitoPoolId =
    process.env.EXORIG_COGNITO_USER_POOL_ID ?? process.env.COGNITO_USER_POOL_ID;
  const oidcIssuerUrl =
    process.env.EXORIG_OIDC_ISSUER_URL ?? process.env.EXORIG_OIDC_ISSUER;
  const oidcJwksUrl = process.env.EXORIG_OIDC_JWKS_URL;
  const allowedClientIds = Array.from(
    new Set([
      ...parseCsvEnv(process.env.EXORIG_OIDC_CLIENT_IDS),
      ...parseCsvEnv(process.env.COGNITO_ALLOWED_CLIENT_IDS),
      ...parseCsvEnv(process.env.EXORIG_WEB_CLIENT_ID),
      ...parseCsvEnv(process.env.EXORIG_CLI_CLIENT_ID),
    ]),
  );
  const devJwtSecret = process.env.EXORIG_JWT_SECRET;

  let resolvedAuthProvider: AuthProvider | 'dev-hs256';
  let jwtVerifier: JwtVerifier;

  if (
    explicitAuthProvider === 'workos' ||
    (!explicitAuthProvider &&
      oidcIssuerUrl &&
      detectAuthProvider(oidcIssuerUrl) === 'workos')
  ) {
    if (!oidcIssuerUrl) {
      throw new Error(
        'EXORIG_OIDC_ISSUER_URL is required when EXORIG_AUTH_PROVIDER=workos',
      );
    }
    resolvedAuthProvider = 'workos';
    jwtVerifier = new OidcJwtVerifier({
      issuer: oidcIssuerUrl,
      authProvider: 'workos',
      jwksUrl: oidcJwksUrl || undefined,
      allowedClientIds,
    });
  } else if (cognitoPoolId || oidcIssuerUrl) {
    resolvedAuthProvider = 'cognito';
    if (cognitoPoolId) {
      jwtVerifier = new CognitoJwtVerifier({
        region,
        userPoolId: cognitoPoolId,
        issuer: oidcIssuerUrl || undefined,
        jwksUrl: oidcJwksUrl || undefined,
        allowedClientIds,
      });
    } else {
      jwtVerifier = new OidcJwtVerifier({
        issuer: oidcIssuerUrl!,
        authProvider: 'cognito',
        jwksUrl: oidcJwksUrl || undefined,
        allowedClientIds,
      });
    }
  } else if (devJwtSecret) {
    resolvedAuthProvider = 'dev-hs256';
    jwtVerifier = new Hs256JwtVerifier(devJwtSecret);
  } else {
    throw new Error(
      'Set EXORIG_OIDC_ISSUER_URL (WorkOS/OIDC), EXORIG_COGNITO_USER_POOL_ID (Cognito), or EXORIG_JWT_SECRET (dev) to start l3-orchestrator',
    );
  }

  const budgetGate = new InMemoryBudgetGate();
  const useAwsRuntime = Boolean(
    process.env.EXORIG_USE_AWS === 'true' ||
      resolvedAuthProvider === 'cognito' ||
      resolvedAuthProvider === 'workos',
  );

  const workerSubnets = parseCsvEnv(
    process.env.EXORIG_WORKER_SUBNET_IDS ?? process.env.EXORIG_WORKER_SUBNET_ID,
  );
  const workerSgIds = parseCsvEnv(
    process.env.EXORIG_WORKER_SG_IDS ??
      process.env.EXORIG_WORKER_SECURITY_GROUP_ID,
  );
  const sidecarPort = Number(process.env.EXORIG_SIDECAR_PORT ?? '9443');

  const machineProvider: MachineProvider = useAwsRuntime
    ? new AwsEc2MachineProvider({
        region,
        budgetGate,
        defaultSubnetId: workerSubnets[0],
        defaultSecurityGroupIds:
          workerSgIds.length > 0 ? workerSgIds : undefined,
        defaultIamInstanceProfileArn:
          process.env.EXORIG_WORKER_INSTANCE_PROFILE_ARN,
        dcvGatewayBaseUrl: process.env.EXORIG_DCV_GATEWAY_URL,
        sidecarPort: Number.isFinite(sidecarPort) ? sidecarPort : 9443,
        artifactsBucket: process.env.EXORIG_ARTIFACTS_BUCKET,
      })
    : new MockMachineProvider({ budgetGate });

  const stateBucket = process.env.EXORIG_STATE_BUCKET;
  const snapshotStore: SnapshotIndexStore = stateBucket
    ? new S3SnapshotIndexStore({ bucket: stateBucket, region })
    : new InMemorySnapshotIndexStore();

  const tenantsTable = process.env.EXORIG_TENANTS_TABLE;
  const tenantStore = tenantsTable
    ? new DynamoDbTenantStore({ tableName: tenantsTable, region })
    : new InMemoryTenantStore();

  const l2GatewayUrl = process.env.EXORIG_L2_GATEWAY_URL;
  const projectStore = tenantsTable
    ? new DynamoDbProjectStore({ tableName: tenantsTable, region })
    : new InMemoryProjectStore();
  const projectService = new ProjectService({
    store: projectStore,
    l2GatewayUrl,
  });

  let identityAdmin: IdentityAdmin;
  if (resolvedAuthProvider === 'cognito' && cognitoPoolId) {
    identityAdmin = new CognitoIdentityAdmin({
      region,
      userPoolId: cognitoPoolId,
    });
  } else if (resolvedAuthProvider === 'workos') {
    identityAdmin = new NoopIdentityAdmin();
  } else {
    identityAdmin = new InMemoryIdentityAdmin();
  }

  const byokVault = useAwsRuntime
    ? new SecretsManagerByokVault({ region })
    : new InMemoryByokVault();

  const tenantService = new TenantService({
    store: tenantStore,
    identityAdmin,
    byokVault,
    tenantMode,
    bootstrapAdminEmail: process.env.EXORIG_BOOTSTRAP_ADMIN_EMAIL,
  });

  const coordinator = new CoordinatorEngine({
    machineProvider,
    snapshotStore,
    snapshotBucket: stateBucket ?? 'exorig-state',
    sidecarAuthToken: process.env.EXORIG_SIDECAR_TOKEN,
  });

  const corsAllowedOrigins = parseCsvEnv(process.env.EXORIG_CORS_ORIGINS);
  const server = new ControlPlaneServer({
    coordinator,
    jwtVerifier,
    tenantService,
    projectService,
    l2GatewayUrl,
    corsAllowedOrigins:
      corsAllowedOrigins.length > 0 ? corsAllowedOrigins : undefined,
  });

  const info = await server.listen(port, host);
  console.log(
    JSON.stringify({
      event: 'server_started',
      service: 'l3-orchestrator',
      url: info.url,
      authProvider: resolvedAuthProvider,
      tenantMode,
      region,
    }),
  );

  const shutdown = async () => {
    await server.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

void main();
