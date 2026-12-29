import crypto from 'node:crypto';
import {
  GetSecretValueCommand,
  SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import {
  GitHubError,
  type GitHubAccessibleRepo,
  type GitHubAccountType,
  type GitHubAppSecretConfig,
  type GitHubRepositorySelection,
} from './types.js';

export interface GitHubAppClientConfig {
  /** AWS Secrets Manager secret ID holding GitHub App credentials (default: exorig/platform/github-app). */
  secretId?: string;
  /** AWS region for Secrets Manager lookup (default: us-east-2). */
  region?: string;
  /** Injectable Secrets Manager client for tests. */
  secretsManagerClient?: Pick<SecretsManagerClient, 'send'>;
  /** Static config override (primarily for tests). */
  staticConfig?: GitHubAppSecretConfig;
  /** GitHub REST API base URL (default: https://api.github.com). */
  apiBaseUrl?: string;
  /** GitHub OAuth base URL (default: https://github.com). */
  oauthBaseUrl?: string;
  /** Injectable fetch implementation for tests. */
  fetchFn?: typeof fetch;
}

export interface VerifiedGitHubInstallation {
  installation_id: number;
  account_login: string;
  account_type: GitHubAccountType;
  repository_selection: GitHubRepositorySelection;
}

export interface MintedInstallationToken {
  token: string;
  expires_at: string;
}

export interface CreatePullRequestInput {
  title: string;
  head: string;
  base: string;
  body: string;
  draft?: boolean;
}

export interface CreatedPullRequest {
  number: number;
  html_url: string;
  title: string;
}

function base64UrlEncode(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');
}

function normalizePem(pem: string): string {
  return pem.replace(/\\n/g, '\n').trim();
}

export class GitHubAppClient {
  private readonly secretId: string;
  private readonly region: string;
  private readonly secretsManager?: Pick<SecretsManagerClient, 'send'>;
  private readonly staticConfig?: GitHubAppSecretConfig;
  private readonly apiBaseUrl: string;
  private readonly oauthBaseUrl: string;
  private readonly fetchFn: typeof fetch;
  private cachedConfig?: GitHubAppSecretConfig | null;

  constructor(config: GitHubAppClientConfig = {}) {
    this.secretId = config.secretId ?? 'exorig/platform/github-app';
    this.region = config.region ?? 'us-east-2';
    this.secretsManager = config.secretsManagerClient;
    this.staticConfig = config.staticConfig;
    this.apiBaseUrl = (config.apiBaseUrl ?? 'https://api.github.com').replace(
      /\/+$/,
      '',
    );
    this.oauthBaseUrl = (config.oauthBaseUrl ?? 'https://github.com').replace(
      /\/+$/,
      '',
    );
    this.fetchFn = config.fetchFn ?? fetch;
  }

  /**
   * Loads and caches GitHub App credentials from static config, env vars, or
   * AWS Secrets Manager (`exorig/platform/github-app`). Returns `undefined` when
   * the GitHub App is not yet provisioned so callers can report `app_configured: false`.
   */
  async loadConfig(): Promise<GitHubAppSecretConfig | undefined> {
    if (this.cachedConfig !== undefined) {
      return this.cachedConfig ?? undefined;
    }

    if (this.staticConfig) {
      this.cachedConfig = {
        ...this.staticConfig,
        private_key_pem: normalizePem(this.staticConfig.private_key_pem),
      };
      return this.cachedConfig;
    }

    // Env fallback
    const envAppId = process.env.GITHUB_APP_ID?.trim();
    const envAppSlug = process.env.GITHUB_APP_SLUG?.trim();
    const envClientId = process.env.GITHUB_APP_CLIENT_ID?.trim();
    const envClientSecret = process.env.GITHUB_APP_CLIENT_SECRET?.trim();
    const envPrivateKey = process.env.GITHUB_APP_PRIVATE_KEY_PEM?.trim();
    if (
      envAppId &&
      envAppSlug &&
      envClientId &&
      envClientSecret &&
      envPrivateKey
    ) {
      this.cachedConfig = {
        app_id: envAppId,
        app_slug: envAppSlug,
        client_id: envClientId,
        client_secret: envClientSecret,
        private_key_pem: normalizePem(envPrivateKey),
      };
      return this.cachedConfig;
    }

    // AWS Secrets Manager lookup (only if explicitly provided or running in AWS)
    if (!this.secretsManager && !process.env.EXORIG_GITHUB_APP_SECRET_ID) {
      this.cachedConfig = null;
      return undefined;
    }

    try {
      const sm =
        this.secretsManager ??
        new SecretsManagerClient({ region: this.region });
      const out = await sm.send(
        new GetSecretValueCommand({ SecretId: this.secretId }),
      );
      if (!out.SecretString) {
        this.cachedConfig = null;
        return undefined;
      }
      const parsed = JSON.parse(out.SecretString) as Partial<
        Record<string, string | number>
      >;
      const appId = String(parsed.app_id ?? '').trim();
      const appSlug = String(parsed.app_slug ?? '').trim();
      const clientId = String(parsed.client_id ?? '').trim();
      const clientSecret = String(parsed.client_secret ?? '').trim();
      const privateKeyPem = normalizePem(
        String(parsed.private_key_pem ?? ''),
      );
      if (!appId || !appSlug || !clientId || !clientSecret || !privateKeyPem) {
        this.cachedConfig = null;
        return undefined;
      }
      this.cachedConfig = {
        app_id: appId,
        app_slug: appSlug,
        client_id: clientId,
        client_secret: clientSecret,
        private_key_pem: privateKeyPem,
      };
      return this.cachedConfig;
    } catch (err: unknown) {
      const name = (err as { name?: string })?.name;
      if (
        name === 'ResourceNotFoundException' ||
        name === 'AccessDeniedException'
      ) {
        this.cachedConfig = null;
        return undefined;
      }
      throw err;
    }
  }

  async requireConfig(): Promise<GitHubAppSecretConfig> {
    const cfg = await this.loadConfig();
    if (!cfg) {
      throw new GitHubError(
        'GitHub App is not configured on this control plane',
        503,
      );
    }
    return cfg;
  }

  async getInstallUrl(): Promise<{ app_slug: string; install_url: string } | undefined> {
    const cfg = await this.loadConfig();
    if (!cfg) return undefined;
    return {
      app_slug: cfg.app_slug,
      install_url: `https://github.com/apps/${encodeURIComponent(cfg.app_slug)}/installations/new`,
    };
  }

  /**
   * Signs a short-lived GitHub App RS256 JWT (`iat - 60`, `exp + 540`, `iss: app_id`).
   */
  async signAppJwt(nowSeconds = Math.floor(Date.now() / 1000)): Promise<string> {
    const cfg = await this.requireConfig();
    const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const payload = base64UrlEncode(
      JSON.stringify({
        iat: nowSeconds - 60,
        exp: nowSeconds + 540,
        iss: cfg.app_id,
      }),
    );
    const signingInput = `${header}.${payload}`;
    const signature = crypto.sign(
      'RSA-SHA256',
      Buffer.from(signingInput, 'utf8'),
      cfg.private_key_pem,
    );
    return `${signingInput}.${base64UrlEncode(signature)}`;
  }

  /**
   * Exchanges a GitHub OAuth callback code for a user access token.
   */
  async exchangeOAuthCode(code: string): Promise<string> {
    const cfg = await this.requireConfig();
    const trimmedCode = (code ?? '').trim();
    if (!trimmedCode) {
      throw new GitHubError('OAuth code is required', 400);
    }

    const res = await this.fetchFn(
      `${this.oauthBaseUrl}/login/oauth/access_token`,
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'User-Agent': 'exorig-l3-orchestrator',
        },
        body: JSON.stringify({
          client_id: cfg.client_id,
          client_secret: cfg.client_secret,
          code: trimmedCode,
        }),
      },
    );

    if (!res.ok) {
      throw new GitHubError(
        `GitHub OAuth token exchange failed (HTTP ${res.status})`,
        401,
      );
    }

    const body = (await res.json()) as {
      access_token?: string;
      error?: string;
      error_description?: string;
    };
    if (!body.access_token) {
      throw new GitHubError(
        body.error_description ||
          body.error ||
          'GitHub OAuth code exchange did not return an access token',
        401,
      );
    }
    return body.access_token;
  }

  /**
   * CRITICAL MULTI-TENANT SECURITY CHECK:
   * Verifies via `GET /user/installations` that the GitHub user represented by
   * `userToken` actually owns or has access to `installationId`. Rejects with
   * HTTP 403 if the installation is not present in the user's installation list.
   */
  async verifyUserOwnsInstallation(
    userToken: string,
    installationId: number,
  ): Promise<VerifiedGitHubInstallation> {
    const res = await this.fetchFn(
      `${this.apiBaseUrl}/user/installations?per_page=100`,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${userToken}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'exorig-l3-orchestrator',
        },
      },
    );

    if (!res.ok) {
      throw new GitHubError(
        `Failed to verify GitHub installations for user (HTTP ${res.status})`,
        401,
      );
    }

    const data = (await res.json()) as {
      installations?: Array<{
        id: number;
        account?: { login?: string; type?: string };
        repository_selection?: string;
      }>;
    };

    const match = (data.installations ?? []).find(
      (inst) => Number(inst.id) === Number(installationId),
    );
    if (!match) {
      throw new GitHubError(
        `Authenticated GitHub user does not own or have access to installation ${installationId}`,
        403,
      );
    }

    const accountType: GitHubAccountType =
      match.account?.type === 'Organization' ? 'Organization' : 'User';
    const repoSelection: GitHubRepositorySelection =
      match.repository_selection === 'all' ? 'all' : 'selected';

    return {
      installation_id: Number(match.id),
      account_login: match.account?.login ?? `installation-${match.id}`,
      account_type: accountType,
      repository_selection: repoSelection,
    };
  }

  /**
   * Mints a 1-hour short-lived installation access token using the RS256 App JWT.
   * Optionally scopes to specific repositories and/or permissions (e.g. { contents: 'read' }).
   */
  async mintInstallationToken(
    installationId: number,
    repositories?: string[],
    permissions?: Record<string, string>,
  ): Promise<MintedInstallationToken> {
    const appJwt = await this.signAppJwt();
    const payloadObj: Record<string, unknown> = {};
    if (repositories && repositories.length > 0) {
      payloadObj.repositories = repositories;
    }
    if (permissions && Object.keys(permissions).length > 0) {
      payloadObj.permissions = permissions;
    }
    const payload =
      Object.keys(payloadObj).length > 0 ? payloadObj : undefined;

    const res = await this.fetchFn(
      `${this.apiBaseUrl}/app/installations/${encodeURIComponent(String(installationId))}/access_tokens`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${appJwt}`,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'exorig-l3-orchestrator',
        },
        body: payload ? JSON.stringify(payload) : undefined,
      },
    );

    if (!res.ok) {
      throw new GitHubError(
        `Failed to mint GitHub installation token for ${installationId} (HTTP ${res.status})`,
        res.status === 404 ? 404 : 502,
      );
    }

    const body = (await res.json()) as {
      token?: string;
      expires_at?: string;
    };
    if (!body.token) {
      throw new GitHubError(
        'GitHub did not return an installation access token',
        502,
      );
    }
    return {
      token: body.token,
      expires_at:
        body.expires_at ?? new Date(Date.now() + 3600_000).toISOString(),
    };
  }

  /**
   * Lists repositories authorized for a verified installation using a freshly
   * minted 1-hour installation token.
   */
  async listInstallationRepos(
    installationId: number,
  ): Promise<GitHubAccessibleRepo[]> {
    const minted = await this.mintInstallationToken(installationId);
    const res = await this.fetchFn(
      `${this.apiBaseUrl}/installation/repositories?per_page=100`,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${minted.token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'exorig-l3-orchestrator',
        },
      },
    );

    if (!res.ok) {
      throw new GitHubError(
        `Failed to list repositories for installation ${installationId} (HTTP ${res.status})`,
        502,
      );
    }

    const data = (await res.json()) as {
      repositories?: Array<Record<string, unknown>>;
    };
    return (data.repositories ?? []).map((r) => mapGitHubRepo(r));
  }

  /**
   * Lists accessible repositories using a tenant's Fine-Grained PAT fallback.
   */
  async listPatRepos(pat: string): Promise<GitHubAccessibleRepo[]> {
    const res = await this.fetchFn(
      `${this.apiBaseUrl}/user/repos?per_page=100&sort=updated`,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${pat}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'exorig-l3-orchestrator',
        },
      },
    );

    if (!res.ok) {
      throw new GitHubError(
        `Failed to list GitHub repositories via PAT (HTTP ${res.status})`,
        res.status === 401 ? 401 : 502,
      );
    }

    const data = (await res.json()) as Array<Record<string, unknown>>;
    return (Array.isArray(data) ? data : []).map((r) => mapGitHubRepo(r));
  }

  /**
   * Creates a real GitHub Pull Request via `POST /repos/{owner}/{repo}/pulls`.
   * Idempotent: if an open PR already exists for `head`, returns the existing PR.
   */
  async createPullRequest(
    token: string,
    owner: string,
    repo: string,
    input: CreatePullRequestInput,
  ): Promise<CreatedPullRequest> {
    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'exorig-l3-orchestrator',
    };

    const res = await this.fetchFn(
      `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          title: input.title,
          head: input.head,
          base: input.base,
          body: input.body,
          ...(input.draft !== undefined ? { draft: input.draft } : {}),
        }),
      },
    );

    if (res.status === 201 || res.status === 200) {
      const pr = (await res.json()) as {
        number: number;
        html_url: string;
        title: string;
      };
      return {
        number: pr.number,
        html_url: pr.html_url,
        title: pr.title,
      };
    }

    // Idempotent lookup when GitHub returns 422 because a PR for `head` already exists
    if (res.status === 422) {
      const listRes = await this.fetchFn(
        `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls?head=${encodeURIComponent(`${owner}:${input.head}`)}&state=open`,
        { method: 'GET', headers },
      );
      if (listRes.ok) {
        const existing = (await listRes.json()) as Array<{
          number: number;
          html_url: string;
          title: string;
        }>;
        if (Array.isArray(existing) && existing.length > 0) {
          return {
            number: existing[0].number,
            html_url: existing[0].html_url,
            title: existing[0].title,
          };
        }
      }
    }

    throw new GitHubError(
      `Failed to create GitHub Pull Request for ${owner}/${repo} (HTTP ${res.status})`,
      502,
    );
  }
}

function mapGitHubRepo(raw: Record<string, unknown>): GitHubAccessibleRepo {
  const ownerObj = raw.owner as { login?: string } | undefined;
  const fullName = String(raw.full_name ?? '');
  const owner =
    ownerObj?.login ??
    (fullName.includes('/') ? fullName.split('/')[0] : '');
  const name =
    String(raw.name ?? '') ||
    (fullName.includes('/') ? fullName.split('/')[1] : fullName);
  return {
    id: Number(raw.id ?? 0),
    full_name: fullName || `${owner}/${name}`,
    name,
    owner,
    private: Boolean(raw.private),
    default_branch: String(raw.default_branch ?? 'main'),
    clone_url:
      String(raw.clone_url ?? '') ||
      `https://github.com/${owner}/${name}.git`,
    html_url:
      String(raw.html_url ?? '') || `https://github.com/${owner}/${name}`,
  };
}
