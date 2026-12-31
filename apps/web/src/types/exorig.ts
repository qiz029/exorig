export type AgentType = 'claude-code' | 'codex' | 'antigravity';

export type MachineOS = 'windows' | 'linux';
export type ComputeTier = 'cpu-small' | 'cpu-large' | 'gpu-l4' | 'gpu-a10g';
export type DisplayMode = 'headless' | 'virtual-gui';
export type PricingMode = 'spot' | 'on-demand';
export type MachinePreset =
  | '4c8g'
  | '8c16g'
  | '16c32g'
  | 'gpu-4c16g'
  | 'gpu-8c32g'
  | 'win-gpu-8c32g'
  | 'code-cpu'
  | 'gpu-render'
  | 'desktop-gpu';
export type MachineProviderKind = 'auto' | 'aws-ec2' | 'modal';
export type ActualMachineProvider = 'aws-ec2' | 'modal' | 'mock';

export type WorkerState =
  | 'idle'
  | 'booting'
  | 'provisioning'
  | 'restoring'
  | 'running'
  | 'awaiting_approval'
  | 'snapshotting'
  | 'unreachable'
  | 'stopped';

export type LargeFilePolicy = 'inline' | 'git-lfs' | 'manifest-pointer';

export type DataDiskType = 'st1' | 'sc1' | 'gp3';

export interface MachineSpec {
  os: MachineOS;
  compute: ComputeTier;
  display: DisplayMode;
  provider?: MachineProviderKind;
  scratch_nvme: boolean;
  pricing: PricingMode;
  image_id: string;
  vcpu?: number;
  memory_gb?: number;
  root_disk_gb?: number;
  data_disk_gb?: number;
  data_disk_type?: DataDiskType;
  ttl_idle_minutes: number;
  ttl_max_minutes: number;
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

export interface Project {
  project_id: string;
  tenant_id: string;
  name: string;
  slug: string;
  description?: string;
  default_machine_preset: MachinePreset;
  default_agent: AgentType;
  default_image_id?: string;
  repos: ProjectRepoMount[];
  created_at: string;
  updated_at: string;
}

export interface CreateProjectInput {
  name: string;
  description?: string;
  default_machine_preset: MachinePreset;
  default_agent: AgentType;
  default_image_id?: string;
  repos?: Array<Omit<ProjectRepoMount, 'repo_id' | 'last_synced_at' | 'last_synced_sha'>>;
}

export interface UpdateProjectInput {
  name?: string;
  description?: string;
  default_image_id?: string;
}

export interface AddRepoInput {
  alias: string;
  git_url: string;
  default_branch: string;
  mount_path: string;
  large_file_policy: LargeFilePolicy;
}

export interface BootstrapWorkspaceInput {
  workspace_name: string;
  budget_usd_monthly: number;
  max_concurrent_machines: number;
}

export type ReasoningEffort = 'low' | 'medium' | 'high' | 'max' | 'xhigh';

export interface QueuedPromptItem {
  id: string;
  prompt: string;
  model?: string;
  effort?: ReasoningEffort | string;
  queued_at?: string;
}

export interface ActivePromptInfo {
  prompt: string;
  preview?: string;
  started_at?: string;
  elapsed_sec?: number;
}

export interface WorkerQueueResponse {
  worker_id: string;
  active_turn?: boolean;
  active_prompt?: ActivePromptInfo | null;
  queued?: number;
  cleared?: number;
  pending?: QueuedPromptItem[];
  queue: QueuedPromptItem[];
}

export interface InterruptWorkerResponse {
  worker_id: string;
  interrupted: boolean;
  active_turn: boolean;
  queue_depth: number;
}

export interface SteerWorkerResponse {
  worker_id: string;
  steered: boolean;
  interrupted?: boolean;
  queued_next?: boolean;
  stop_reason?: string;
  output?: string;
  summary?: string;
  queue_depth?: number;
}

export interface WorkspaceStreamEvent {
  type: string;
  worker_id?: string;
  timestamp?: string;
  summary?: string;
  message?: string;
  state?: WorkerState | string;
  status?: string;
  branch?: string;
  pr_url?: string;
  [key: string]: unknown;
}

export type WorkerRole = 'worker' | 'foreman';

export interface WorkerRecord {
  worker_id: string;
  project_id?: string;
  name: string;
  tenant_id: string;
  agent: AgentType;
  role?: WorkerRole;
  model?: string;
  effort?: ReasoningEffort | string;
  auto_push_branch?: string;
  auto_push_committed_only?: boolean;
  auto_push_create_pr?: boolean;
  auto_push_interval_minutes?: number;
  auto_collect_artifacts_dir?: string;
  deadline_at?: string;
  ttl_warning_sent_at?: string;
  round?: number;
  active_turn?: boolean;
  active_prompt?: ActivePromptInfo | null;
  prompt_queue?: QueuedPromptItem[];
  credential_id?: string;
  credential_label?: string;
  actual_provider?: ActualMachineProvider;
  routing_reason?: string;
  state: WorkerState;
  boot_phase?: string;
  error_message?: string;
  machine_id?: string;
  instance_type: string;
  hourly_rate_usd: number;
  spec: MachineSpec;
  session_id: string;
  load_session_supported: boolean;
  snapshot_seq: number;
  last_snapshot_saved?: boolean;
  last_snapshot_error?: string;
  last_snapshot_uri?: string;
  total_billed_seconds?: number;
  estimated_cost_usd?: number;
  tool_cost_usd?: number;
  last_pushed_branch?: string;
  last_pr_url?: string;
  last_push_status?: 'pushed' | 'no_changes' | 'failed' | string;
  last_push_at?: string;
  last_push_error?: string;
  current_task?: string;
  uptime_minutes: number;
  gpu_paused: boolean;
  desktop_available: boolean;
  region: string;
}

export interface DisplayStreamTicket {
  worker_id: string;
  machine_id: string;
  stream_url: string;
  url?: string;
  username?: string;
  password?: string;
  auto_login?: boolean;
  protocol?: string;
  expires_at: string;
  max_bitrate_kbps: number;
  session_mode: DisplayMode;
}

export type ActivityEventKind = 'thought' | 'plan' | 'tool_call' | 'diff' | 'message' | 'system';

export interface DiffLine {
  type: 'context' | 'add' | 'remove';
  content: string;
}

export interface ActivityEvent {
  id: string;
  project_id?: string;
  timestamp: string;
  worker_id: string;
  worker_name: string;
  agent: AgentType;
  session_id: string;
  kind: ActivityEventKind;
  title: string;
  body?: string;
  plan_steps?: Array<{ label: string; status: 'done' | 'active' | 'pending' }>;
  tool_name?: string;
  tool_args?: Record<string, string | number | boolean>;
  tool_status?: 'running' | 'completed' | 'blocked';
  diff_file?: string;
  diff_lines?: DiffLine[];
}

export interface ApprovalRequest {
  request_id: string;
  project_id?: string;
  worker_id: string;
  worker_name: string;
  agent: AgentType;
  session_id: string;
  action_type: 'git_export' | 'shell_exec' | 'lease_override' | 'external_api';
  title: string;
  description: string;
  command_preview: string;
  risk_level: 'medium' | 'high';
  requested_at: string;
  gpu_paused_since: string;
  saved_hourly_usd: number;
  status: 'pending' | 'approved' | 'rejected';
  decision_note?: string;
}

export interface FileLock {
  lock_id: string;
  project_id?: string;
  path: string;
  branch: string;
  worker_id: string;
  worker_name: string;
  task_id: string;
  ttl_seconds: number;
  expires_at: string;
}

export interface VisualPreviewArtifact {
  id: string;
  label: string;
  kind: 'screenshot' | 'recording' | 'diff_render';
  resolution: string;
  captured_at: string;
  artifact_uri: string;
  accent: 'cyan' | 'emerald' | 'amber' | 'violet';
  metrics: string;
}

export interface CheckpointExportEntry {
  repo_id: string;
  alias: string;
  git_url: string;
  mount_path: string;
  skipped: boolean;
  reason?: string;
  branch?: string;
  pr_number?: number;
  pr_url?: string;
  title?: string;
  policy: LargeFilePolicy;
  changed_files?: number;
}

export interface GitHubInstallationRecord {
  installation_id: number;
  tenant_id: string;
  account_login: string;
  account_type: 'User' | 'Organization';
  repository_selection: 'all' | 'selected';
  installed_at: string;
  updated_at: string;
}

export interface GitHubAccessibleRepo {
  id: number;
  full_name: string;
  name: string;
  owner: string;
  private: boolean;
  default_branch: string;
  clone_url: string;
  html_url: string;
}

export interface GitHubConnectionStatus {
  app_configured: boolean;
  app_slug?: string;
  install_url?: string;
  installations: GitHubInstallationRecord[];
  pat_configured: boolean;
  pat_last4?: string;
}

export interface GitHubCallbackResult {
  installation: GitHubInstallationRecord;
  repos?: GitHubAccessibleRepo[];
  repo_count?: number;
}

export interface SemanticCheckpoint {
  checkpoint_id: string;
  project_id?: string;
  revision: string;
  branch: string;
  task_id: string;
  worker_id: string;
  agent: AgentType;
  intent: string;
  summary: string;
  test_status: 'passed' | 'running' | 'failed';
  created_at: string;
  binary_bytes: number;
  changed_files: number;
  previews: VisualPreviewArtifact[];
  exported_prs?: CheckpointExportEntry[];
}

export interface WorkspaceBudgetUsage {
  tenant_id: string;
  tenant_name: string;
  billing_period: string;
  budget_usd_monthly: number;
  spent_usd: number;
  projected_usd: number;
  running_machines: number;
  max_concurrent_machines: number;
  warning_threshold_pct: number;
  hard_stop_threshold_pct: number;
  hard_stop_triggered: boolean;
  last_metered_at: string;
  breakdown: {
    workspace_storage_usd: number;
    cpu_machines_usd: number;
    gpu_spot_usd: number;
    gpu_ondemand_usd: number;
  };
}

export type ByokProvider = 'anthropic' | 'openai' | 'google';
export type CredentialProvider = ByokProvider;
export type CredentialAuthMode = 'api_key' | 'oauth_token' | 'auth_bundle';

export interface CredentialProfileMetadata {
  credential_id: string;
  provider: CredentialProvider;
  label: string;
  auth_mode: CredentialAuthMode;
  is_default: boolean;
  last4?: string;
  updated_at: string;
  active_workers?: number;
  status?: 'active' | 'rate_limited' | 'expired';
}

export interface CreateCredentialInput {
  provider: CredentialProvider;
  label: string;
  auth_mode: CredentialAuthMode;
  secret_value?: string;
  auth_bundle_json?: string;
  is_default?: boolean;
}

export interface ByokProviderStatus {
  provider: ByokProvider;
  configured: boolean;
  last4?: string;
  updated_at?: string;
}

export interface TenantProfile {
  tenant_id: string;
  name?: string;
  budget_usd_monthly: number;
  max_concurrent_machines: number;
  spent_usd?: number;
  running_machines?: number;
  role?: string;
  created_at?: string;
}

export interface TenantInvite {
  code: string;
  budget_usd_monthly: number;
  max_concurrent_machines: number;
  expires_at: string;
  created_by?: string;
  redeemed?: boolean;
}

export interface MeResponse {
  sub: string;
  email: string;
  name?: string;
  tenant_id?: string | null;
  role?: string;
  is_admin?: boolean;
  needs_onboarding: boolean;
}

export interface RedeemInviteResult {
  tenant_id: string;
  role: string;
  token_refresh_required?: boolean;
  requires_token_refresh?: boolean;
  message?: string;
}

export type AuthProvider = 'workos' | 'cognito';

export interface AuthSession {
  mode: 'oidc' | 'demo';
  auth_provider?: AuthProvider;
  access_token: string;
  id_token?: string;
  refresh_token?: string;
  expires_at: number;
  needs_onboarding: boolean;
  user: {
    sub: string;
    email: string;
    name: string;
    tenant_id: string;
    org_id?: string;
    is_admin?: boolean;
    roles: string[];
  };
}

export interface OidcConfig {
  authProvider: AuthProvider;
  authority: string;
  authDomain: string;
  clientId: string;
  redirectUri: string;
  scopes: string;
  apiBaseUrl: string;
  appBaseUrl: string;
}

export interface SpawnWorkerInput {
  project_id?: string;
  name: string;
  agent: AgentType;
  role?: WorkerRole;
  model?: string;
  effort?: ReasoningEffort | string;
  auto_push_branch?: string;
  auto_push_committed_only?: boolean;
  auto_push_create_pr?: boolean;
  auto_push_interval_minutes?: number;
  auto_collect_artifacts_dir?: string;
  deadline_at?: string;
  ttl_warning_sent_at?: string;
  round?: number;
  credential_id?: string;
  preset: MachinePreset;
  provider: MachineProviderKind;
  os: MachineOS;
  compute: ComputeTier;
  display: DisplayMode;
  pricing: PricingMode;
  image_id?: string;
  vcpu?: number;
  memory_gb?: number;
  root_disk_gb?: number;
  data_disk_gb?: number;
  data_disk_type?: DataDiskType;
  scratch_nvme: boolean;
  ttl_idle_minutes: number;
  ttl_max_minutes: number;
}

export interface PushWorkerInput {
  alias?: string;
  mount_path?: string;
  branch?: string;
  commit_message?: string;
  create_pr?: boolean;
  pr_title?: string;
  pr_body?: string;
  base_branch?: string;
  committed_only?: boolean;
  include_dirty?: boolean;
  dry_run?: boolean;
}

export interface PushWorkerResult {
  status: 'pushed' | 'no_changes' | 'dry_run' | string;
  branch?: string;
  target_branch?: string;
  commit_sha?: string;
  files_changed?: number;
  commits_to_push?: number;
  uncommitted_files_count?: number;
  include_dirty?: boolean;
  create_pr?: boolean;
  dry_run?: boolean;
  pr_url?: string;
  pr_number?: number;
  remote_url?: string;
}

export type SyncWorkerMode = 'fetch' | 'merge' | 'rebase';

export interface SyncWorkerOptions {
  alias?: string;
  mode?: SyncWorkerMode;
  ref?: string;
}

export interface SyncWorkerRepoResult {
  alias?: string;
  mount_path?: string;
  branch?: string;
  head_sha?: string;
  head_before?: string;
  head_after?: string;
  status?: string;
  conflict?: boolean;
  message?: string;
}

export interface SyncWorkerResult {
  ok?: boolean;
  worker_id?: string;
  status?: string;
  alias?: string;
  repo_alias?: string;
  branch?: string;
  fetched_ref?: string;
  head_sha?: string;
  head_before?: string;
  head_after?: string;
  mode?: SyncWorkerMode | string;
  merged?: boolean;
  rebased?: boolean;
  conflict?: boolean;
  message?: string;
  repos?: SyncWorkerRepoResult[];
}

export interface WorkerLogEntry {
  seq: number;
  timestamp: string;
  source: 'hub' | 'agent' | 'system' | string;
  level: 'info' | 'warn' | 'error' | string;
  message: string;
}

export interface WorkerLogsResponse {
  worker_id: string;
  state: WorkerState | string;
  boot_phase?: string;
  running: boolean;
  snapshot_seq: number;
  last_snapshot_error?: string;
  next_since: number;
  entries: WorkerLogEntry[];
}

export interface WorkerArtifact {
  key: string;
  filename: string;
  content_type: string;
  size_bytes: number;
  last_modified?: string;
  preview_url?: string;
}

export interface ListWorkerArtifactsResponse {
  worker_id: string;
  artifacts: WorkerArtifact[];
}

export interface PullWorkerArtifactResponse {
  worker_id: string;
  key: string;
  filename: string;
  size_bytes: number;
  content_type: string;
  preview_url?: string;
}

export interface PullWorkerArtifactsDirInput {
  dir: string;
  extensions?: string[];
  max_files?: number;
}

export interface PullWorkerArtifactsDirItem {
  key: string;
  filename: string;
  size_bytes: number;
  content_type: string;
  preview_url?: string;
}

export interface PullWorkerArtifactsDirResponse {
  worker_id: string;
  dir: string;
  uploaded: PullWorkerArtifactsDirItem[];
  errors?: Array<{ path?: string; error: string }>;
}

export type BoardActorRole = 'owner' | 'foreman' | 'worker' | 'system';

export interface BoardEvent {
  seq: number;
  timestamp: string;
  type: string;
  actor_id: string;
  actor_role: BoardActorRole | string;
  project_id?: string;
  round?: number;
  task_id?: string;
  corrects_seq?: number;
  message?: string;
  summary?: string;
  branch?: string;
  commit?: string;
  base_revision?: string;
  submitted_revision?: string;
  lock_paths?: string[];
  paths?: string[];
  artifact_urls?: string[];
  idempotency_key?: string;
  deduplicated?: boolean;
}

export interface BoardPathLock {
  path: string;
  owner_worker_id?: string;
  owner_actor_id?: string;
  task_id?: string;
  lease_token?: string;
  lease_expires_at?: string;
  acquired_at?: string;
}

export interface BoardTaskSubmission {
  revision: number;
  submitted_by: string;
  submitted_at: string;
  summary: string;
  branch?: string;
  commit?: string;
  submitted_revision?: string;
  artifact_urls?: string[];
}

export interface BoardTask {
  task_id: string;
  project_id?: string;
  round?: number;
  title: string;
  description?: string;
  status: 'open' | 'claimed' | 'submitted' | 'approved' | 'rejected' | 'cancelled' | string;
  owner_worker_id?: string;
  owner_actor_id?: string;
  lease_expires_at?: string;
  summary?: string;
  branch?: string;
  commit?: string;
  base_revision?: string;
  submitted_revision?: string;
  latest_revision?: number;
  submitted_by?: string;
  submission_history?: BoardTaskSubmission[];
  approved_revision?: number;
  approved_commit?: string;
  tool_spent_usd?: number;
  lock_paths?: string[];
  artifact_urls?: string[];
  review_decision?: string;
  review_note?: string;
  created_at?: string;
  updated_at?: string;
}

export interface BoardRoundState {
  round: number;
  paused: boolean;
  budget_usd?: number;
  spent_usd?: number;
  machine_spent_usd?: number;
  tool_spent_usd?: number;
  total_spent_usd?: number;
  budget_warning_emitted?: boolean;
  note?: string;
  started_at?: string;
  updated_at?: string;
}

export interface BoardStateCounts {
  open: number;
  in_progress: number;
  pending_review: number;
  approved: number;
  rejected: number;
  cancelled: number;
}

export interface BoardActiveWorker {
  worker_id: string;
  name?: string;
  agent?: string;
  state?: string;
  round?: number;
}

export interface BoardStateResponse {
  project_id: string;
  head_seq: number;
  current_round: number;
  round_state?: BoardRoundState;
  counts: BoardStateCounts;
  open_tasks: BoardTask[];
  in_progress_tasks: BoardTask[];
  pending_review_tasks: BoardTask[];
  completed_tasks?: BoardTask[];
  active_workers?: BoardActiveWorker[];
  active_locks?: BoardPathLock[];
}

export interface BoardEventsResponse {
  events: BoardEvent[];
  head_seq: number;
  has_more?: boolean;
}

export type BoardRoundAction = 'start' | 'pause' | 'resume' | 'set_budget';

export interface AccountOverviewProject {
  project_id: string;
  name: string;
  current_round: number;
  paused: boolean;
  round_budget_usd?: number;
  round_spent_usd?: number;
  running_workers: number;
  open_tasks: number;
  in_progress_tasks: number;
  pending_review_tasks: number;
  head_seq: number;
}

export interface AccountOverviewResponse {
  tenant_id: string;
  max_concurrent_machines: number;
  running_machines: number;
  budget_usd_monthly: number;
  spent_usd_monthly: number;
  hard_stop_triggered: boolean;
  projects: AccountOverviewProject[];
}

export type ConnectorTemplateId = 'fal' | 'openai' | 'replicate' | 'elevenlabs' | 'custom';
export type ConnectorAuthScheme = 'header' | 'bearer' | 'basic' | 'query';

export interface ConnectorTemplate {
  id?: string;
  template: ConnectorTemplateId | string;
  name?: string;
  label?: string;
  description?: string;
  default_host: string;
  allowed_hosts: string[];
  auth_scheme: ConnectorAuthScheme | string;
  header_name?: string;
  header_prefix?: string;
  query_param?: string;
  usage_guide?: string;
}

export interface ConnectorRecord {
  name: string;
  template: ConnectorTemplateId | string;
  description?: string;
  default_host: string;
  allowed_hosts: string[];
  auth_scheme: ConnectorAuthScheme | string;
  header_name?: string;
  header_prefix?: string;
  query_param?: string;
  enabled: boolean;
  project_ids: string[];
  rate_limit_rpm: number;
  daily_call_limit: number;
  calls_today: number;
  calls_today_date?: string;
  cost_per_call_usd?: number;
  endpoint_costs_usd?: Record<string, number>;
  secret_hint: string;
  usage_guide?: string;
  created_at?: string;
  updated_at?: string;
  last_used_at?: string;
}

export interface CreateConnectorInput {
  name: string;
  template: ConnectorTemplateId | string;
  description?: string;
  secret: string;
  default_host?: string;
  allowed_hosts?: string[];
  auth_scheme?: ConnectorAuthScheme | string;
  header_name?: string;
  header_prefix?: string;
  query_param?: string;
  enabled?: boolean;
  project_ids?: string[];
  rate_limit_rpm?: number;
  daily_call_limit?: number;
  cost_per_call_usd?: number;
  endpoint_costs_usd?: Record<string, number>;
  usage_guide?: string;
}

export interface UpdateConnectorInput {
  description?: string;
  secret?: string;
  default_host?: string;
  allowed_hosts?: string[];
  auth_scheme?: ConnectorAuthScheme | string;
  header_name?: string;
  header_prefix?: string;
  query_param?: string;
  enabled?: boolean;
  project_ids?: string[];
  rate_limit_rpm?: number;
  daily_call_limit?: number;
  cost_per_call_usd?: number;
  endpoint_costs_usd?: Record<string, number>;
  usage_guide?: string;
}

export interface ConnectorAuditEntry {
  timestamp: string;
  worker_id?: string;
  project_id?: string;
  actor_id?: string;
  method: string;
  host: string;
  path: string;
  status: number;
  latency_ms: number;
  estimated_cost_usd?: number;
  task_id?: string;
  round?: number;
  blocked_reason?: string;
}

export interface ToolDiscoveryEntry {
  name: string;
  template: string;
  description?: string;
  default_host: string;
  allowed_hosts: string[];
  rate_limit_rpm: number;
  daily_call_limit: number;
  calls_today: number;
  cost_per_call_usd?: number;
  endpoint_costs_usd?: Record<string, number>;
  proxy_base_url?: string;
  has_guide?: boolean;
}

export interface ToolGuideResponse {
  name: string;
  template: string;
  description?: string;
  default_host: string;
  allowed_hosts: string[];
  proxy_base_url?: string;
  rate_limit_rpm: number;
  daily_call_limit: number;
  calls_today: number;
  usage_guide: string;
}

export interface WorkerActiveTaskLease {
  task_id: string;
  title?: string;
  round?: number;
  lease_expires_at: string;
  remaining_seconds: number;
}

export interface WorkerTTLResponse {
  worker_id: string;
  deadline_at?: string;
  ttl_max_minutes: number;
  ttl_idle_minutes: number;
  remaining_seconds: number;
  remaining_minutes: number;
  warning_sent: boolean;
  active_task_leases?: WorkerActiveTaskLease[];
}

export interface UnpushedCommit {
  hash: string;
  short_hash: string;
  subject: string;
}

export interface UnpushedCommitsDetails {
  worker_id?: string;
  branch?: string;
  count: number;
  uncommitted_files_count?: number;
  commits: UnpushedCommit[];
}

export interface DestroyWorkerResult {
  status: string;
  worker_id: string;
  deleted?: boolean;
  force?: boolean;
  cleanup_verified?: boolean;
  instance_state?: string;
  checked_volume_ids?: string[];
  deleted_volume_ids?: string[];
}

export interface ExtendWorkerTTLResponse extends WorkerTTLResponse {
  worker?: WorkerRecord;
}

// --- Wave 32 & 33: Per-Tenant Public Project Showcase & Full CMS ---

export type ShowcaseMediaKind = 'image' | 'video' | 'model';
export type ShowcaseReleasePlatform = 'macos' | 'windows' | 'linux' | 'web' | 'other';
export type ShowcaseItemStatus = 'draft' | 'published';
export type AgentPublishMode = 'disabled' | 'draft_only' | 'publish';
export type ShowcaseProfileAssetSlot = 'avatar' | 'banner';

export type ShowcaseSection =
  | 'spotlight'
  | 'projects'
  | 'artworks'
  | 'updates'
  | 'about'
  | 'links';

export interface PublicDesign {
  version: 1;
  palette: 'midnight' | 'paper' | 'plum' | 'forest' | 'ember' | 'ocean';
  accent: string;
  background_color?: string;
  font: 'sans' | 'serif' | 'mono';
  texture: 'aurora' | 'grid' | 'stars' | 'plain';
  wallpaper?: 'off' | 'banner' | 'project' | 'image';
  corners: 'sharp' | 'soft' | 'round';
  motion: 'smooth' | 'quiet';
  hero: 'wide' | 'split' | 'center';
  backdrop: 'project' | 'banner' | 'art' | 'image';
  focal_x?: number;
  focal_y: number;
  gallery: 'grid' | 'mosaic' | 'list';
  sections: ShowcaseSection[];
  titles?: Partial<Record<ShowcaseSection, string>>;
  headline?: string;
  intro?: string;
  action_label?: string;
  about?: string;
  links?: { label: string; url: string }[];
}

export interface ShowcaseImageRef {
  project_id: string;
  media_id: string;
}

export interface ShowcaseDesign extends PublicDesign {
  hero_image?: ShowcaseImageRef;
  wallpaper_image?: ShowcaseImageRef;
  featured_project_id?: string;
  project_order?: string[];
  artwork_order?: ShowcaseImageRef[];
}

export interface ShowcaseDesignState {
  revision: number;
  live?: ShowcaseDesign;
  draft?: ShowcaseDesign;
}

export type ShowcaseDesignChange =
  | { action: 'draft' | 'publish'; revision: number; design: ShowcaseDesign }
  | { action: 'discard' | 'classic'; revision: number };

export interface ShowcaseArtwork {
  project_slug: string;
  url: string;
  title?: string;
  caption?: string;
}

export interface ShowcaseUpdate {
  project_slug: string;
  post_slug: string;
  title: string;
  date: string;
}

export interface TenantShowcaseProfile {
  design_state?: ShowcaseDesignState;
  tenant_id?: string;
  handle: string;
  display_name: string;
  bio?: string;
  avatar_s3_key?: string;
  avatar_url?: string;
  banner_s3_key?: string;
  banner_url?: string;
  website_url?: string;
  accent_color?: string;
  public_url?: string;
  created_at?: string;
  updated_at?: string;
}

export interface ShowcaseMediaItem {
  media_id: string;
  kind: ShowcaseMediaKind;
  title?: string;
  caption?: string;
  s3_key?: string;
  url?: string;
  content_type: string;
  size_bytes: number;
  order: number;
  status?: ShowcaseItemStatus;
  uploaded_by?: string;
  created_at?: string;
}

export interface ShowcaseReleaseItem {
  release_id: string;
  version: string;
  platform: ShowcaseReleasePlatform;
  label?: string;
  filename: string;
  s3_key?: string;
  download_url?: string;
  content_type: string;
  size_bytes: number;
  sha256?: string;
  release_notes?: string;
  download_count: number;
  status?: ShowcaseItemStatus;
  uploaded_by?: string;
  created_at?: string;
}

export interface ShowcasePost {
  post_id: string;
  slug: string;
  title: string;
  body_markdown: string;
  status: ShowcaseItemStatus;
  cover_media_id?: string;
  cover_url?: string;
  tags: string[];
  author_label?: string;
  uploaded_by?: string;
  published_at?: string;
  created_at?: string;
  updated_at?: string;
}

export interface ProjectShowcaseRecord {
  tenant_id?: string;
  project_id: string;
  project_name?: string;
  slug: string;
  published: boolean;
  agent_publish_mode?: AgentPublishMode;
  title: string;
  tagline?: string;
  description_markdown?: string;
  tags: string[];
  cover_media_id?: string;
  cover_url?: string;
  media: ShowcaseMediaItem[];
  releases: ShowcaseReleaseItem[];
  posts?: ShowcasePost[];
  published_at?: string;
  created_at?: string;
  updated_at?: string;
}

export interface ShowcaseOverviewResponse {
  profile: TenantShowcaseProfile;
  public_url: string;
  projects: ProjectShowcaseRecord[];
}

export interface PublicProjectCard {
  slug: string;
  title: string;
  tagline?: string;
  tags: string[];
  cover_url?: string;
  platforms: ShowcaseReleasePlatform[];
  latest_version?: string;
  media_count: number;
  release_count: number;
  post_count?: number;
  published_at?: string;
  updated_at?: string;
}

export interface PublicSiteResponse {
  featured_slug?: string;
  updates?: ShowcaseUpdate[];
  artworks?: ShowcaseArtwork[];
  profile: {
    design?: PublicDesign;
    hero_image_url?: string;
    wallpaper_image_url?: string;
    handle: string;
    display_name: string;
    bio?: string;
    avatar_url?: string;
    banner_url?: string;
    website_url?: string;
    accent_color?: string;
    public_url: string;
  };
  projects: PublicProjectCard[];
}

export interface PublicProjectDetailResponse {
  profile: PublicSiteResponse['profile'];
  project: {
    slug: string;
    title: string;
    tagline?: string;
    description_markdown?: string;
    tags: string[];
    cover_media_id?: string;
    cover_url?: string;
    media: ShowcaseMediaItem[];
    releases: ShowcaseReleaseItem[];
    posts?: ShowcasePost[];
    published_at?: string;
    updated_at?: string;
  };
}

export interface PublicPostDetailResponse {
  profile: PublicSiteResponse['profile'];
  project?: {
    slug: string;
    title: string;
  };
  post: ShowcasePost;
}

export interface ShowcasePresignResponse {
  upload_url: string;
  s3_key: string;
  media_id?: string;
  release_id?: string;
  slot?: ShowcaseProfileAssetSlot;
  content_type?: string;
  expires_in_seconds?: number;
  expires_in_sec?: number;
}

// --- Wave 39: Project Milestone Checkpoints & Cadence Policy ---

export interface CheckpointCadencePolicy {
  min_interval_hours: number;
  target_interval_hours: number;
  updated_at?: string;
}

export type CheckpointArtifactKind = 'image' | 'video' | 'model3d' | 'report' | 'other';

export interface CheckpointArtifactBinding {
  key: string;
  filename: string;
  content_type: string;
  kind?: CheckpointArtifactKind;
  size_bytes?: number;
  worker_id?: string;
  caption?: string;
  preview_url?: string;
  url?: string;
  attached_at?: string;
}

export interface CheckpointArtifactInput {
  key: string;
  filename?: string;
  content_type?: string;
  size_bytes?: number;
  worker_id?: string;
  caption?: string;
}

export interface ProjectCheckpointRecord {
  checkpoint_id: string;
  project_id: string;
  tenant_id?: string;
  title: string;
  explanation_md: string;
  author_role?: 'foreman' | 'owner' | 'worker' | 'system' | string;
  author_id?: string;
  author_label?: string;
  created_at: string;
  updated_at?: string;
  window_hours?: number | null;
  window_start_at?: string | null;
  round_id?: number | string | null;
  branch?: string;
  commit_shas?: string[];
  task_ids?: string[];
  spend_usd?: number | null;
  artifacts: CheckpointArtifactBinding[];
  promoted_showcase_post_id?: string | null;
  promoted_at?: string | null;
  forced?: boolean;
}

export interface ProjectCheckpointsResponse {
  project_id: string;
  checkpoints: ProjectCheckpointRecord[];
  policy: CheckpointCadencePolicy;
  hours_since_last: number | null;
  next_allowed_at: string | null;
  milestone_due: boolean;
}

export interface CreateProjectCheckpointInput {
  title: string;
  explanation_md: string;
  artifacts?: CheckpointArtifactInput[];
  round_id?: number | string;
  branch?: string;
  commit_shas?: string[];
  task_ids?: string[];
  spend_usd?: number;
  force?: boolean;
}

export interface PresignCheckpointArtifactResponse {
  key: string;
  filename: string;
  content_type: string;
  upload_url: string;
  expires_in_seconds: number;
}

export interface PromoteCheckpointShowcaseResponse {
  checkpoint: ProjectCheckpointRecord;
  post: ShowcasePost;
  staged_media_count: number;
}

export interface CheckpointTooSoonDetails {
  error?: string;
  message?: string;
  min_interval_hours?: number;
  remaining_hours?: number;
  next_allowed_at?: string;
}

// --- Wave 40: External Remote MCP Servers ---

export type McpAuthScheme = 'none' | 'bearer' | 'header' | 'query';
export type McpTransport = 'streamable-http' | 'sse';

export interface RemoteMcpServerRecord {
  name: string;
  endpoint_url: string;
  transport: McpTransport | string;
  description?: string;
  auth_scheme: McpAuthScheme | string;
  header_name?: string;
  header_prefix?: string;
  query_param?: string;
  enabled: boolean;
  project_ids: string[];
  rate_limit_rpm: number;
  daily_call_limit: number;
  calls_today: number;
  calls_today_date?: string;
  cost_per_call_usd?: number;
  secret_hint?: string;
  proxy_url?: string;
  created_at?: string;
  updated_at?: string;
  last_used_at?: string;
}

export interface CreateRemoteMcpServerInput {
  name: string;
  endpoint_url: string;
  transport?: McpTransport | string;
  description?: string;
  auth_scheme?: McpAuthScheme | string;
  secret?: string;
  header_name?: string;
  header_prefix?: string;
  query_param?: string;
  project_ids?: string[];
  rate_limit_rpm?: number;
  daily_call_limit?: number;
  cost_per_call_usd?: number;
  enabled?: boolean;
}

export interface UpdateRemoteMcpServerInput {
  endpoint_url?: string;
  transport?: McpTransport | string;
  description?: string;
  auth_scheme?: McpAuthScheme | string;
  secret?: string;
  header_name?: string;
  header_prefix?: string;
  query_param?: string;
  project_ids?: string[];
  rate_limit_rpm?: number;
  daily_call_limit?: number;
  cost_per_call_usd?: number;
  enabled?: boolean;
}

export interface McpServerTestResult {
  ok: boolean;
  status: number;
  latency_ms: number;
  protocol_version?: string;
  server_info?: {
    name?: string;
    title?: string;
    version?: string;
  };
  tools_count: number;
  tool_names: string[];
  instructions_preview?: string;
  error?: string;
}
