import crypto from 'node:crypto';
import { defaultAdapterRegistry } from '../acp/adapters.js';
import type { AgentProfileId } from '../types.js';
import { ProjectError, type ProjectStore } from './project-store.js';
import {
  isLargeFilePolicy,
  isMachinePreset,
  type AddProjectRepoInput,
  type CreateProjectInput,
  type LargeFilePolicy,
  type MachinePreset,
  type ProjectRecord,
  type ProjectRepoMount,
  type ProjectRepoSyncResult,
  type RepoSyncItemResult,
  type UpdateProjectInput,
  type UpdateProjectRepoInput,
} from './types.js';

export interface ProjectServiceConfig {
  store: ProjectStore;
  l2GatewayUrl?: string;
  fetchFn?: typeof fetch;
}

const VALID_GIT_URL_PATTERN = /^(https?:\/\/|ssh:\/\/|git@)[^\s]+$/i;
const VALID_ALIAS_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export function slugifyProjectName(name: string): string {
  const base = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return base.length > 0 ? base : `project-${crypto.randomBytes(3).toString('hex')}`;
}

/**
 * Normalizes and validates a repository mount path inside the project workspace.
 * Rejects empty paths, path traversal (`..`), drive letters, null bytes, and
 * control characters. Strips optional `/workspace/` prefix and leading/trailing slashes.
 */
export function normalizeMountPath(rawPath: string): string {
  if (typeof rawPath !== 'string') {
    throw new ProjectError('mount_path is required', 400);
  }
  let p = rawPath.trim().replaceAll('\\', '/');
  if (p.length === 0) {
    throw new ProjectError('mount_path must not be empty', 400);
  }
  if (p.includes('\0') || /[\r\n\t]/.test(p)) {
    throw new ProjectError('mount_path contains invalid control characters', 400);
  }
  if (/^[a-zA-Z]:/.test(p)) {
    throw new ProjectError('mount_path must not include a Windows drive prefix', 400);
  }

  // Strip optional /workspace/ prefix if provided by UI or CLI
  if (p === '/workspace' || p === 'workspace') {
    throw new ProjectError(
      'mount_path must specify a subdirectory inside workspace (e.g. "app" or "services/api")',
      400,
    );
  }
  if (p.startsWith('/workspace/')) {
    p = p.slice('/workspace/'.length);
  }
  p = p.replace(/^\/+|\/+$/g, '');

  if (p.length === 0) {
    throw new ProjectError('mount_path must not resolve to workspace root', 400);
  }

  const segments = p.split('/').filter((s) => s.length > 0);
  if (segments.length === 0) {
    throw new ProjectError('mount_path must contain at least one path segment', 400);
  }
  for (const seg of segments) {
    if (seg === '.' || seg === '..' || seg.includes('..')) {
      throw new ProjectError(
        `mount_path "${rawPath}" contains forbidden path traversal segment "${seg}"`,
        400,
      );
    }
    if (!/^[a-zA-Z0-9._-]+$/.test(seg)) {
      throw new ProjectError(
        `mount_path segment "${seg}" contains unsupported characters`,
        400,
      );
    }
  }
  return segments.join('/');
}

export function pathsOverlap(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

export function assertNonOverlappingMounts(
  candidatePath: string,
  existingRepos: ProjectRepoMount[],
  excludeRepoId?: string,
): void {
  for (const existing of existingRepos) {
    if (excludeRepoId && existing.repo_id === excludeRepoId) {
      continue;
    }
    if (pathsOverlap(candidatePath, existing.mount_path)) {
      throw new ProjectError(
        `mount_path "${candidatePath}" overlaps with existing repo "${existing.alias}" mounted at "${existing.mount_path}"`,
        409,
      );
    }
  }
}

export class ProjectService {
  private readonly store: ProjectStore;
  private readonly l2GatewayUrl?: string;
  private readonly fetchFn: typeof fetch;

  constructor(config: ProjectServiceConfig) {
    this.store = config.store;
    this.l2GatewayUrl = config.l2GatewayUrl?.replace(/\/+$/, '');
    this.fetchFn = config.fetchFn ?? fetch;
  }

  async listProjects(tenantId: string): Promise<ProjectRecord[]> {
    return this.store.listProjects(tenantId);
  }

  async getProject(tenantId: string, projectId: string): Promise<ProjectRecord> {
    const project = await this.store.getProject(tenantId, projectId);
    if (!project) {
      throw new ProjectError(`Project "${projectId}" not found`, 404);
    }
    return project;
  }

  async createProject(
    tenantId: string,
    input: CreateProjectInput,
  ): Promise<ProjectRecord> {
    const name = (input.name ?? '').trim();
    if (name.length < 1 || name.length > 80) {
      throw new ProjectError('Project name must be between 1 and 80 characters', 400);
    }

    const preset = this.validatePreset(input.default_machine_preset ?? 'code-cpu');
    const agent = this.validateAgent(input.default_agent ?? 'claude-code');
    const defaultImageId = this.validateDefaultImageId(input.default_image_id);
    const slug = input.slug?.trim()
      ? slugifyProjectName(input.slug)
      : slugifyProjectName(name);

    const repos: ProjectRepoMount[] = [];
    for (const repoInput of input.repos ?? []) {
      const mount = this.buildRepoMount(repoInput, repos);
      repos.push(mount);
    }

    const now = new Date().toISOString();
    const project: ProjectRecord = {
      project_id: `prj-${crypto.randomBytes(5).toString('hex')}`,
      tenant_id: tenantId,
      name,
      slug,
      description: input.description?.trim() || undefined,
      default_machine_preset: preset,
      default_agent: agent,
      ...(defaultImageId ? { default_image_id: defaultImageId } : {}),
      repos,
      created_at: now,
      updated_at: now,
    };

    await this.store.putProject(project);
    return project;
  }

  async updateProject(
    tenantId: string,
    projectId: string,
    patch: UpdateProjectInput,
  ): Promise<ProjectRecord> {
    const existing = await this.getProject(tenantId, projectId);
    if (patch.name !== undefined) {
      const trimmed = patch.name.trim();
      if (trimmed.length < 1 || trimmed.length > 80) {
        throw new ProjectError(
          'Project name must be between 1 and 80 characters',
          400,
        );
      }
      existing.name = trimmed;
      existing.slug = slugifyProjectName(trimmed);
    }
    if (patch.description !== undefined) {
      existing.description = patch.description.trim() || undefined;
    }
    if (patch.default_machine_preset !== undefined) {
      existing.default_machine_preset = this.validatePreset(
        patch.default_machine_preset,
      );
    }
    if (patch.default_agent !== undefined) {
      existing.default_agent = this.validateAgent(patch.default_agent);
    }
    if (patch.default_image_id !== undefined) {
      existing.default_image_id = this.validateDefaultImageId(
        patch.default_image_id,
      );
    }
    existing.updated_at = new Date().toISOString();
    await this.store.putProject(existing);
    return existing;
  }

  async deleteProject(tenantId: string, projectId: string): Promise<void> {
    const deleted = await this.store.deleteProject(tenantId, projectId);
    if (!deleted) {
      throw new ProjectError(`Project "${projectId}" not found`, 404);
    }
  }

  async addRepo(
    tenantId: string,
    projectId: string,
    input: AddProjectRepoInput,
  ): Promise<{ repo: ProjectRepoMount; project: ProjectRecord }> {
    const project = await this.getProject(tenantId, projectId);
    const repo = this.buildRepoMount(input, project.repos);
    project.repos.push(repo);
    project.updated_at = new Date().toISOString();
    await this.store.putProject(project);
    return { repo, project };
  }

  async updateRepo(
    tenantId: string,
    projectId: string,
    repoId: string,
    patch: UpdateProjectRepoInput,
  ): Promise<{ repo: ProjectRepoMount; project: ProjectRecord }> {
    const project = await this.getProject(tenantId, projectId);
    const idx = project.repos.findIndex((r) => r.repo_id === repoId);
    if (idx === -1) {
      throw new ProjectError(`Repo "${repoId}" not found in project "${projectId}"`, 404);
    }

    const current = { ...project.repos[idx] };
    if (patch.alias !== undefined) {
      const alias = this.validateAlias(patch.alias);
      if (
        project.repos.some(
          (r) => r.repo_id !== repoId && r.alias.toLowerCase() === alias.toLowerCase(),
        )
      ) {
        throw new ProjectError(`Repo alias "${alias}" already exists in this project`, 409);
      }
      current.alias = alias;
    }
    if (patch.git_url !== undefined) {
      current.git_url = this.validateGitUrl(patch.git_url);
    }
    if (patch.default_branch !== undefined) {
      const branch = patch.default_branch.trim();
      if (!branch) {
        throw new ProjectError('default_branch must not be empty', 400);
      }
      current.default_branch = branch;
    }
    if (patch.mount_path !== undefined) {
      const normalized = normalizeMountPath(patch.mount_path);
      assertNonOverlappingMounts(normalized, project.repos, repoId);
      current.mount_path = normalized;
    }
    if (patch.large_file_policy !== undefined) {
      current.large_file_policy = this.validateLargeFilePolicy(
        patch.large_file_policy,
      );
    }

    project.repos[idx] = current;
    project.updated_at = new Date().toISOString();
    await this.store.putProject(project);
    return { repo: current, project };
  }

  async removeRepo(
    tenantId: string,
    projectId: string,
    repoId: string,
  ): Promise<ProjectRecord> {
    const project = await this.getProject(tenantId, projectId);
    const nextRepos = project.repos.filter((r) => r.repo_id !== repoId);
    if (nextRepos.length === project.repos.length) {
      throw new ProjectError(`Repo "${repoId}" not found in project "${projectId}"`, 404);
    }
    project.repos = nextRepos;
    project.updated_at = new Date().toISOString();
    await this.store.putProject(project);
    return project;
  }

  async syncRepos(
    tenantId: string,
    projectId: string,
    authHeader?: string,
    gitAuthToken?: string,
  ): Promise<ProjectRepoSyncResult> {
    const project = await this.getProject(tenantId, projectId);
    const now = new Date().toISOString();

    if (project.repos.length === 0) {
      return {
        project_id: project.project_id,
        tenant_id: tenantId,
        status: 'empty',
        synced_at: now,
        repos: [],
      };
    }

    if (this.l2GatewayUrl) {
      try {
        const res = await this.fetchFn(
          `${this.l2GatewayUrl}/v1/projects/${encodeURIComponent(project.project_id)}/bridge/import`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Tenant-Id': tenantId,
              ...(authHeader ? { Authorization: authHeader } : {}),
              ...(gitAuthToken ? { 'X-Git-Auth-Token': gitAuthToken } : {}),
            },
            body: JSON.stringify({
              project_id: project.project_id,
              branch: 'main',
              repos: project.repos,
              ...(gitAuthToken ? { auth_token: gitAuthToken } : {}),
            }),
          },
        );
        if (res.ok) {
          const body = (await res.json()) as {
            revision?: string;
            repos?: Array<{ repo_id?: string; commit_sha?: string; sha?: string }>;
          };
          const shaById = new Map<string, string>();
          for (const r of body.repos ?? []) {
            if (r.repo_id && (r.commit_sha || r.sha)) {
              shaById.set(r.repo_id, (r.commit_sha ?? r.sha)!);
            }
          }

          const results: RepoSyncItemResult[] = project.repos.map((repo) => {
            const sha = shaById.get(repo.repo_id) ?? body.revision;
            repo.last_synced_at = now;
            if (sha) repo.last_synced_sha = sha;
            return {
              repo_id: repo.repo_id,
              alias: repo.alias,
              mount_path: repo.mount_path,
              status: 'synced',
              synced_at: now,
              synced_sha: repo.last_synced_sha,
            };
          });
          project.updated_at = now;
          await this.store.putProject(project);
          return {
            project_id: project.project_id,
            tenant_id: tenantId,
            status: 'synced',
            synced_at: now,
            repos: results,
          };
        }
      } catch {
        // Fall through to queued status if L2 bridge is unreachable in local/offline mode
      }
    }

    // Structured fallback when L2 gateway is not configured or unreachable
    const queuedResults: RepoSyncItemResult[] = project.repos.map((repo) => {
      repo.last_synced_at = now;
      return {
        repo_id: repo.repo_id,
        alias: repo.alias,
        mount_path: repo.mount_path,
        status: 'queued',
        synced_at: now,
        message: this.l2GatewayUrl
          ? 'Sync queued (workspace bridge pending)'
          : 'Sync queued (local control plane mode)',
      };
    });
    project.updated_at = now;
    await this.store.putProject(project);

    return {
      project_id: project.project_id,
      tenant_id: tenantId,
      status: 'queued',
      synced_at: now,
      repos: queuedResults,
    };
  }

  private buildRepoMount(
    input: AddProjectRepoInput,
    existingRepos: ProjectRepoMount[],
  ): ProjectRepoMount {
    const alias = this.validateAlias(input.alias);
    if (
      existingRepos.some((r) => r.alias.toLowerCase() === alias.toLowerCase())
    ) {
      throw new ProjectError(
        `Repo alias "${alias}" already exists in this project`,
        409,
      );
    }
    const gitUrl = this.validateGitUrl(input.git_url);
    const mountPath = normalizeMountPath(input.mount_path);
    assertNonOverlappingMounts(mountPath, existingRepos);

    const defaultBranch = (input.default_branch ?? 'main').trim() || 'main';
    const policy = this.validateLargeFilePolicy(
      input.large_file_policy ?? 'manifest-pointer',
    );

    return {
      repo_id: `repo-${crypto.randomBytes(4).toString('hex')}`,
      alias,
      git_url: gitUrl,
      default_branch: defaultBranch,
      mount_path: mountPath,
      large_file_policy: policy,
    };
  }

  private validateAlias(raw: string): string {
    const alias = (raw ?? '').trim();
    if (!VALID_ALIAS_PATTERN.test(alias)) {
      throw new ProjectError(
        `Invalid repo alias "${raw}" (must start with alphanumeric and contain only [a-zA-Z0-9._-])`,
        400,
      );
    }
    return alias;
  }

  private validateGitUrl(raw: string): string {
    const url = (raw ?? '').trim();
    if (!VALID_GIT_URL_PATTERN.test(url)) {
      throw new ProjectError(
        `Invalid git_url "${raw}" (expected https://, ssh://, or git@ URL)`,
        400,
      );
    }
    return url;
  }

  private validatePreset(raw: string): MachinePreset {
    if (!isMachinePreset(raw)) {
      throw new ProjectError(
        `Unsupported default_machine_preset "${raw}" (expected code-cpu, gpu-render, or desktop-gpu)`,
        400,
      );
    }
    return raw;
  }

  private validateAgent(raw: string): AgentProfileId {
    if (!defaultAdapterRegistry.has(raw)) {
      throw new ProjectError(
        `Unsupported default_agent "${raw}" (expected claude-code, codex, or antigravity)`,
        400,
      );
    }
    return raw;
  }

  private validateDefaultImageId(raw: string | undefined): string | undefined {
    if (raw === undefined) return undefined;
    const trimmed = raw.trim();
    if (trimmed.length === 0) return undefined;
    if (trimmed.length > 512 || /[\s\0\r\n]/.test(trimmed)) {
      throw new ProjectError(
        'default_image_id must be a valid container image reference or AMI ID without whitespace',
        400,
      );
    }
    return trimmed;
  }

  private validateLargeFilePolicy(raw: string): LargeFilePolicy {
    if (!isLargeFilePolicy(raw)) {
      throw new ProjectError(
        `Unsupported large_file_policy "${raw}" (expected inline, git-lfs, or manifest-pointer)`,
        400,
      );
    }
    return raw;
  }
}
