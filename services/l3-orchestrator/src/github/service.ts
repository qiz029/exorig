import type { ProjectRecord } from '../projects/types.js';
import type { TenantStore } from '../tenants/tenant-store.js';
import type { GitHubAppClient } from './github-app.js';
import type { GitHubPatMetadata, GitHubPatVault } from './pat-vault.js';
import {
  GitHubError,
  parseGitHubOwnerRepo,
  type GitHubAccessibleRepo,
  type GitHubCallbackRequest,
  type GitHubConnectionStatus,
  type GitHubInstallationRecord,
  type GitHubPullRequestResult,
} from './types.js';

export interface GitHubServiceConfig {
  appClient: GitHubAppClient;
  tenantStore: TenantStore;
  patVault: GitHubPatVault;
  l2GatewayUrl?: string;
  fetchFn?: typeof fetch;
}

export interface GitHubCallbackResult {
  installation: GitHubInstallationRecord;
  repos: GitHubAccessibleRepo[];
}

export interface CheckpointExportResult {
  project_id: string;
  checkpoint_id: string;
  exports: GitHubPullRequestResult[];
}

interface L2MultiRepoExportItem {
  repo_id?: string;
  alias?: string;
  git_url?: string;
  mount_path?: string;
  skipped?: boolean;
  reason?: string;
  branch?: string;
  pr_title?: string;
  pr_body?: string;
  pr_metadata?: {
    title?: string;
    body?: string;
    head_branch?: string;
    base_branch?: string;
  };
}

export class GitHubService {
  private readonly appClient: GitHubAppClient;
  private readonly tenantStore: TenantStore;
  private readonly patVault: GitHubPatVault;
  private readonly l2GatewayUrl?: string;
  private readonly fetchFn: typeof fetch;

  constructor(config: GitHubServiceConfig) {
    this.appClient = config.appClient;
    this.tenantStore = config.tenantStore;
    this.patVault = config.patVault;
    this.l2GatewayUrl = config.l2GatewayUrl?.replace(/\/+$/, '');
    this.fetchFn = config.fetchFn ?? fetch;
  }

  async getStatus(tenantId: string): Promise<GitHubConnectionStatus> {
    const [installMeta, installations, patMeta] = await Promise.all([
      this.appClient.getInstallUrl(),
      this.tenantStore.listGitHubInstallations(tenantId),
      this.patVault.getMetadata(tenantId),
    ]);

    return {
      app_configured: Boolean(installMeta),
      ...(installMeta
        ? {
            app_slug: installMeta.app_slug,
            install_url: installMeta.install_url,
          }
        : {}),
      installations,
      pat_configured: patMeta.configured,
      ...(patMeta.last4 ? { pat_last4: patMeta.last4 } : {}),
    };
  }

  /**
   * Completes the GitHub App installation OAuth callback:
   * 1. Exchanges OAuth `code` for the GitHub user's access token.
   * 2. Verifies the GitHub user owns/can access `installation_id` (403 on hijack!).
   * 3. Persists the verified installation bound strictly to `tenantId`.
   * 4. Returns the installation record and accessible repos.
   */
  async handleCallback(
    tenantId: string,
    input: GitHubCallbackRequest,
  ): Promise<GitHubCallbackResult> {
    const installationId = Number(input.installation_id);
    if (!Number.isInteger(installationId) || installationId <= 0) {
      throw new GitHubError(
        'installation_id must be a positive integer',
        400,
      );
    }

    const userToken = await this.appClient.exchangeOAuthCode(input.code);
    const verified = await this.appClient.verifyUserOwnsInstallation(
      userToken,
      installationId,
    );

    const existing = await this.tenantStore.getGitHubInstallation(
      tenantId,
      verified.installation_id,
    );
    const now = new Date().toISOString();
    const record: GitHubInstallationRecord = {
      installation_id: verified.installation_id,
      tenant_id: tenantId,
      account_login: verified.account_login,
      account_type: verified.account_type,
      repository_selection: verified.repository_selection,
      installed_at: existing?.installed_at ?? now,
      updated_at: now,
    };

    await this.tenantStore.putGitHubInstallation(record);
    const repos = await this.appClient.listInstallationRepos(
      record.installation_id,
    );
    return { installation: record, repos };
  }

  async listRepos(tenantId: string): Promise<GitHubAccessibleRepo[]> {
    const installations =
      await this.tenantStore.listGitHubInstallations(tenantId);

    const byFullName = new Map<string, GitHubAccessibleRepo>();
    for (const inst of installations) {
      const repos = await this.appClient.listInstallationRepos(
        inst.installation_id,
      );
      for (const r of repos) {
        byFullName.set(r.full_name.toLowerCase(), r);
      }
    }

    if (byFullName.size === 0) {
      const pat = await this.patVault.resolveForGitOperation(tenantId);
      if (pat) {
        const patRepos = await this.appClient.listPatRepos(pat);
        for (const r of patRepos) {
          byFullName.set(r.full_name.toLowerCase(), r);
        }
      }
    }

    return Array.from(byFullName.values()).sort((a, b) =>
      a.full_name.localeCompare(b.full_name),
    );
  }

  async removeInstallation(
    tenantId: string,
    installationId: number,
  ): Promise<void> {
    if (!Number.isInteger(installationId) || installationId <= 0) {
      throw new GitHubError('Invalid installation_id', 400);
    }
    const deleted = await this.tenantStore.deleteGitHubInstallation(
      tenantId,
      installationId,
    );
    if (!deleted) {
      throw new GitHubError(
        `GitHub installation ${installationId} not found for this workspace`,
        404,
      );
    }
  }

  async setPat(tenantId: string, token: string): Promise<GitHubPatMetadata> {
    return this.patVault.setPat(tenantId, token);
  }

  async deletePat(tenantId: string): Promise<void> {
    await this.patVault.deletePat(tenantId);
  }

  /**
   * Resolves a transient git authentication token for a tenant (and optional
   * target repository owner). Prefers a 1-hour GitHub App installation token
   * and falls back to the tenant's Fine-Grained PAT if configured.
   */
  async resolveTransientGitToken(
    tenantId: string,
    ownerHint?: string,
    repoNameHint?: string,
  ): Promise<string | undefined> {
    const installations =
      await this.tenantStore.listGitHubInstallations(tenantId);

    if (installations.length > 0) {
      const matched =
        (ownerHint
          ? installations.find(
              (i) => i.account_login.toLowerCase() === ownerHint.toLowerCase(),
            )
          : undefined) ?? installations[0];
      const minted = await this.appClient.mintInstallationToken(
        matched.installation_id,
        repoNameHint ? [repoNameHint] : undefined,
      );
      return minted.token;
    }

    return this.patVault.resolveForGitOperation(tenantId);
  }

  /**
   * Resolves a read-only (`contents: read`) transient git token for in-container
   * `git fetch` operations via the ephemeral credential helper.
   * Prefers a repository-scoped read-only GitHub App installation token and
   * falls back to the tenant's PAT only if no GitHub App installation exists.
   */
  async resolveReadOnlyGitToken(
    tenantId: string,
    ownerHint?: string,
    repoNameHint?: string,
  ): Promise<string | undefined> {
    const installations =
      await this.tenantStore.listGitHubInstallations(tenantId);

    if (installations.length > 0) {
      const matched =
        (ownerHint
          ? installations.find(
              (i) => i.account_login.toLowerCase() === ownerHint.toLowerCase(),
            )
          : undefined) ?? installations[0];
      const minted = await this.appClient.mintInstallationToken(
        matched.installation_id,
        repoNameHint ? [repoNameHint] : undefined,
        { contents: 'read' },
      );
      return minted.token;
    }

    return this.patVault.resolveForGitOperation(tenantId);
  }

  /**
   * Opens (or returns existing open) Pull Request on GitHub for a pushed worker
   * branch using a freshly minted 1-hour installation token or PAT fallback.
   * Returns `undefined` for non-GitHub remotes or when no GitHub auth is configured.
   */
  async createPullRequestForRepo(
    tenantId: string,
    params: {
      gitUrl: string;
      head: string;
      base: string;
      title: string;
      body: string;
      draft?: boolean;
    },
  ): Promise<{ pr_number: number; pr_url: string; title: string } | undefined> {
    const parsed = parseGitHubOwnerRepo(params.gitUrl);
    if (!parsed) {
      return undefined;
    }
    const token = await this.resolveTransientGitToken(
      tenantId,
      parsed.owner,
      parsed.repo,
    );
    if (!token) {
      return undefined;
    }
    const created = await this.appClient.createPullRequest(
      token,
      parsed.owner,
      parsed.repo,
      {
        title: params.title,
        head: params.head,
        base: params.base,
        body: params.body,
        draft: params.draft ?? true,
      },
    );
    return {
      pr_number: created.number,
      pr_url: created.html_url,
      title: created.title,
    };
  }

  /**
   * Exports a multi-repo project checkpoint via L2 bridge (passing a short-lived
   * 1-hour installation token or PAT transiently) and opens real GitHub Pull
   * Requests for each modified repository.
   */
  async exportProjectCheckpoint(
    tenantId: string,
    project: ProjectRecord,
    checkpointId: string,
    authHeader?: string,
  ): Promise<CheckpointExportResult> {
    if (!checkpointId || checkpointId.trim().length === 0) {
      throw new GitHubError('checkpointId is required', 400);
    }
    if (project.repos.length === 0) {
      return {
        project_id: project.project_id,
        checkpoint_id: checkpointId,
        exports: [],
      };
    }

    const firstParsed = parseGitHubOwnerRepo(project.repos[0].git_url);
    const sharedGitToken = await this.resolveTransientGitToken(
      tenantId,
      firstParsed?.owner,
    );

    if (!this.l2GatewayUrl) {
      throw new GitHubError(
        'L2 VCS Gateway URL is not configured for checkpoint export',
        503,
      );
    }

    const l2Res = await this.fetchFn(
      `${this.l2GatewayUrl}/v1/projects/${encodeURIComponent(project.project_id)}/bridge/export`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Tenant-Id': tenantId,
          ...(authHeader ? { Authorization: authHeader } : {}),
          ...(sharedGitToken ? { 'X-Git-Auth-Token': sharedGitToken } : {}),
        },
        body: JSON.stringify({
          checkpoint_id: checkpointId,
          project_id: project.project_id,
          repos: project.repos,
          ...(sharedGitToken ? { auth_token: sharedGitToken } : {}),
        }),
      },
    );

    if (!l2Res.ok) {
      const errText = await l2Res.text().catch(() => '');
      throw new GitHubError(
        `L2 bridge checkpoint export failed (HTTP ${l2Res.status}): ${errText || l2Res.statusText}`,
        502,
      );
    }

    const l2Data = (await l2Res.json()) as {
      exports?: L2MultiRepoExportItem[];
    };

    const repoById = new Map(project.repos.map((r) => [r.repo_id, r]));
    const results: GitHubPullRequestResult[] = [];

    for (const item of l2Data.exports ?? []) {
      const mount = item.repo_id ? repoById.get(item.repo_id) : undefined;
      const repoId = item.repo_id ?? mount?.repo_id ?? '';
      const alias = item.alias ?? mount?.alias ?? repoId;
      const branch =
        item.branch ??
        item.pr_metadata?.head_branch ??
        `exorig/cp-${checkpointId}`;

      if (item.skipped) {
        results.push({
          repo_id: repoId,
          alias,
          branch,
          skipped: true,
          reason: item.reason ?? 'no changes in mounted subtree',
        });
        continue;
      }

      const gitUrl = item.git_url ?? mount?.git_url ?? '';
      const baseBranch =
        item.pr_metadata?.base_branch ?? mount?.default_branch ?? 'main';
      const prTitle =
        item.pr_title ??
        item.pr_metadata?.title ??
        `ExoRig checkpoint ${checkpointId} (${alias})`;
      const prBody =
        item.pr_body ??
        item.pr_metadata?.body ??
        `Automated checkpoint export from ExoRig project ${project.name} (${checkpointId}).`;

      const parsed = parseGitHubOwnerRepo(gitUrl);
      if (!parsed) {
        results.push({
          repo_id: repoId,
          alias,
          branch,
          title: prTitle,
          skipped: false,
          reason: 'pushed branch; non-GitHub remote skipped PR API call',
        });
        continue;
      }

      const prToken =
        (await this.resolveTransientGitToken(
          tenantId,
          parsed.owner,
          parsed.repo,
        )) ?? sharedGitToken;

      if (!prToken) {
        results.push({
          repo_id: repoId,
          alias,
          branch,
          title: prTitle,
          skipped: false,
          reason: 'pushed branch; connect GitHub App or PAT to auto-open PR',
        });
        continue;
      }

      const createdPr = await this.appClient.createPullRequest(
        prToken,
        parsed.owner,
        parsed.repo,
        {
          title: prTitle,
          head: branch,
          base: baseBranch,
          body: prBody,
        },
      );

      results.push({
        repo_id: repoId,
        alias,
        branch,
        pr_number: createdPr.number,
        pr_url: createdPr.html_url,
        title: createdPr.title,
        skipped: false,
      });
    }

    return {
      project_id: project.project_id,
      checkpoint_id: checkpointId,
      exports: results,
    };
  }
}
