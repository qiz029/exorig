export type MachineOS = 'windows' | 'linux';
export type ComputeClass = 'cpu-small' | 'cpu-large' | 'gpu-l4' | 'gpu-a10g';
export type DisplayMode = 'headless' | 'virtual-gui';
export type PricingMode = 'spot' | 'on-demand';
export type MachineProviderKind = 'auto' | 'aws-ec2' | 'modal';
export type ActualMachineProvider = 'aws-ec2' | 'modal' | 'mock';
export type DataDiskType = 'st1' | 'sc1' | 'gp3';

export interface MachineSpec {
  os: MachineOS;
  compute: ComputeClass;
  display: DisplayMode;
  scratchNvme: boolean;
  pricing: PricingMode;
  provider?: MachineProviderKind;
  imageId: string;
  vcpu?: number;
  memoryGb?: number;
  rootDiskGb?: number;
  dataDiskGb?: number;
  dataDiskType?: DataDiskType;
  estimatedDurationMinutes?: number;
  ttlIdleMinutes: number;
  ttlMaxMinutes: number;
  workerId?: string;
  subnetId?: string;
  securityGroupIds?: string[];
  iamInstanceProfileArn?: string;
  userDataBase64?: string;
}

export type MachineStatus =
  | 'pending'
  | 'running'
  | 'stopping'
  | 'stopped'
  | 'terminated';

export interface MachineHandle {
  machineId: string;
  tenantId: string;
  spec: MachineSpec;
  status: MachineStatus;
  actualProvider?: ActualMachineProvider;
  actual_provider?: ActualMachineProvider;
  routingReason?: string;
  routing_reason?: string;
  privateIp?: string;
  sidecarWsUrl?: string;
  sidecarHttpUrl?: string;
  /** Ephemeral per-machine Bearer token for sidecar HTTP/WS control plane. Never expose on WorkerRecord. */
  sidecarAuthToken?: string;
  /** Internal-only remote desktop username (e.g. Administrator). Never expose on WorkerRecord. */
  desktopUser?: string;
  /** Internal-only per-instance remote desktop password. Never expose on WorkerRecord. */
  desktopPassword?: string;
  createdAt: string;
}

export interface ExecOptions {
  session: 'shell' | 'gui';
  timeoutSeconds?: number;
  workingDirectory?: string;
}

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  commandId?: string;
}

export interface DisplayStreamOptions {
  ttlMinutes: number;
  maxBitrateKbps?: number;
}

export interface DisplayStreamTicket {
  machineId: string;
  url: string;
  expiresAt: string;
  protocol: 'nice-dcv';
}

export interface RealtimeUsage {
  tenantId: string;
  spentUsd: number;
  budgetUsdMonthly: number;
  runningMachines: number;
  maxConcurrentMachines: number;
  quotaRemainingUsd: number;
  hardStopTriggered: boolean;
}

export type AgentProfileId = 'claude-code' | 'codex' | 'antigravity';
export type WorkerRole = 'worker' | 'foreman';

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

export type WorkerBootPhase =
  | 'provisioning_machine'
  | 'bootstrapping_workspace'
  | 'connecting_agent'
  | 'ready';

export interface HandoffDocument {
  schemaVersion: '1.0';
  workerId: string;
  tenantId: string;
  sourceAgent: AgentProfileId;
  objective: string;
  vcsRevision: string;
  activeLeases: string[];
  completedSteps: string[];
  pendingActions: string[];
  artifactUrls: string[];
  updatedAt: string;
}

export interface SnapshotManifest {
  seq: number;
  workerId: string;
  tenantId: string;
  agentProfile: AgentProfileId;
  acpSessionId: string;
  nativeArchiveUri: string;
  handoffUri: string;
  handoff: HandoffDocument;
  createdAt: string;
}

export type ResumeMode = 'fresh' | 'session_load' | 'handoff_fallback';

export interface PendingApproval {
  approvalId: string;
  workerId: string;
  tenantId: string;
  sessionId: string;
  toolCall: {
    toolCallId: string;
    title: string;
    kind?: string;
    rawInput?: Record<string, unknown>;
  };
  options: Array<{
    optionId: string;
    name: string;
    kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always';
  }>;
  machineStoppedForCost: boolean;
  requestedAt: string;
}

export interface QueuedPromptItem {
  id: string;
  prompt: string;
  model?: string;
  effort?: string;
  queuedAt: string;
  queued_at?: string;
}

export interface ActivePromptInfo {
  prompt: string;
  preview: string;
  started_at: string;
  elapsed_sec: number;
}

export type WorkerPushStatus = 'pushed' | 'no_changes' | 'failed';

export type WorkerEventType =
  | 'turn_started'
  | 'turn_completed'
  | 'turn_interrupted'
  | 'turn_failed'
  | 'worker_pushed'
  | 'worker_unreachable'
  | 'worker_stopped'
  | 'worker_ttl_warning'
  | 'worker_ttl_extended'
  | 'worker_spot_interruption'
  | 'worker_spot_recovered'
  | 'foreman_alert'
  | 'queue_updated';

export interface WorkerLifecycleEvent {
  type: WorkerEventType;
  tenantId: string;
  workerId: string;
  worker_id: string;
  state: WorkerState;
  active_turn: boolean;
  queue_depth: number;
  timestamp: string;
  [key: string]: unknown;
}

export interface WorkerRecord {
  workerId: string;
  tenantId: string;
  projectId?: string;
  project_id?: string;
  role?: WorkerRole;
  round?: number;
  credentialId?: string;
  credential_id?: string;
  credential_label?: string;
  agentProfile: AgentProfileId;
  model?: string;
  effort?: string;
  autoPushBranch?: string;
  auto_push_branch?: string;
  autoPushCommittedOnly?: boolean;
  auto_push_committed_only?: boolean;
  autoPushCreatePr?: boolean;
  auto_push_create_pr?: boolean;
  autoPushIntervalMinutes?: number;
  auto_push_interval_minutes?: number;
  autoCollectArtifactsDir?: string;
  auto_collect_artifacts_dir?: string;
  promptQueue?: QueuedPromptItem[];
  prompt_queue?: QueuedPromptItem[];
  machineSpec: MachineSpec;
  machineId?: string;
  actualProvider?: ActualMachineProvider;
  actual_provider?: ActualMachineProvider;
  routingReason?: string;
  routing_reason?: string;
  state: WorkerState;
  bootPhase?: WorkerBootPhase;
  boot_phase?: WorkerBootPhase;
  errorMessage?: string;
  error_message?: string;
  acpSessionId?: string;
  resumeMode?: ResumeMode;
  latestSnapshotSeq: number;
  snapshotSeq?: number;
  snapshot_seq?: number;
  lastSnapshotSaved?: boolean;
  last_snapshot_saved?: boolean;
  lastSnapshotError?: string;
  last_snapshot_error?: string;
  totalBilledSeconds?: number;
  total_billed_seconds?: number;
  estimatedCostUsd?: number;
  estimated_cost_usd?: number;
  toolCostUsd?: number;
  tool_cost_usd?: number;
  hourlyRateUsd?: number;
  hourly_rate_usd?: number;
  estimatedStorageUsdMonthly?: number;
  estimated_storage_usd_monthly?: number;
  lastPushedBranch?: string;
  last_pushed_branch?: string;
  lastPrUrl?: string;
  last_pr_url?: string;
  lastPushStatus?: WorkerPushStatus;
  last_push_status?: WorkerPushStatus;
  lastPushAt?: string;
  last_push_at?: string;
  lastPushError?: string;
  last_push_error?: string;
  deadlineAt?: string;
  deadline_at?: string;
  ttlWarningSentAt?: string;
  ttl_warning_sent_at?: string;
  lastActivityAt?: string;
  last_activity_at?: string;
  pendingApprovals: PendingApproval[];
  objective: string;
  createdAt: string;
  updatedAt: string;
}

export interface WorkerLogEntry {
  seq: number;
  timestamp: string;
  source: 'hub' | 'agent' | 'system';
  level: 'info' | 'warn' | 'error';
  message: string;
  replayed?: boolean;
}

export interface WorkerActiveTaskLease {
  task_id: string;
  title: string;
  round: number;
  lease_expires_at: string;
  remaining_seconds: number;
}

export interface WorkerTtlInfo {
  worker_id: string;
  deadline_at: string;
  ttl_max_minutes: number;
  ttl_idle_minutes: number;
  remaining_seconds: number;
  remaining_minutes: number;
  warning_sent: boolean;
  ttl_warning_sent_at?: string;
  active_task_leases: WorkerActiveTaskLease[];
}

export interface WorkerLogsResponse {
  worker_id: string;
  state: WorkerState;
  boot_phase?: WorkerBootPhase;
  running: boolean;
  snapshot_seq: number;
  last_snapshot_error?: string;
  next_since: number;
  entries: WorkerLogEntry[];
}
