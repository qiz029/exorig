import type { ShowcasePost } from '../showcase/types.js';

export const DEFAULT_CHECKPOINT_MIN_INTERVAL_HOURS = 5;
export const DEFAULT_CHECKPOINT_TARGET_INTERVAL_HOURS = 8;
export const MIN_CHECKPOINT_INTERVAL_HOURS = 1;
export const MAX_CHECKPOINT_INTERVAL_HOURS = 72;

export interface CheckpointCadencePolicy {
  tenant_id: string;
  project_id: string;
  min_interval_hours: number;
  target_interval_hours: number;
  updated_at: string;
  updated_by?: string;
}

export interface UpdateCheckpointPolicyInput {
  min_interval_hours?: number;
  target_interval_hours?: number;
}

export type CheckpointArtifactKind =
  | 'image'
  | 'video'
  | 'model3d'
  | 'report'
  | 'file';

export interface CheckpointArtifactBinding {
  artifact_id: string;
  key: string;
  filename: string;
  kind: CheckpointArtifactKind;
  content_type: string;
  size_bytes?: number;
  caption?: string;
  worker_id?: string;
  /** Short-lived S3 presigned GET preview URL hydrated on reads (stripped before persistence). */
  preview_url?: string;
  attached_at: string;
}

export interface CheckpointArtifactInput {
  artifact_id?: string;
  key: string;
  filename?: string;
  kind?: CheckpointArtifactKind;
  content_type?: string;
  size_bytes?: number;
  caption?: string;
  worker_id?: string;
}

export interface ProjectCheckpointRecord {
  checkpoint_id: string;
  tenant_id: string;
  project_id: string;
  title: string;
  summary?: string;
  explanation_md: string;
  round?: number;
  round_id?: number | string;
  branch?: string;
  commit_shas?: string[];
  task_ids: string[];
  artifacts: CheckpointArtifactBinding[];
  spend_usd?: number;
  window_start_at: string;
  window_end_at: string;
  window_hours: number;
  created_by: string;
  created_by_role: 'owner' | 'foreman';
  author_id?: string;
  author_role?: 'owner' | 'foreman';
  forced?: boolean;
  promoted_showcase_post_id?: string;
  showcase_post_id?: string;
  promoted_at?: string;
  created_at: string;
  updated_at: string;
}

export interface CheckpointActor {
  actor_id: string;
  role: 'owner' | 'foreman' | 'worker';
  tenant_id: string;
  project_id?: string;
  worker_id?: string;
}

export interface CreateCheckpointInput {
  title: string;
  summary?: string;
  explanation_md: string;
  round?: number;
  round_id?: number | string;
  branch?: string;
  commit_shas?: string[];
  task_ids?: string[];
  artifacts?: CheckpointArtifactInput[];
  spend_usd?: number;
  force?: boolean;
}

export interface AttachCheckpointArtifactsInput {
  artifacts: CheckpointArtifactInput[];
}

export interface CheckpointListResponse {
  project_id: string;
  policy: CheckpointCadencePolicy;
  checkpoints: ProjectCheckpointRecord[];
  hours_since_last: number | null;
  next_allowed_at: string | null;
  milestone_due: boolean;
}

export interface CheckpointPresignResult {
  project_id: string;
  key: string;
  filename: string;
  kind: CheckpointArtifactKind;
  content_type: string;
  upload_url: string;
  expires_in_seconds: number;
}

export interface PromoteCheckpointShowcaseResult {
  checkpoint: ProjectCheckpointRecord;
  post: ShowcasePost;
  staged_media_count: number;
}

export class CheckpointError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(
    message: string,
    statusCode = 400,
    code = 'checkpoint_error',
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'CheckpointError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}
