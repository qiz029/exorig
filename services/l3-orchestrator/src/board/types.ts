export type BoardActorRole = 'owner' | 'foreman' | 'worker' | 'system';

export interface BoardActor {
  actorId: string;
  actorRole: BoardActorRole;
  tenantId: string;
  /** Set strictly for worker-scoped board tokens (`exb_...`) to prevent cross-project access. */
  boundProjectId?: string;
  workerId?: string;
}

export type BoardTaskStatus =
  | 'open'
  | 'claimed'
  | 'submitted'
  | 'approved'
  | 'rejected'
  | 'cancelled';

export type BoardEventType =
  | 'note'
  | 'event.corrected'
  | 'task.created'
  | 'task.claimed'
  | 'task.lease_renewed'
  | 'task.released'
  | 'task.lease_expired'
  | 'task.submitted'
  | 'task.approved'
  | 'task.rejected'
  | 'task.cancelled'
  | 'lock.acquired'
  | 'lock.released'
  | 'round.started'
  | 'round.paused'
  | 'round.resumed'
  | 'round.budget_set'
  | 'system.worker_started'
  | 'system.worker_stopped'
  | 'system.worker_unreachable'
  | 'system.worker_pushed'
  | 'system.budget_warning'
  | 'system.budget_exceeded'
  | 'system.ttl_warning'
  | 'system.ttl_extended'
  | 'system.foreman_auto_resumed'
  | 'system.foreman_stalled_restarted'
  | 'system.foreman_alert'
  | 'system.milestone_due'
  | 'system.spot_interruption'
  | 'system.worker_spot_recovered';

export interface BoardEvent {
  seq: number;
  tenant_id: string;
  project_id: string;
  type: BoardEventType;
  timestamp: string;
  actor_id: string;
  actor_role: BoardActorRole;
  round: number;
  task_id?: string;
  message?: string;
  corrects_seq?: number;
  artifact_urls?: string[];
  idempotency_key?: string;
  data?: Record<string, unknown>;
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
  tenant_id: string;
  project_id: string;
  title: string;
  description?: string;
  status: BoardTaskStatus;
  round: number;
  created_by: string;
  created_at: string;
  updated_at: string;
  owner_worker_id?: string;
  /** Internal lease token for fencing. Stripped from public state projections! */
  lease_token?: string;
  lease_expires_at?: string;
  lease_version: number;
  latest_revision?: number;
  submitted_by?: string;
  submission_history?: BoardTaskSubmission[];
  submission_summary?: string;
  summary?: string;
  branch?: string;
  commit?: string;
  base_revision?: string;
  submitted_revision?: string;
  lock_paths?: string[];
  artifact_urls?: string[];
  review_decision?: 'approved' | 'rejected' | 'cancelled';
  review_note?: string;
  reviewed_by?: string;
  reviewed_at?: string;
  approved_revision?: number;
  approved_commit?: string;
  tool_spent_usd?: number;
}

export type PublicBoardTask = Omit<BoardTask, 'lease_token'>;

export interface BoardPathLock {
  path: string;
  tenant_id: string;
  project_id: string;
  owner_worker_id: string;
  task_id?: string;
  lease_token: string;
  lease_expires_at: string;
  acquired_at: string;
  lock_version: number;
}

export type PublicBoardPathLock = Omit<BoardPathLock, 'lease_token'>;

export interface BoardRoundState {
  round: number;
  paused: boolean;
  budget_usd?: number;
  spent_usd: number;
  machine_spent_usd: number;
  tool_spent_usd: number;
  total_spent_usd: number;
  budget_warning_emitted?: boolean;
  budget_exceeded_emitted?: boolean;
  started_at: string;
  updated_at: string;
  note?: string;
}

export interface BoardMeta {
  head_seq: number;
  current_round: number;
  updated_at: string;
}

export interface BoardActiveWorkerSummary {
  worker_id: string;
  state: string;
  agent_profile: string;
  agent?: string;
  role?: 'worker' | 'foreman';
  round?: number;
  active_turn?: boolean;
  last_pushed_branch?: string;
}

export interface BoardStateProjection {
  project_id: string;
  head_seq: number;
  current_round: number;
  round_state: BoardRoundState;
  counts: {
    open: number;
    in_progress: number;
    pending_review: number;
    approved: number;
    rejected: number;
    cancelled: number;
  };
  open_tasks: PublicBoardTask[];
  in_progress_tasks: PublicBoardTask[];
  pending_review_tasks: PublicBoardTask[];
  completed_tasks: PublicBoardTask[];
  active_workers: BoardActiveWorkerSummary[];
  active_locks: PublicBoardPathLock[];
}

export interface BoardIdempotencyRecord {
  idempotency_key: string;
  seq: number;
  event: BoardEvent;
  task_id?: string;
  lease_token?: string;
  created_at: string;
}

export class BoardError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(
    message: string,
    statusCode = 400,
    code = 'board_error',
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'BoardError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}
