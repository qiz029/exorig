import type { AgentProfileId } from '../types.js';

export type MachinePreset = 'code-cpu' | 'gpu-render' | 'desktop-gpu';
export type LargeFilePolicy = 'inline' | 'git-lfs' | 'manifest-pointer';

export const MACHINE_PRESETS: readonly MachinePreset[] = [
  'code-cpu',
  'gpu-render',
  'desktop-gpu',
] as const;

export const LARGE_FILE_POLICIES: readonly LargeFilePolicy[] = [
  'inline',
  'git-lfs',
  'manifest-pointer',
] as const;

export function isMachinePreset(value: string): value is MachinePreset {
  return (MACHINE_PRESETS as readonly string[]).includes(value);
}

export function isLargeFilePolicy(value: string): value is LargeFilePolicy {
  return (LARGE_FILE_POLICIES as readonly string[]).includes(value);
}

export interface ProjectRepoMount {
  repo_id: string;
  alias: string;
  git_url: string;
  default_branch: string;
  mount_path: string;
  large_file_policy: LargeFilePolicy;
  last_synced_at?: string;
  last_synced_sha?: string;
}

export interface ProjectRecord {
  project_id: string;
  tenant_id: string;
  name: string;
  slug: string;
  description?: string;
  default_machine_preset: MachinePreset;
  default_agent: AgentProfileId;
  default_image_id?: string;
  repos: ProjectRepoMount[];
  created_at: string;
  updated_at: string;
}

export interface CreateProjectInput {
  name: string;
  slug?: string;
  description?: string;
  default_machine_preset?: MachinePreset;
  default_agent?: AgentProfileId;
  default_image_id?: string;
  repos?: AddProjectRepoInput[];
}

export interface UpdateProjectInput {
  name?: string;
  description?: string;
  default_machine_preset?: MachinePreset;
  default_agent?: AgentProfileId;
  default_image_id?: string;
}

export interface AddProjectRepoInput {
  alias: string;
  git_url: string;
  default_branch?: string;
  mount_path: string;
  large_file_policy?: LargeFilePolicy;
}

export interface UpdateProjectRepoInput {
  alias?: string;
  git_url?: string;
  default_branch?: string;
  mount_path?: string;
  large_file_policy?: LargeFilePolicy;
}

export interface RepoSyncItemResult {
  repo_id: string;
  alias: string;
  mount_path: string;
  status: 'synced' | 'queued' | 'error';
  synced_at?: string;
  synced_sha?: string;
  message?: string;
}

export interface ProjectRepoSyncResult {
  project_id: string;
  tenant_id: string;
  status: 'synced' | 'queued' | 'empty';
  synced_at: string;
  repos: RepoSyncItemResult[];
}
