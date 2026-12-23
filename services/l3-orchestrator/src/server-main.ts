import { CognitoJwtVerifier } from './auth/cognito-verifier.js';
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
  CognitoIdentityAdmin,
  DynamoDbTenantStore,
  InMemoryByokVault,
  InMemoryIdentityAdmin,
  InMemoryTenantStore,
  SecretsManagerByokVault,
  TenantService,
} from './tenants/index.js';

function parseCsvEnv(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

async function main(): Promise<void> {
  const port = Number(process.env.PORT ?? '8080');
  const host = process.env.HOST ?? '0.0.0.0';
  const region = process.env.AWS_REGION ?? 'us-east-2';

  const cognitoPoolId =
    process.env.EXORIG_COGNITO_USER_POOL_ID ?? process.env.COGNITO_USER_POOL_ID;
  const oidcIssuer = process.env.EXORIG_OIDC_ISSUER;
  const allowedClientIds = Array.from(
    new Set([
      ...parseCsvEnv(process.env.COGNITO_ALLOWED_CLIENT_IDS),
      ...parseCsvEnv(process.env.EXORIG_WEB_CLIENT_ID),
      ...parseCsvEnv(process.env.EXORIG_CLI_CLIENT_ID),
    ]),
  );
  const devJwtSecret = process.env.EXORIG_JWT_SECRET;

  let jwtVerifier: JwtVerifier;
  if (cognitoPoolId) {
    jwtVerifier = new CognitoJwtVerifier({
      region,
      userPoolId: cognitoPoolId,
      issuer: oidcIssuer || undefined,
      allowedClientIds,
    });
  } else if (devJwtSecret) {
    jwtVerifier = new Hs256JwtVerifier(devJwtSecret);
  } else {
    throw new Error(
      'Set EXORIG_COGNITO_USER_POOL_ID (or COGNITO_USER_POOL_ID) for production, or EXORIG_JWT_SECRET for dev',
    );
  }

  const budgetGate = new InMemoryBudgetGate();
  const useAwsRuntime = Boolean(
    process.env.EXORIG_USE_AWS === 'true' || cognitoPoolId,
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

  const identityAdmin = cognitoPoolId
    ? new CognitoIdentityAdmin({ region, userPoolId: cognitoPoolId })
    : new InMemoryIdentityAdmin();

  const byokVault = useAwsRuntime
    ? new SecretsManagerByokVault({ region })
    : new InMemoryByokVault();

  const tenantService = new TenantService({
    store: tenantStore,
    identityAdmin,
    byokVault,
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
    corsAllowedOrigins:
      corsAllowedOrigins.length > 0 ? corsAllowedOrigins : undefined,
  });

  const info = await server.listen(port, host);
  console.log(
    JSON.stringify({
      event: 'server_started',
      service: 'l3-orchestrator',
      url: info.url,
      authMode: cognitoPoolId ? 'cognito-rs256-jwks' : 'dev-hs256',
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
