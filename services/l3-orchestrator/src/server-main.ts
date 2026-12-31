import { AssetService } from './assets/service.js';
import { Catalog } from './assets/store.js';
import { Blobs } from './assets/blobs.js';
import { ArtifactService } from './artifacts/index.js';
import {
  BoardService,
  DynamoDbBoardStore,
  InMemoryBoardStore,
  type BoardStore,
} from './board/index.js';
import {
  CheckpointService,
  DynamoCheckpointStore,
  InMemoryCheckpointStore,
  type CheckpointStore,
} from './checkpoints/index.js';
import {
  AwsSecretsManagerToolSecretStore,
  ConnectorService,
  DynamoDbConnectorStore,
  InMemoryConnectorStore,
  InMemoryToolSecretStore,
  type ConnectorStore,
  type ToolSecretStore,
} from './connectors/index.js';
import {
  DynamoRemoteMcpServerStore,
  InMemoryRemoteMcpServerStore,
  RemoteMcpServerService,
  type RemoteMcpServerStore,
} from './mcp-servers/index.js';
import {
  CognitoJwtVerifier,
  OidcJwtVerifier,
  detectAuthProvider,
  type AuthProvider,
} from './auth/index.js';
import {
  ControlPlaneServer,
  CoordinatorEngine,
  DynamoDbWorkerStore,
  Hs256JwtVerifier,
  InMemoryWorkerStore,
  type JwtVerifier,
  type WorkerStore,
} from './coordinator/index.js';
import {
  GitHubAppClient,
  GitHubService,
  InMemoryGitHubPatVault,
  SecretsManagerGitHubPatVault,
  parseGitHubOwnerRepo,
} from './github/index.js';
import {
  AwsEc2MachineProvider,
  HybridMachineRouter,
  InMemoryBudgetGate,
  MockMachineProvider,
  ModalMachineProvider,
  type MachineProvider,
} from './machines/index.js';
import {
  DynamoDbProjectStore,
  InMemoryProjectStore,
  ProjectService,
} from './projects/index.js';
import {
  DynamoDbShowcaseStore,
  InMemoryShowcaseStore,
  ShowcaseService,
  type ShowcaseStore,
} from './showcase/index.js';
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
  NoopIdentityAdmin,
  SecretsManagerByokVault,
  TenantService,
  type IdentityAdmin,
  type TenantMode,
} from './tenants/index.js';

type MachineProviderMode = 'hybrid' | 'modal' | 'aws-ec2' | 'mock';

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

function parseMachineProviderMode(
  value: string | undefined,
  defaultMode: MachineProviderMode,
): MachineProviderMode {
  if (!value || value.trim().length === 0) return defaultMode;
  const normalized = value.trim().toLowerCase();
  if (
    normalized === 'hybrid' ||
    normalized === 'modal' ||
    normalized === 'aws-ec2' ||
    normalized === 'mock'
  ) {
    return normalized;
  }
  throw new Error(
    `Unsupported EXORIG_MACHINE_PROVIDER="${value}" (expected hybrid, modal, aws-ec2, or mock)`,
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
  const resolvedSidecarPort = Number.isFinite(sidecarPort) ? sidecarPort : 9443;

  const modalSecretId =
    process.env.EXORIG_MODAL_SECRET_ID || 'exorig/platform/modal';
  const awsGpuQuotaVcpus = Math.max(
    0,
    Number(process.env.EXORIG_AWS_GPU_QUOTA_VCPUS ?? '0') || 0,
  );
  const modalMaxGpus = Math.max(
    1,
    Number(process.env.EXORIG_MODAL_MAX_GPUS ?? '10') || 10,
  );

  const machineProviderMode = parseMachineProviderMode(
    process.env.EXORIG_MACHINE_PROVIDER,
    useAwsRuntime ? 'aws-ec2' : 'mock',
  );

  const buildAwsProvider = () =>
    new AwsEc2MachineProvider({
      region,
      budgetGate,
      defaultSubnetId: workerSubnets[0],
      defaultSubnetIds: workerSubnets.length > 0 ? workerSubnets : undefined,
      defaultSecurityGroupIds:
        workerSgIds.length > 0 ? workerSgIds : undefined,
      defaultIamInstanceProfileArn:
        process.env.EXORIG_WORKER_INSTANCE_PROFILE_ARN,
      defaultWindowsAmiId: process.env.EXORIG_WINDOWS_AMI_ID,
      defaultLinuxAmiId: process.env.EXORIG_LINUX_AMI_ID,
      defaultLinuxGpuAmiId: process.env.EXORIG_LINUX_GPU_AMI_ID,
      defaultLinuxContainerImage:
        process.env.EXORIG_MODAL_DEFAULT_IMAGE || 'debian:bookworm-slim',
      dcvGatewayBaseUrl: process.env.EXORIG_DCV_GATEWAY_URL,
      sidecarPort: resolvedSidecarPort,
      artifactsBucket: process.env.EXORIG_ARTIFACTS_BUCKET,
      windowsSidecarDownloadUrl:
        process.env.EXORIG_WINDOWS_SIDECAR_URL || undefined,
      windowsCliDownloadUrl: process.env.EXORIG_WINDOWS_CLI_URL || undefined,
      autoUpgradeWindowsDesktopOnStart: useAwsRuntime,
      waitForSidecarHealth: true,
    });

  const buildModalProvider = () =>
    new ModalMachineProvider({
      budgetGate,
      region,
      secretId: modalSecretId,
      appName: process.env.EXORIG_MODAL_APP_NAME || 'exorig-workers',
      defaultImage: process.env.EXORIG_MODAL_DEFAULT_IMAGE || 'debian:bookworm-slim',
      sidecarPort: resolvedSidecarPort,
      artifactsBucket: process.env.EXORIG_ARTIFACTS_BUCKET,
    });

  const awsLinuxAmiReady = Boolean(process.env.EXORIG_LINUX_AMI_ID?.trim());
  const awsLinuxGpuAmiReady = Boolean(
    process.env.EXORIG_LINUX_GPU_AMI_ID?.trim(),
  );

  let machineProvider: MachineProvider;
  switch (machineProviderMode) {
    case 'hybrid': {
      machineProvider = new HybridMachineRouter({
        awsProvider: buildAwsProvider(),
        modalProvider: buildModalProvider(),
        awsGpuQuotaVcpus,
        modalMaxConcurrentGpus: modalMaxGpus,
        awsLinuxAmiReady,
        awsLinuxGpuAmiReady,
      });
      break;
    }
    case 'modal': {
      machineProvider = buildModalProvider();
      break;
    }
    case 'aws-ec2': {
      machineProvider = buildAwsProvider();
      break;
    }
    case 'mock':
    default: {
      machineProvider = new MockMachineProvider({ budgetGate });
      break;
    }
  }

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

  const githubAppSecretId =
    process.env.EXORIG_GITHUB_APP_SECRET_ID || 'exorig/platform/github-app';
  const githubAppClient = new GitHubAppClient({
    secretId: githubAppSecretId,
    region,
  });
  const githubPatVault = useAwsRuntime
    ? new SecretsManagerGitHubPatVault({ region })
    : new InMemoryGitHubPatVault();
  const githubService = new GitHubService({
    appClient: githubAppClient,
    tenantStore,
    patVault: githubPatVault,
    l2GatewayUrl,
  });

  const tenantService = new TenantService({
    store: tenantStore,
    identityAdmin,
    byokVault,
    tenantMode,
    bootstrapAdminEmail: process.env.EXORIG_BOOTSTRAP_ADMIN_EMAIL,
  });

  const workersTable = process.env.EXORIG_WORKERS_TABLE;
  const workerStore: WorkerStore = workersTable
    ? new DynamoDbWorkerStore({ tableName: workersTable, region })
    : new InMemoryWorkerStore();

  const autoSnapshotMinutesRaw = Number(
    process.env.EXORIG_AUTO_SNAPSHOT_MINUTES ?? '15',
  );
  const autoSnapshotIntervalMinutes =
    Number.isFinite(autoSnapshotMinutesRaw) && autoSnapshotMinutesRaw >= 0
      ? autoSnapshotMinutesRaw
      : 15;

  const coordinator: CoordinatorEngine = new CoordinatorEngine({
    machineProvider,
    snapshotStore,
    workerStore,
    snapshotBucket: stateBucket ?? 'exorig-state',
    sidecarAuthToken: process.env.EXORIG_SIDECAR_TOKEN,
    autoSnapshotIntervalMinutes,
    costMeterIntervalMs: 60_000,
    resolveCredentialPayload: (tenantId, agentProfile, credentialId) =>
      tenantService.resolveCredentialPayloadForWorker(
        tenantId,
        agentProfile,
        credentialId,
      ),
    resolveProjectBootstrap: async (tenantId, projectId) => {
      const project = await projectService.getProject(tenantId, projectId);
      if (project.repos.length === 0) return undefined;
      const repos = await Promise.all(
        project.repos.map(async (repo) => {
          const parsed = parseGitHubOwnerRepo(repo.git_url);
          let authToken: string | undefined;
          if (parsed && repo.git_url.toLowerCase().startsWith('https://')) {
            try {
              authToken = await githubService.resolveTransientGitToken(
                tenantId,
                parsed.owner,
                parsed.repo,
              );
            } catch {
              authToken = undefined;
            }
          }
          const mountPath = repo.mount_path.startsWith('/workspace/')
            ? repo.mount_path
            : `/workspace/${repo.mount_path.replace(/^\/+/, '')}`;
          return {
            alias: repo.alias,
            clone_url: repo.git_url,
            branch: repo.default_branch,
            mount_path: mountPath,
            ...(authToken ? { auth_token: authToken } : {}),
          };
        }),
      );
      return {
        repos,
        git_user_name: 'ExoRig Agent',
        git_user_email: 'agent@exorig.dev',
      };
    },
    resolveWorkerPushTarget: async (tenantId, projectId, selector) => {
      let matchedRepo:
        | {
            alias: string;
            git_url: string;
            default_branch: string;
            mount_path: string;
          }
        | undefined;
      if (projectId) {
        try {
          const project = await projectService.getProject(tenantId, projectId);
          matchedRepo =
            (selector.alias
              ? project.repos.find((r) => r.alias === selector.alias)
              : undefined) ??
            (selector.mountPath
              ? project.repos.find(
                  (r) =>
                    r.mount_path === selector.mountPath ||
                    `/workspace/${r.mount_path.replace(/^\/+/, '')}` ===
                      selector.mountPath,
                )
              : undefined) ??
            project.repos[0];
        } catch {
          matchedRepo = undefined;
        }
      }
      const parsed = matchedRepo
        ? parseGitHubOwnerRepo(matchedRepo.git_url)
        : undefined;
      let authToken: string | undefined;
      try {
        authToken = await githubService.resolveTransientGitToken(
          tenantId,
          parsed?.owner,
          parsed?.repo,
        );
      } catch {
        authToken = undefined;
      }
      return {
        alias: matchedRepo?.alias ?? selector.alias,
        mountPath: matchedRepo
          ? matchedRepo.mount_path.startsWith('/workspace/')
            ? matchedRepo.mount_path
            : `/workspace/${matchedRepo.mount_path.replace(/^\/+/, '')}`
          : selector.mountPath,
        gitUrl: matchedRepo?.git_url,
        baseBranch: matchedRepo?.default_branch,
        authToken,
      };
    },
    createPullRequest: (tenantId, params) =>
      githubService.createPullRequestForRepo(tenantId, params),
    recordUsageUsd: (tenantId, deltaUsd) =>
      tenantService.recordUsageUsd(tenantId, deltaUsd),
    markCredentialRateLimited: (tenantId, credentialId, cooldownMs) =>
      tenantService.markCredentialRateLimited(
        tenantId,
        credentialId,
        cooldownMs,
      ),
    selectFailoverCredential: (tenantId, agentProfile, excludeCredentialIds) =>
      tenantService.selectCredentialForWorker(
        tenantId,
        agentProfile,
        'auto',
        coordinator.countActiveWorkersByCredential(tenantId),
        excludeCredentialIds,
      ),
  });

  const artifactsBucket = process.env.EXORIG_ARTIFACTS_BUCKET;
  const artifactService = new ArtifactService({
    bucket: artifactsBucket,
    region,
  });

  const boardTable =
    process.env.EXORIG_BOARD_TABLE?.trim() ||
    (workersTable ? 'exorig-board' : undefined);
  const boardStore: BoardStore = boardTable
    ? new DynamoDbBoardStore({ tableName: boardTable, region })
    : new InMemoryBoardStore();
  const boardService = new BoardService({ store: boardStore });

  const connectorStore: ConnectorStore = tenantsTable
    ? new DynamoDbConnectorStore({ tableName: tenantsTable, region })
    : new InMemoryConnectorStore();
  const toolSecretStore: ToolSecretStore = useAwsRuntime
    ? new AwsSecretsManagerToolSecretStore({ region })
    : new InMemoryToolSecretStore();
  const connectorService = new ConnectorService({
    store: connectorStore,
    secretStore: toolSecretStore,
  });

  const remoteMcpServerStore: RemoteMcpServerStore = tenantsTable
    ? new DynamoRemoteMcpServerStore({ tableName: tenantsTable, region })
    : new InMemoryRemoteMcpServerStore();
  const remoteMcpServerService = new RemoteMcpServerService({
    store: remoteMcpServerStore,
    secretStore: toolSecretStore,
    proxyBaseOrigin:
      process.env.EXORIG_PUBLIC_API_URL || 'https://api.exorig.dev',
  });

  const showcaseStore: ShowcaseStore = tenantsTable
    ? new DynamoDbShowcaseStore({ tableName: tenantsTable, region })
    : new InMemoryShowcaseStore();
  const showcaseService = new ShowcaseService({
    store: showcaseStore,
    bucket: artifactsBucket,
    region,
    publicApiBaseUrl: process.env.EXORIG_PUBLIC_API_URL || 'https://api.exorig.dev',
    listTenants: () => tenantService.listTenants(),
    getTenant: (tid) => tenantService.getTenantRecordById(tid),
  });

  const checkpointStore: CheckpointStore = tenantsTable
    ? new DynamoCheckpointStore({ tableName: tenantsTable, region })
    : new InMemoryCheckpointStore();
  const checkpointService = new CheckpointService({
    store: checkpointStore,
    artifactService,
  });

  coordinator.setArtifactService(artifactService);
  coordinator.setBoardService(
    boardService,
    process.env.EXORIG_PUBLIC_API_URL || 'https://api.exorig.dev',
  );
  coordinator.setCheckpointService(checkpointService);
  coordinator.setRemoteMcpServerService(remoteMcpServerService);
  const hydratedWorkers = await coordinator.hydrate();
  coordinator.startBackgroundLoops();

  const firstConfiguredIssuer = oidcIssuerUrl
    ? oidcIssuerUrl
        .split(',')
        .map((s) => s.trim())
        .find((s) => s.length > 0) ?? ''
    : cognitoPoolId
      ? `https://cognito-idp.${region}.amazonaws.com/${cognitoPoolId}`
      : '';
  const publicAuthConfig = {
    auth_provider: resolvedAuthProvider,
    authority: firstConfiguredIssuer,
    client_id: allowedClientIds[0] ?? '',
    web_url:
      (process.env.EXORIG_WEB_URL ?? 'https://app.exorig.dev').trim() ||
      'https://app.exorig.dev',
  };

  const corsAllowedOrigins = parseCsvEnv(process.env.EXORIG_CORS_ORIGINS);
  const assetBucket = process.env.EXORIG_ASSETS_BUCKET;
  const assetTable = process.env.EXORIG_ASSETS_TABLE;
  if (Boolean(assetBucket) !== Boolean(assetTable)) {
    throw new Error('Configure EXORIG_ASSETS_BUCKET and EXORIG_ASSETS_TABLE together');
  }
  const server = new ControlPlaneServer({
    assetService: new AssetService(
      new Catalog(assetTable || undefined, region),
      new Blobs(assetBucket || undefined, region),
      Boolean(assetBucket) || !useAwsRuntime,
    ),
    coordinator,
    jwtVerifier,
    tenantService,
    projectService,
    githubService,
    artifactService,
    boardService,
    checkpointService,
    connectorService,
    remoteMcpServerService,
    showcaseService,
    authConfig: publicAuthConfig,
    l2GatewayUrl,
    publicApiBaseUrl: process.env.EXORIG_PUBLIC_API_URL,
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
      machineProvider: machineProviderMode,
      awsGpuQuotaVcpus,
      modalMaxGpus,
      awsLinuxAmiReady,
      awsLinuxGpuAmiReady,
      workersTable: workersTable ?? 'in-memory',
      assetsTable: assetTable || (useAwsRuntime ? 'disabled' : 'in-memory'),
      hydratedWorkers,
      autoSnapshotIntervalMinutes,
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
