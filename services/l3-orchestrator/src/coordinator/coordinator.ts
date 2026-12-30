import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import nodePath from 'node:path';
import {
  AcpClient,
  defaultAdapterRegistry,
  type AcpPermissionOutcome,
  type AcpRequestPermissionParams,
  type AcpRequestPermissionResult,
  type AcpSessionPromptResult,
  type AcpSessionUpdateParams,
  type AdapterRegistry,
  type McpServerConfig,
} from '../acp/index.js';
import { ArtifactError, type ArtifactService } from '../artifacts/index.js';
import type {
  BoardActiveWorkerSummary,
  BoardEvent,
  BoardService,
} from '../board/index.js';
import type { CheckpointService } from '../checkpoints/index.js';
import type {
  RemoteMcpServerService,
  WorkerRemoteMcpServerSpec,
} from '../mcp-servers/index.js';
import {
  GpuAmiNotConfiguredError,
  awsEc2HourlyRateUsd,
  ebsMonthlyStorageUsd,
  modalHourlyRateUsd,
  type AllocatedMachineInfo,
  type DestroyResult,
  type MachineProvider,
} from '../machines/index.js';
import {
  buildSnapshotUris,
  type SnapshotIndexStore,
} from '../snapshot/index.js';
import type {
  ActivePromptInfo,
  ActualMachineProvider,
  AgentProfileId,
  DisplayStreamOptions,
  DisplayStreamTicket,
  HandoffDocument,
  MachineSpec,
  PendingApproval,
  QueuedPromptItem,
  ResumeMode,
  SnapshotManifest,
  WorkerActiveTaskLease,
  WorkerBootPhase,
  WorkerEventType,
  WorkerLifecycleEvent,
  WorkerLogEntry,
  WorkerLogsResponse,
  WorkerRecord,
  WorkerRole,
  WorkerState,
  WorkerTtlInfo,
} from '../types.js';
import { assertTransition, type StateTransitionEvent } from './state-machine.js';
import {
  InMemoryWorkerStore,
  boundCompletedSteps,
  boundPersistedLogs,
  toPublicWorkerRecord,
  truncateUtf8,
  type PersistedWorkerState,
  type WorkerStore,
} from './worker-store.js';

export interface WorkerBoardAuthContext {
  tenantId: string;
  projectId: string;
  workerId: string;
  role: WorkerRole;
}

export interface CreateWorkerInput {
  workerId?: string;
  tenantId: string;
  projectId?: string;
  role?: WorkerRole;
  round?: number;
  credentialId?: string;
  credentialLabel?: string;
  agentProfile: AgentProfileId;
  model?: string;
  effort?: string;
  autoPushBranch?: string;
  autoPushCommittedOnly?: boolean;
  autoPushCreatePr?: boolean;
  autoPushIntervalMinutes?: number;
  autoCollectArtifactsDir?: string;
  machineSpec: MachineSpec;
  objective: string;
  cwd?: string;
  mcpServers?: McpServerConfig[];
  vcsRevision?: string;
  activeLeases?: string[];
  sidecarAuthToken?: string;
  /** When true, persists booting state immediately and runs provisioning/bootstrap/objective asynchronously. */
  async?: boolean;
}

export interface ResumeWorkerInput {
  tenantId: string;
  workerId: string;
  agentProfile?: AgentProfileId;
  credentialId?: string;
  credentialLabel?: string;
  model?: string;
  effort?: string;
  autoPushBranch?: string;
  autoPushCommittedOnly?: boolean;
  autoPushCreatePr?: boolean;
  autoPushIntervalMinutes?: number;
  autoCollectArtifactsDir?: string;
  machineSpec?: MachineSpec;
  cwd?: string;
  mcpServers?: McpServerConfig[];
  sidecarAuthToken?: string;
  /** When true, transitions immediately to booting and runs resume asynchronously. */
  async?: boolean;
}

export interface QueuePromptInput {
  prompt: string;
  model?: string;
  effort?: string;
}

export interface WorkerCredentialPayload {
  provider: 'anthropic' | 'openai' | 'google';
  auth_mode: 'api_key' | 'oauth_token' | 'auth_bundle';
  secret_value: string;
}

export interface WorkspaceBootstrapRepo {
  alias: string;
  clone_url: string;
  branch: string;
  mount_path: string;
  auth_token?: string;
}

export interface WorkspaceBootstrapPayload {
  repos: WorkspaceBootstrapRepo[];
  git_user_name?: string;
  git_user_email?: string;
  remote_mcp_servers?: WorkerRemoteMcpServerSpec[];
}

export interface UnpushedCommit {
  hash: string;
  short_hash: string;
  subject: string;
}

export interface UnpushedCommitsDetails {
  worker_id: string;
  branch: string;
  count: number;
  uncommitted_files_count: number;
  commits: UnpushedCommit[];
}

export class UnpushedCommitsError extends Error {
  readonly statusCode = 409;
  readonly code = 'unpushed_commits_present';
  readonly details: UnpushedCommitsDetails;

  constructor(details: UnpushedCommitsDetails) {
    super(
      `Worker "${details.worker_id}" has ${details.count} unpushed commit(s) on branch "${details.branch || 'HEAD'}". Push them first or retry with force=true to discard.`,
    );
    this.name = 'UnpushedCommitsError';
    this.details = details;
  }
}

export interface DestroyWorkerResult {
  status: 'deleted';
  destroyed: true;
  workerId: string;
  worker_id: string;
  provider?: string;
  force: boolean;
  cleanup_verified: boolean;
  instance_state?: string;
  checked_volume_ids: string[];
  deleted_volume_ids: string[];
}

export interface WorkerPushInput {
  alias?: string;
  mount_path?: string;
  branch?: string;
  commit_message?: string;
  committed_only?: boolean;
  include_dirty?: boolean;
  dry_run?: boolean;
  create_pr?: boolean;
  pr_title?: string;
  pr_body?: string;
  base_branch?: string;
}

export interface WorkerPushResult {
  worker_id?: string;
  status: 'pushed' | 'no_changes' | 'dry_run';
  up_to_date?: boolean;
  branch: string;
  target_branch: string;
  commit_sha: string;
  latest_commit_subject?: string;
  files_changed: number;
  commits_to_push: number;
  uncommitted_files_count: number;
  include_dirty: boolean;
  create_pr: boolean;
  dry_run: boolean;
  remote_url?: string;
  pr_url?: string;
  pr_number?: number;
}

export interface WorkerSyncInput {
  repo?: string;
  alias?: string;
  mount_path?: string;
  remote?: string;
  mode?: 'fetch' | 'merge' | 'rebase';
  ref?: string;
}

export interface WorkerSyncResult {
  ok: boolean;
  status: string;
  repo_alias: string;
  repo_dir: string;
  branch: string;
  fetched_ref: string;
  head_before: string;
  head_after: string;
  head_sha: string;
  remote_url: string;
  remote_refs_updated: boolean;
  mode: string;
  merged: boolean;
  rebased: boolean;
  conflict: boolean;
  message: string;
}

export interface WorkerInterruptResult {
  worker_id: string;
  interrupted: boolean;
  active_turn: boolean;
  queue_depth: number;
}

export interface WorkerSteerInput {
  prompt: string;
  model?: string;
  effort?: string;
}

export interface WorkerSteerResult {
  worker_id: string;
  steered: boolean;
  mode: 'immediate' | 'queued_next';
  interrupted_previous: boolean;
  queue_depth: number;
  result?: AcpSessionPromptResult;
  queue?: QueuedPromptItem[];
}

export interface WorkerWaitResult {
  worker_id: string;
  state: WorkerState;
  active_turn: boolean;
  queue_depth: number;
  timed_out: boolean;
  last_turn_status: string;
  last_result_summary: string;
  last_pushed_branch?: string;
  last_pr_url?: string;
  elapsed_ms: number;
}

export interface SpotInterruptionOptions {
  action?: string;
  noticeTime?: string;
  autoHeal?: boolean;
  waitForHeal?: boolean;
}

export interface SpotInterruptionResult {
  ok: true;
  worker_id: string;
  already_handling?: boolean;
  snapshot_seq: number;
  git_pushed: boolean;
  auto_heal_scheduled: boolean;
}

export interface WorkerPushTarget {
  alias?: string;
  mountPath?: string;
  gitUrl?: string;
  baseBranch?: string;
  authToken?: string;
}

export interface WorkerExtendTtlInput {
  add_minutes?: number;
  addMinutes?: number;
  ttl_max_minutes?: number;
  ttlMaxMinutes?: number;
}

export interface WorkerExtendTtlResult extends WorkerTtlInfo {
  worker: WorkerRecord;
}

export interface WorkerArtifactUploadItem {
  key: string;
  filename: string;
  size_bytes: number;
  content_type: string;
  preview_url: string;
}

export interface WorkerArtifactPullDirInput {
  dir: string;
  extensions?: string[];
  maxFiles?: number;
}

export interface WorkerArtifactPullDirResult {
  worker_id: string;
  dir: string;
  uploaded: WorkerArtifactUploadItem[];
  errors: Array<{ path?: string; filename?: string; error: string }>;
}

export interface CoordinatorConfig {
  machineProvider: MachineProvider;
  snapshotStore: SnapshotIndexStore;
  workerStore?: WorkerStore;
  artifactService?: ArtifactService;
  boardService?: BoardService;
  publicApiBaseUrl?: string;
  adapterRegistry?: AdapterRegistry;
  snapshotBucket?: string;
  stopGpuOnApproval?: boolean;
  defaultCwd?: string;
  sidecarAuthToken?: string;
  /** Periodic snapshot interval in minutes while running (0 = disabled; default 0 for unit tests). */
  autoSnapshotIntervalMinutes?: number;
  /** Modal cost metering loop interval in ms (0 = disabled; default 0 for unit tests). */
  costMeterIntervalMs?: number;
  /** Lead time before deadlineAt to send graceful TTL wind-down warning (default 15 minutes). */
  ttlWarningLeadMinutes?: number;
  /** Debounce window in ms for coalescing event-driven Foreman wakeups (default 5000ms). */
  foremanWakeupDebounceMs?: number;
  /** Max inactivity duration in ms while a Foreman has an active turn before stall watchdog restarts it (default 20m). */
  foremanStallTimeoutMs?: number;
  /** Max automatic Foreman restarts allowed in any rolling 1-hour window (default 3). */
  foremanMaxAutoRestartsPerHour?: number;
  /** Max automatic Spot self-heals allowed per worker in any rolling 1-hour window (default 3). */
  spotMaxAutoHealsPerHour?: number;
  acpClientFactory?: (url: string, authToken?: string) => AcpClient;
  resolveCredentialPayload?: (
    tenantId: string,
    agentProfile: AgentProfileId,
    credentialId: string,
  ) => Promise<WorkerCredentialPayload | undefined>;
  resolveProjectBootstrap?: (
    tenantId: string,
    projectId: string,
  ) => Promise<WorkspaceBootstrapPayload | undefined>;
  resolveWorkerPushTarget?: (
    tenantId: string,
    projectId: string | undefined,
    selector: { alias?: string; mountPath?: string },
  ) => Promise<WorkerPushTarget | undefined>;
  createPullRequest?: (
    tenantId: string,
    params: {
      gitUrl: string;
      head: string;
      base: string;
      title: string;
      body: string;
      draft?: boolean;
    },
  ) => Promise<{ pr_number: number; pr_url: string; title?: string } | undefined>;
  recordUsageUsd?: (
    tenantId: string,
    deltaUsd: number,
  ) => Promise<
    { spent_usd_current_month: number; budget_usd_monthly: number } | undefined
  >;
  markCredentialRateLimited?: (
    tenantId: string,
    credentialId: string,
    cooldownMs?: number,
  ) => Promise<string | undefined>;
  selectFailoverCredential?: (
    tenantId: string,
    agentProfile: AgentProfileId,
    excludeCredentialIds: string[],
  ) => Promise<
    | {
        credential_id: string;
        label: string;
        provider: 'anthropic' | 'openai' | 'google';
        auth_mode: 'api_key' | 'oauth_token' | 'auth_bundle';
      }
    | undefined
  >;
  fetchFn?: typeof fetch;
}

export interface CredentialFailoverEvent {
  type: 'worker_credential_failover';
  tenantId: string;
  workerId: string;
  agentProfile: AgentProfileId;
  previousCredentialId?: string;
  previousCredentialLabel: string;
  newCredentialId: string;
  newCredentialLabel: string;
  timestamp: string;
}

const RATE_LIMIT_PATTERN =
  /\b429\b|rate[_\s-]?limit|too many requests|overloaded_error|usage limit|quota exceeded|hit your limit/i;

const RATE_LIMIT_REJECT_STATUSES = new Set([
  'rejected',
  'rate_limited',
  'denied',
  'blocked',
]);

function inspectRateLimitEventObject(
  ev: Record<string, unknown>,
): 'rate_limited' | 'benign' | 'unknown' {
  if (ev.type === 'rate_limit_event') {
    const info =
      ev.rate_limit_info && typeof ev.rate_limit_info === 'object'
        ? (ev.rate_limit_info as Record<string, unknown>)
        : undefined;
    const rawStatus = String(info?.status ?? ev.status ?? '')
      .trim()
      .toLowerCase();
    if (RATE_LIMIT_REJECT_STATUSES.has(rawStatus)) {
      return 'rate_limited';
    }
    // Informational rate_limit_event (e.g. status: "allowed") is NEVER an error
    return 'benign';
  }
  return 'unknown';
}

function hasRateLimitSignalInText(text: string): boolean {
  if (!text) return false;
  const lines = text.split(/\r?\n/);
  const remainingLines: string[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const ev = parsed as Record<string, unknown>;
          const verdict = inspectRateLimitEventObject(ev);
          if (verdict === 'rate_limited') return true;
          if (verdict === 'benign') continue;

          // If this structured JSON line is an explicit error envelope, inspect its error fields
          const subtype = String(ev.subtype ?? '').toLowerCase();
          if (
            ev.is_error === true ||
            ev.type === 'error' ||
            ev.type === 'turn.failed' ||
            subtype.startsWith('error')
          ) {
            const errParts: string[] = [];
            for (const key of ['error', 'message', 'result', 'detail', 'reason']) {
              const v = ev[key];
              if (typeof v === 'string') errParts.push(v);
              else if (v && typeof v === 'object') errParts.push(JSON.stringify(v));
            }
            if (
              errParts.length > 0 &&
              RATE_LIMIT_PATTERN.test(errParts.join(' '))
            ) {
              return true;
            }
            continue;
          }

          // Strip benign embedded rate_limit_event payloads if nested inside a wrapper JSON object
          if (
            trimmed.includes('rate_limit_event') &&
            /"status"\s*:\s*"allowed"/i.test(trimmed)
          ) {
            const stripped = trimmed.replace(
              /\{[^{}]*"type"\s*:\s*"rate_limit_event"[^{}]*(?:\{[^{}]*"status"\s*:\s*"allowed"[^{}]*\}[^{}]*|"status"\s*:\s*"allowed"[^{}]*)\}/gi,
              '',
            );
            if (stripped.trim()) remainingLines.push(stripped);
            continue;
          }
        }
      } catch {
        // Not valid JSON; fall through to line regex check
      }
    }
    remainingLines.push(trimmed);
  }

  if (remainingLines.length === 0) return false;
  return RATE_LIMIT_PATTERN.test(remainingLines.join('\n'));
}

export function isRateLimitError(textOrError: unknown): boolean {
  if (!textOrError) return false;
  if (typeof textOrError === 'string') {
    return hasRateLimitSignalInText(textOrError);
  }
  if (textOrError instanceof Error) {
    const extra = textOrError as { code?: unknown; data?: unknown };
    if (extra.code === 429) return true;
    const combined = [
      textOrError.name,
      textOrError.message,
      extra.data ? JSON.stringify(extra.data) : '',
    ].join('\n');
    return hasRateLimitSignalInText(combined);
  }
  if (typeof textOrError === 'object') {
    const obj = textOrError as Record<string, unknown>;

    // A completed AcpSessionPromptResult (stopReason !== 'error' and exitCode 0/undefined)
    // is NEVER a rate-limit error, even if telemetry output includes benign rate_limit_event lines.
    const stopReason =
      typeof obj.stopReason === 'string'
        ? obj.stopReason
        : typeof obj.stop_reason === 'string'
          ? obj.stop_reason
          : undefined;
    const exitCode =
      typeof obj.exitCode === 'number'
        ? obj.exitCode
        : typeof obj.exit_code === 'number'
          ? obj.exit_code
          : undefined;
    if (
      stopReason !== undefined &&
      stopReason !== 'error' &&
      (exitCode === undefined || exitCode === 0)
    ) {
      return false;
    }

    const eventVerdict = inspectRateLimitEventObject(obj);
    if (eventVerdict === 'rate_limited') return true;
    if (eventVerdict === 'benign') return false;

    if (obj.code === 429 || obj.status === 429) return true;
    for (const key of [
      'error',
      'message',
      'output',
      'stderr',
      'summary',
      'stopReason',
      'reason',
      'result',
    ]) {
      const val = obj[key];
      if (typeof val === 'string') {
        if (hasRateLimitSignalInText(val)) return true;
      } else if (val && typeof val === 'object') {
        if (isRateLimitError(val)) return true;
      }
    }
    return false;
  }
  return false;
}

export interface ApprovalEvent {
  type: 'approval_requested' | 'approval_resolved';
  tenantId: string;
  workerId: string;
  approval: PendingApproval;
  outcome?: AcpPermissionOutcome;
  timestamp: string;
}

export interface AcpStreamEvent {
  type: 'acp_session_update';
  tenantId: string;
  workerId: string;
  agentProfile: AgentProfileId;
  payload: AcpSessionUpdateParams;
  timestamp: string;
}

interface PendingApprovalDeferred {
  approval: PendingApproval;
  resolve?: (result: AcpRequestPermissionResult) => void;
  reject?: (err: Error) => void;
  disconnectedWhileStopped: boolean;
}

const MAX_WORKER_LOG_ENTRIES = 1000;
const MAX_IN_MEMORY_LOG_MESSAGE_BYTES = 8 * 1024;
const UNREACHABLE_FAILURE_THRESHOLD = 3;
const DEFAULT_PERIODIC_SNAPSHOT_MINUTES = 15;
const DEFAULT_AUTO_PUSH_INTERVAL_MINUTES = 15;
const DEFAULT_TTL_WARNING_LEAD_MINUTES = 15;
const MIN_EXTEND_TTL_MINUTES = 15;
const MAX_EXTEND_TTL_MINUTES = 1440;
const TTL_WARNING_PROMPT_PREFIX = '[TTL WARNING]';
const FOREMAN_WAKEUP_PROMPT_PREFIX = '[ExoRig Foreman Wakeup]';
const DEFAULT_FOREMAN_WAKEUP_DEBOUNCE_MS = 5_000;
const DEFAULT_FOREMAN_STALL_TIMEOUT_MS = 20 * 60_000;
const DEFAULT_FOREMAN_MAX_AUTO_RESTARTS_PER_HOUR = 3;
const DEFAULT_SPOT_MAX_AUTO_HEALS_PER_HOUR = 3;
const SPOT_CONTINUATION_PROMPT =
  '[System Notice] Your AWS Spot machine was reclaimed and automatically migrated to a fresh machine with your workspace and session snapshot restored. Please inspect git status and current progress, then continue completing your active task.';

function isActiveTurnConflictError(err: unknown): boolean {
  if (!err) return false;
  if (typeof err === 'object') {
    const e = err as { code?: unknown; message?: unknown; data?: unknown };
    if (e.code === -32009) return true;
    const msg = `${e.message ?? ''} ${e.data ? JSON.stringify(e.data) : ''}`;
    if (/-32009|already has an active turn|active turn in progress/i.test(msg)) {
      return true;
    }
  }
  if (typeof err === 'string') {
    return /-32009|already has an active turn|active turn in progress/i.test(err);
  }
  return false;
}

interface WorkerRuntime {
  record: WorkerRecord;
  client?: AcpClient;
  cwd: string;
  explicitCwd: boolean;
  mcpServers: McpServerConfig[];
  vcsRevision: string;
  activeLeases: string[];
  completedSteps: string[];
  artifactUrls: string[];
  pendingDeferreds: Map<string, PendingApprovalDeferred>;
  injectedHandoff?: HandoffDocument;
  sidecarHttpUrl?: string;
  sidecarWsUrl?: string;
  sidecarAuthToken?: string;
  boardToken?: string;
  privateIp?: string;
  desktopUser?: string;
  desktopPassword?: string;
  lastMeteredAtMs?: number;
  totalBilledSeconds?: number;
  totalCostUsd?: number;
  toolCostUsd?: number;
  lastStopReason?: string;
  bootCancelled?: boolean;
  logs: WorkerLogEntry[];
  lastLogSeq: number;
  lastSidecarEventIndex: number;
  inSessionLoadReplay?: boolean;
  activeTurn?: boolean;
  activePrompt?: {
    prompt: string;
    preview: string;
    startedAt: string;
    startedAtMs: number;
  };
  lastTurnStatus?: 'idle' | 'completed' | 'interrupted' | 'failed';
  lastResultSummary?: string;
  drainingQueue?: boolean;
  pushInFlight?: Promise<unknown>;
  consecutiveHealthFailures?: number;
  lastAutoPushAtMs?: number;
  lastActivityAtMs?: number;
  autoRestartTimestampsMs?: number[];
  spotEvictionDetected?: boolean;
  spotAutoHealInFlight?: boolean;
  spotAutoHealTimestampsMs?: number[];
  lastDispatchedPrompt?: string;
}

export interface SidecarProbeResult {
  reachable: boolean;
  sessionRunning: boolean;
}

function extractEventTimestamp(
  obj: Record<string, unknown>,
  params: Record<string, unknown>,
  update: Record<string, unknown>,
): string | undefined {
  for (const cand of [update.timestamp, params.timestamp, obj.timestamp]) {
    if (typeof cand === 'string' && cand.trim().length > 0) {
      const parsed = Date.parse(cand);
      if (Number.isFinite(parsed)) {
        return cand.trim();
      }
    }
  }
  return undefined;
}

function formatAcpUpdateMessage(raw: unknown): {
  level: WorkerLogEntry['level'];
  message: string;
  timestamp?: string;
  replayed?: boolean;
} | undefined {
  if (typeof raw === 'string') {
    const t = raw.trim();
    return t ? { level: 'info', message: t } : undefined;
  }
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const params =
    obj.params && typeof obj.params === 'object'
      ? (obj.params as Record<string, unknown>)
      : obj;
  const update =
    params.update && typeof params.update === 'object'
      ? (params.update as Record<string, unknown>)
      : params;

  const timestamp = extractEventTimestamp(obj, params, update);
  const replayed = Boolean(
    obj.replayed === true ||
      params.replayed === true ||
      update.replayed === true,
  );
  const meta = {
    ...(timestamp ? { timestamp } : {}),
    ...(replayed ? { replayed: true } : {}),
  };

  const kind = String(update.sessionUpdate ?? '');
  const content =
    update.content && typeof update.content === 'object'
      ? (update.content as Record<string, unknown>)
      : undefined;
  if (content && typeof content.text === 'string' && content.text.trim()) {
    const level: WorkerLogEntry['level'] =
      kind === 'tool_call_update' && update.status === 'failed'
        ? 'error'
        : 'info';
    return { level, message: content.text.trim(), ...meta };
  }
  if (typeof update.title === 'string' && update.title.trim()) {
    const status = typeof update.status === 'string' ? ` (${update.status})` : '';
    const level: WorkerLogEntry['level'] =
      update.status === 'failed' ? 'error' : 'info';
    return {
      level,
      message: `${kind || 'tool'}: ${update.title.trim()}${status}`,
      ...meta,
    };
  }
  if (typeof update.path === 'string' && update.path.trim()) {
    return { level: 'info', message: `diff: ${update.path.trim()}`, ...meta };
  }
  if (typeof obj.message === 'string' && obj.message.trim()) {
    return { level: 'info', message: obj.message.trim(), ...meta };
  }
  if (typeof obj.text === 'string' && obj.text.trim()) {
    return { level: 'info', message: obj.text.trim(), ...meta };
  }
  const serialized = JSON.stringify(update);
  if (serialized && serialized !== '{}') {
    return { level: 'info', message: serialized.slice(0, 500), ...meta };
  }
  return undefined;
}

function deriveSidecarWsUrl(sidecarHttpUrl: string): string {
  const base = sidecarHttpUrl.replace(/\/+$/, '');
  return `${base.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://')}/acp`;
}

function workerHourlyRateUsd(
  spec: MachineSpec,
  provider: string | undefined,
): number {
  if (provider === 'modal') {
    return modalHourlyRateUsd(spec);
  }
  if (provider === 'aws-ec2') {
    return awsEc2HourlyRateUsd(spec);
  }
  return 0;
}

function isMeteredCloudProvider(provider: string | undefined): boolean {
  return provider === 'modal' || provider === 'aws-ec2';
}

export function isGpuCompute(compute: MachineSpec['compute']): boolean {
  return compute.startsWith('gpu-');
}

export function formatHandoffInjectionPrompt(handoff: HandoffDocument): string {
  return [
    'Cross-agent session handoff context (from dual-track S3 handoff.json):',
    JSON.stringify(handoff, null, 2),
    'Acknowledge the handoff state and continue from the pending actions.',
  ].join('\n');
}

export class CoordinatorEngine extends EventEmitter {
  private readonly machineProvider: MachineProvider;
  private readonly snapshotStore: SnapshotIndexStore;
  private readonly workerStore: WorkerStore;
  private artifactService?: ArtifactService;
  private boardService?: BoardService;
  private checkpointService?: CheckpointService;
  private remoteMcpServerService?: RemoteMcpServerService;
  private publicApiBaseUrl: string;
  private readonly boardTokens = new Map<string, WorkerBoardAuthContext>();
  private readonly adapterRegistry: AdapterRegistry;
  private readonly snapshotBucket: string;
  private readonly stopGpuOnApproval: boolean;
  private readonly defaultCwd: string;
  private readonly sidecarAuthToken?: string;
  private readonly autoSnapshotIntervalMinutes: number;
  private readonly costMeterIntervalMs: number;
  private readonly ttlWarningLeadMinutes: number;
  private readonly foremanWakeupDebounceMs: number;
  private readonly foremanStallTimeoutMs: number;
  private readonly foremanMaxAutoRestartsPerHour: number;
  private readonly spotMaxAutoHealsPerHour: number;
  private readonly pendingForemanWakeups = new Map<
    string,
    { reasons: string[]; timer: NodeJS.Timeout }
  >();
  private boundBoardEventListener?: (evt: BoardEvent) => void;
  private readonly acpClientFactory: (
    url: string,
    authToken?: string,
  ) => AcpClient;
  private readonly resolveCredentialPayload?: CoordinatorConfig['resolveCredentialPayload'];
  private readonly resolveProjectBootstrap?: CoordinatorConfig['resolveProjectBootstrap'];
  private readonly resolveWorkerPushTarget?: CoordinatorConfig['resolveWorkerPushTarget'];
  private readonly createPullRequest?: CoordinatorConfig['createPullRequest'];
  private readonly recordUsageUsd?: CoordinatorConfig['recordUsageUsd'];
  private readonly markCredentialRateLimited?: CoordinatorConfig['markCredentialRateLimited'];
  private readonly selectFailoverCredential?: CoordinatorConfig['selectFailoverCredential'];
  private readonly fetchFn: typeof fetch;
  private readonly workers = new Map<string, WorkerRuntime>();
  private readonly snapshottingWorkers = new Set<string>();
  private readonly reconnectingWorkers = new Set<string>();
  private readonly hardStoppingTenants = new Set<string>();
  private readonly hardStoppingRounds = new Set<string>();
  private snapshotTimer?: NodeJS.Timeout;
  private costMeterTimer?: NodeJS.Timeout;
  private milestoneDueTimer?: NodeJS.Timeout;

  constructor(config: CoordinatorConfig) {
    super();
    this.machineProvider = config.machineProvider;
    this.snapshotStore = config.snapshotStore;
    this.workerStore = config.workerStore ?? new InMemoryWorkerStore();
    this.artifactService = config.artifactService;
    this.boardService = config.boardService;
    this.publicApiBaseUrl = (
      config.publicApiBaseUrl ?? 'https://api.exorig.dev'
    )
      .trim()
      .replace(/\/+$/, '');
    this.adapterRegistry = config.adapterRegistry ?? defaultAdapterRegistry;
    this.snapshotBucket = config.snapshotBucket ?? 'exorig-state';
    this.stopGpuOnApproval = config.stopGpuOnApproval ?? true;
    this.defaultCwd = config.defaultCwd ?? '/workspace';
    this.sidecarAuthToken = config.sidecarAuthToken;
    this.autoSnapshotIntervalMinutes = Math.max(
      0,
      config.autoSnapshotIntervalMinutes ?? DEFAULT_PERIODIC_SNAPSHOT_MINUTES,
    );
    this.costMeterIntervalMs = Math.max(0, config.costMeterIntervalMs ?? 0);
    this.ttlWarningLeadMinutes = Math.max(
      1,
      Math.floor(
        config.ttlWarningLeadMinutes ?? DEFAULT_TTL_WARNING_LEAD_MINUTES,
      ),
    );
    this.foremanWakeupDebounceMs = Math.max(
      0,
      Math.floor(
        config.foremanWakeupDebounceMs ?? DEFAULT_FOREMAN_WAKEUP_DEBOUNCE_MS,
      ),
    );
    this.foremanStallTimeoutMs = Math.max(
      1_000,
      Math.floor(
        config.foremanStallTimeoutMs ?? DEFAULT_FOREMAN_STALL_TIMEOUT_MS,
      ),
    );
    this.foremanMaxAutoRestartsPerHour = Math.max(
      1,
      Math.floor(
        config.foremanMaxAutoRestartsPerHour ??
          DEFAULT_FOREMAN_MAX_AUTO_RESTARTS_PER_HOUR,
      ),
    );
    this.spotMaxAutoHealsPerHour = Math.max(
      1,
      Math.floor(
        config.spotMaxAutoHealsPerHour ??
          DEFAULT_SPOT_MAX_AUTO_HEALS_PER_HOUR,
      ),
    );
    this.acpClientFactory =
      config.acpClientFactory ??
      ((url, authToken) => new AcpClient({ url, authToken }));
    this.resolveCredentialPayload = config.resolveCredentialPayload;
    this.resolveProjectBootstrap = config.resolveProjectBootstrap;
    this.resolveWorkerPushTarget = config.resolveWorkerPushTarget;
    this.createPullRequest = config.createPullRequest;
    this.recordUsageUsd = config.recordUsageUsd;
    this.markCredentialRateLimited = config.markCredentialRateLimited;
    this.selectFailoverCredential = config.selectFailoverCredential;
    this.fetchFn = config.fetchFn ?? fetch;
    if (this.boardService) {
      this.attachBoardWakeupListener(this.boardService);
    }
  }

  setArtifactService(service: ArtifactService): void {
    this.artifactService = service;
  }

  setCheckpointService(service: CheckpointService): void {
    this.checkpointService = service;
  }

  setRemoteMcpServerService(service: RemoteMcpServerService): void {
    this.remoteMcpServerService = service;
  }

  private async resolveRemoteMcpServersForWorker(
    tenantId: string,
    projectId?: string,
  ): Promise<WorkerRemoteMcpServerSpec[]> {
    if (!this.remoteMcpServerService) return [];
    try {
      const servers = await this.remoteMcpServerService.listServers(tenantId, {
        projectId,
        enabledOnly: true,
        proxyBaseOrigin: this.publicApiBaseUrl,
      });
      return servers
        .filter((s) => Boolean(s.proxy_url))
        .map((s) => ({
          name: s.name,
          url: s.proxy_url!,
          transport: s.transport,
        }));
    } catch {
      return [];
    }
  }

  /**
   * Best-effort push of updated remote MCP server registry entries to running workers.
   * Silently ignores 404/network errors on older worker containers that do not expose /mcp/sync.
   */
  async syncRemoteMcpServersToWorkers(
    tenantId: string,
    projectIds?: string[],
  ): Promise<{ synced: number; skipped: number }> {
    if (!this.remoteMcpServerService) {
      return { synced: 0, skipped: 0 };
    }
    const filterSet =
      projectIds && projectIds.length > 0 ? new Set(projectIds) : undefined;
    const inactiveStates = new Set([
      'stopped',
      'failed',
      'terminated',
      'stopping',
    ]);
    let synced = 0;
    let skipped = 0;

    const tasks: Promise<void>[] = [];
    for (const rt of this.workers.values()) {
      if (rt.record.tenantId !== tenantId) continue;
      if (!rt.sidecarHttpUrl || inactiveStates.has(rt.record.state)) {
        skipped += 1;
        continue;
      }
      const workerProjectId = rt.record.project_id ?? rt.record.projectId;
      if (filterSet && (!workerProjectId || !filterSet.has(workerProjectId))) {
        skipped += 1;
        continue;
      }
      const sidecarUrl = rt.sidecarHttpUrl;
      const sidecarToken = rt.sidecarAuthToken;
      const boardToken = rt.boardToken;
      tasks.push(
        (async () => {
          try {
            const remoteMcpServers =
              await this.resolveRemoteMcpServersForWorker(
                tenantId,
                workerProjectId,
              );
            await this.postSidecarJsonResponse(
              sidecarUrl,
              '/mcp/sync',
              sidecarToken,
              {
                remote_mcp_servers: remoteMcpServers,
                ...(boardToken ? { board_token: boardToken } : {}),
              },
              boardToken ? [boardToken] : undefined,
            );
            synced += 1;
          } catch {
            skipped += 1;
          }
        })(),
      );
    }

    await Promise.all(tasks);
    return { synced, skipped };
  }

  setBoardService(service: BoardService, publicApiBaseUrl?: string): void {
    if (this.boardService && this.boundBoardEventListener) {
      this.boardService.off('board_event', this.boundBoardEventListener);
      this.boundBoardEventListener = undefined;
    }
    this.boardService = service;
    this.attachBoardWakeupListener(service);
    if (publicApiBaseUrl && publicApiBaseUrl.trim().length > 0) {
      this.publicApiBaseUrl = publicApiBaseUrl.trim().replace(/\/+$/, '');
    }
  }

  private attachBoardWakeupListener(service: BoardService): void {
    const listener = (evt: BoardEvent) => {
      this.handleBoardEventForForeman(evt);
    };
    this.boundBoardEventListener = listener;
    service.on('board_event', listener);
    service.setHooks({
      onRoundBudgetExceeded: async ({ tenantId, projectId, round }) => {
        await this.gracefulStopWorkersForRoundBudget(tenantId, projectId, round);
      },
    });
  }

  async recordWorkerToolSpend(
    tenantId: string,
    workerId: string,
    deltaUsd: number,
  ): Promise<number> {
    if (!Number.isFinite(deltaUsd) || deltaUsd <= 0) return 0;
    const rt = this.workers.get(workerId);
    if (!rt || rt.record.tenantId !== tenantId) return 0;
    const next = Number(
      ((rt.toolCostUsd ?? rt.record.toolCostUsd ?? 0) + deltaUsd).toFixed(6),
    );
    rt.toolCostUsd = next;
    const rounded = Number(next.toFixed(4));
    rt.record.toolCostUsd = rounded;
    rt.record.tool_cost_usd = rounded;
    rt.record.updatedAt = new Date().toISOString();
    await this.persistWorker(rt).catch(() => undefined);
    return rounded;
  }

  resolveBoardToken(token: string): WorkerBoardAuthContext | undefined {
    const entry = this.boardTokens.get(token);
    if (!entry) return undefined;
    const rt = this.workers.get(entry.workerId);
    if (!rt || rt.boardToken !== token) {
      this.boardTokens.delete(token);
      return undefined;
    }
    return {
      ...entry,
      role: rt.record.role ?? 'worker',
    };
  }

  listProjectActiveWorkersForBoard(
    tenantId: string,
    projectId: string,
  ): BoardActiveWorkerSummary[] {
    const out: BoardActiveWorkerSummary[] = [];
    for (const rt of this.workers.values()) {
      if (rt.record.tenantId !== tenantId) continue;
      const wProject = rt.record.projectId ?? rt.record.project_id;
      if (wProject !== projectId) continue;
      if (rt.record.state === 'stopped') continue;
      out.push({
        worker_id: rt.record.workerId,
        agent_profile: rt.record.agentProfile,
        agent: rt.record.agentProfile,
        role: rt.record.role ?? 'worker',
        state: rt.record.state,
        active_turn: Boolean(rt.activeTurn),
        ...(rt.record.round !== undefined ? { round: rt.record.round } : {}),
        ...(rt.record.lastPushedBranch
          ? { last_pushed_branch: rt.record.lastPushedBranch }
          : {}),
      });
    }
    return out;
  }

  /**
   * Hydrates persisted worker records from WorkerStore (e.g. DynamoDB `exorig-workers`)
   * so Hub restarts never lose worker history, sidecar URLs, continuous billing,
   * or live ACP sessions. Re-registers machines with HybridMachineRouter and
   * auto-reconnects to still-running sidecars (or marks dead sandboxes stopped).
   */
  async hydrate(): Promise<number> {
    const persisted = await this.workerStore.listAllWorkers();
    let loaded = 0;
    const toProbe: WorkerRuntime[] = [];
    const toRecoverBoot: WorkerRuntime[] = [];
    const toFailInterruptedBoot: WorkerRuntime[] = [];

    for (const item of persisted) {
      if (this.workers.has(item.record.workerId)) continue;
      const record = toPublicWorkerRecord(item.record);
      const lastMeteredAtMs = item.lastMeteredAt
        ? Date.parse(item.lastMeteredAt)
        : undefined;
      const sidecarWsUrl =
        item.sidecarWsUrl ??
        (item.sidecarHttpUrl
          ? deriveSidecarWsUrl(item.sidecarHttpUrl)
          : undefined);
      const hydratedLogs = Array.isArray(item.logs)
        ? item.logs.slice(-MAX_WORKER_LOG_ENTRIES)
        : [];
      const lastLogSeq = hydratedLogs.reduce(
        (max, e) => (e.seq > max ? e.seq : max),
        0,
      );
      const rt: WorkerRuntime = {
        record,
        cwd: item.cwd || this.defaultCwd,
        explicitCwd: Boolean(item.explicitCwd),
        mcpServers: [],
        vcsRevision: item.vcsRevision || 'rev-initial',
        activeLeases: [...(item.activeLeases ?? [])],
        completedSteps: [...(item.completedSteps ?? [])],
        artifactUrls: [...(item.artifactUrls ?? [])],
        pendingDeferreds: new Map(),
        sidecarHttpUrl: item.sidecarHttpUrl,
        sidecarWsUrl,
        sidecarAuthToken: item.sidecarAuthToken,
        boardToken: item.boardToken,
        privateIp: item.privateIp,
        desktopUser: item.desktopUser,
        desktopPassword: item.desktopPassword,
        lastMeteredAtMs:
          lastMeteredAtMs && Number.isFinite(lastMeteredAtMs)
            ? lastMeteredAtMs
            : undefined,
        totalBilledSeconds: item.totalBilledSeconds,
        totalCostUsd: item.estimatedCostUsd ?? item.totalCostUsd,
        logs: hydratedLogs,
        lastLogSeq,
        lastSidecarEventIndex: 0,
        lastActivityAtMs:
          Date.parse(
            record.lastActivityAt ?? record.last_activity_at ?? record.updatedAt,
          ) || Date.now(),
        autoRestartTimestampsMs: [],
      };
      this.workers.set(record.workerId, rt);
      const hydratedProjectId = record.projectId ?? record.project_id;
      if (rt.boardToken && hydratedProjectId) {
        this.boardTokens.set(rt.boardToken, {
          tenantId: record.tenantId,
          projectId: hydratedProjectId,
          workerId: record.workerId,
          role: record.role ?? 'worker',
        });
      }
      loaded++;

      if (
        record.machineId &&
        record.state !== 'stopped' &&
        this.machineProvider.registerHydratedMachine
      ) {
        const provider =
          record.actualProvider ??
          record.actual_provider ??
          (record.machineId.startsWith('sb-') ? 'modal' : 'aws-ec2');
        if (provider === 'modal' || provider === 'aws-ec2') {
          this.machineProvider.registerHydratedMachine(
            record.machineId,
            provider,
            isGpuCompute(record.machineSpec.compute),
            record.machineSpec,
          );
        }
      }

      if (record.state === 'booting') {
        if (record.machineId) {
          toRecoverBoot.push(rt);
        } else {
          toFailInterruptedBoot.push(rt);
        }
      } else if (
        (record.state === 'running' || record.state === 'awaiting_approval') &&
        rt.sidecarHttpUrl
      ) {
        toProbe.push(rt);
      }
    }

    // Case B: Persisted 'booting' worker without an allocated machineId -> fail cleanly immediately
    for (const rt of toFailInterruptedBoot) {
      const msg =
        'Boot interrupted before cloud machine allocation; please launch a new agent.';
      rt.record.errorMessage = msg;
      rt.record.error_message = msg;
      this.appendLog(rt, 'hub', 'error', msg);
      this.transition(rt, 'stopped', 'boot_interrupted_before_allocation');
      await this.persistWorker(rt).catch(() => undefined);
    }

    // Case A: Persisted 'booting' worker WITH an allocated machineId -> resume boot in background!
    for (const rt of toRecoverBoot) {
      this.appendLog(
        rt,
        'hub',
        'info',
        `Resuming interrupted boot for allocated machine ${rt.record.machineId} after Hub restart`,
      );
      void this.resumeInterruptedBoot(rt).catch(() => undefined);
    }

    for (const rt of toProbe) {
      const probe = await this.probeSidecarSession(rt);
      if (probe.reachable) {
        rt.consecutiveHealthFailures = 0;
        rt.activeTurn = probe.sessionRunning;
        // Keep running state + preserve persisted lastMeteredAtMs for continuous billing
        await this.reconnectWorkerAcp(rt).catch(() => undefined);
        if (
          !rt.activeTurn &&
          rt.record.state === 'running' &&
          (rt.record.promptQueue?.length ?? 0) > 0 &&
          !rt.drainingQueue
        ) {
          void this.drainPromptQueue(rt);
        }
      } else {
        // Sidecar is confirmed dead (sandbox terminated during downtime): finalize billing & mark stopped
        await this.meterWorkerUsage(rt, Date.now(), true);
        if (rt.record.state !== 'stopped') {
          this.transition(rt, 'stopped', 'sidecar_unreachable_on_hydrate');
        }
        await this.persistWorker(rt);
      }
    }

    return loaded;
  }

  startBackgroundLoops(): void {
    if (this.autoSnapshotIntervalMinutes > 0 && !this.snapshotTimer) {
      const intervalMs = Math.max(
        1_000,
        Math.round(this.autoSnapshotIntervalMinutes * 60_000),
      );
      this.snapshotTimer = setInterval(() => {
        void this.runPeriodicSnapshotSweep().catch(() => undefined);
      }, intervalMs);
      this.snapshotTimer.unref?.();
    }

    if (this.costMeterIntervalMs > 0 && !this.costMeterTimer) {
      const intervalMs = Math.max(1_000, Math.round(this.costMeterIntervalMs));
      this.costMeterTimer = setInterval(() => {
        void this.runCostMeteringTick().catch(() => undefined);
        void this.runReconnectSweep().catch(() => undefined);
        void this.runPeriodicAutoPushSweep().catch(() => undefined);
        void this.runTtlSweep().catch(() => undefined);
        void this.runForemanWatchdog().catch(() => undefined);
      }, intervalMs);
      this.costMeterTimer.unref?.();
    }

    if (!this.milestoneDueTimer) {
      this.milestoneDueTimer = setInterval(() => {
        void this.runMilestoneDueSweep().catch(() => undefined);
      }, 15 * 60_000);
      this.milestoneDueTimer.unref?.();
    }
  }

  stopBackgroundLoops(): void {
    if (this.snapshotTimer) {
      clearInterval(this.snapshotTimer);
      this.snapshotTimer = undefined;
    }
    if (this.costMeterTimer) {
      clearInterval(this.costMeterTimer);
      this.costMeterTimer = undefined;
    }
    if (this.milestoneDueTimer) {
      clearInterval(this.milestoneDueTimer);
      this.milestoneDueTimer = undefined;
    }
    for (const pending of this.pendingForemanWakeups.values()) {
      clearTimeout(pending.timer);
    }
    this.pendingForemanWakeups.clear();
  }

  async runReconnectSweep(): Promise<number> {
    let reconnected = 0;
    for (const rt of this.workers.values()) {
      if (rt.record.state !== 'running') continue;
      if (!rt.sidecarHttpUrl) continue;
      if (rt.client?.isConnected) {
        // If a queued prompt was deferred due to -32009 / reconnect activeTurn, poll sidecar
        // to detect when the active turn ends and resume draining immediately.
        if (
          rt.activeTurn &&
          (rt.record.promptQueue?.length ?? 0) > 0 &&
          !rt.drainingQueue
        ) {
          const probe = await this.probeSidecarSession(rt);
          if (probe.reachable && !probe.sessionRunning) {
            rt.activeTurn = false;
            void this.drainPromptQueue(rt);
          }
        }
        continue;
      }
      if (this.reconnectingWorkers.has(rt.record.workerId)) continue;
      const probe = await this.probeSidecarSession(rt);
      if (probe.reachable) {
        rt.consecutiveHealthFailures = 0;
        rt.activeTurn = probe.sessionRunning;
        const ok = await this.reconnectWorkerAcp(rt).catch(() => false);
        if (ok) {
          reconnected++;
          if (
            !rt.activeTurn &&
            (rt.record.promptQueue?.length ?? 0) > 0 &&
            !rt.drainingQueue
          ) {
            void this.drainPromptQueue(rt);
          }
        }
      }
    }
    return reconnected;
  }

  async runPeriodicSnapshotSweep(): Promise<number> {
    let captured = 0;
    for (const rt of this.workers.values()) {
      if (rt.record.state !== 'running') continue;
      if (this.snapshottingWorkers.has(rt.record.workerId)) continue;
      try {
        await this.captureSnapshot(rt, 'periodic_heartbeat');
        captured++;
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        rt.record.lastSnapshotSaved = false;
        rt.record.last_snapshot_saved = false;
        rt.record.lastSnapshotError = errMsg;
        rt.record.last_snapshot_error = errMsg;
        this.appendLog(
          rt,
          'hub',
          'warn',
          `Periodic snapshot failed for ${rt.record.workerId}: ${errMsg}`,
        );
        console.warn(
          `[l3-orchestrator] periodic snapshot failed for ${rt.record.workerId}: ${errMsg}`,
        );
        await this.persistWorker(rt).catch(() => undefined);
      }
    }
    return captured;
  }

  async runPeriodicAutoPushSweep(nowMs = Date.now()): Promise<number> {
    let pushed = 0;
    for (const rt of this.workers.values()) {
      if (rt.record.state !== 'running') continue;
      if (!rt.sidecarHttpUrl) continue;
      const autoPushBranch = (
        rt.record.autoPushBranch ?? rt.record.auto_push_branch
      )?.trim();
      if (!autoPushBranch) continue;
      const intervalMinutes =
        rt.record.autoPushIntervalMinutes ??
        rt.record.auto_push_interval_minutes ??
        DEFAULT_AUTO_PUSH_INTERVAL_MINUTES;
      if (!Number.isFinite(intervalMinutes) || intervalMinutes <= 0) continue;

      const lastPushMs =
        rt.lastAutoPushAtMs ?? (Date.parse(rt.record.createdAt) || 0);
      if (nowMs - lastPushMs < intervalMinutes * 60_000) continue;

      rt.lastAutoPushAtMs = nowMs;
      try {
        const res = await this.pushWorker(
          rt.record.tenantId,
          rt.record.workerId,
          {
            branch: autoPushBranch,
            committed_only:
              (rt.record.autoPushCommittedOnly ??
                rt.record.auto_push_committed_only) !== false,
            create_pr:
              Boolean(
                rt.record.autoPushCreatePr ?? rt.record.auto_push_create_pr,
              ) && !rt.record.lastPrUrl,
          },
        );
        if (res.status === 'pushed') {
          pushed++;
          this.appendLog(
            rt,
            'hub',
            'info',
            `Periodic auto-push (${res.branch}): sha=${res.commit_sha || 'n/a'} files=${res.files_changed}${res.pr_url ? ` pr=${res.pr_url}` : ''}`,
          );
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.appendLog(
          rt,
          'hub',
          'warn',
          `Periodic auto-push failed (${autoPushBranch}): ${msg}`,
        );
      }
    }
    return pushed;
  }

  async runCostMeteringTick(nowMs = Date.now()): Promise<void> {
    for (const rt of this.workers.values()) {
      if (rt.record.state !== 'running') continue;
      if (rt.spotAutoHealInFlight) continue;

      // Health check probe: after 3 consecutive failed probes (~3 min), mark unreachable
      // and stop billing immediately so dead machines never accrue phantom charges!
      if (rt.sidecarHttpUrl || this.machineProvider.status) {
        let healthy = true;
        let failCause = '';

        if (rt.record.machineId && this.machineProvider.status) {
          try {
            const mStatus = await this.machineProvider.status(
              rt.record.machineId,
            );
            if (mStatus === 'terminated' || mStatus === 'stopped') {
              healthy = false;
              failCause = `backing machine reported status="${mStatus}"`;
            }
          } catch (err) {
            healthy = false;
            failCause = `machine status check failed: ${err instanceof Error ? err.message : String(err)}`;
          }
        }

        if (healthy && rt.sidecarHttpUrl) {
          const probe = await this.probeSidecarSession(rt);
          if (!probe.reachable) {
            healthy = false;
            failCause = 'sidecar /healthz unreachable';
          } else {
            rt.consecutiveHealthFailures = 0;
            if (rt.activeTurn && !probe.sessionRunning && !rt.drainingQueue) {
              rt.activeTurn = false;
              if ((rt.record.promptQueue?.length ?? 0) > 0) {
                void this.drainPromptQueue(rt);
              }
            }
          }
        }

        if (!healthy) {
          const failures = (rt.consecutiveHealthFailures ?? 0) + 1;
          rt.consecutiveHealthFailures = failures;
          if (failures >= UNREACHABLE_FAILURE_THRESHOLD) {
            const hadActiveWork = Boolean(
              rt.activeTurn ||
                (rt.record.promptQueue?.length ?? 0) > 0 ||
                rt.lastDispatchedPrompt,
            );
            // Stop billing immediately (never bill phantom hours while unreachable!)
            rt.lastMeteredAtMs = undefined;
            const causeMsg = `Worker marked unreachable after ${failures} consecutive failed health probes (${failCause || 'unknown'}) — billing paused`;
            rt.record.errorMessage = causeMsg;
            rt.record.error_message = causeMsg;
            this.appendLog(rt, 'hub', 'error', causeMsg);
            this.transition(rt, 'unreachable', 'health_check_failed_3x');
            this.emitWorkerEvent(rt, 'worker_unreachable', {
              reason: failCause || 'unreachable',
            });
            const unreachableProjectId =
              rt.record.project_id ?? rt.record.projectId;
            if (this.boardService && unreachableProjectId) {
              await this.boardService
                .emitSystemEvent(
                  rt.record.tenantId,
                  unreachableProjectId,
                  'system.worker_unreachable',
                  `Worker ${rt.record.workerId} marked unreachable (${failCause || 'health_check_failed_3x'})`,
                  {
                    round: rt.record.round,
                    data: {
                      worker_id: rt.record.workerId,
                      reason: failCause || 'unreachable',
                    },
                  },
                )
                .catch(() => undefined);
              await this.boardService
                .releaseLeasesForWorker(
                  rt.record.tenantId,
                  unreachableProjectId,
                  rt.record.workerId,
                  'worker_unreachable',
                  nowMs,
                )
                .catch(() => undefined);
            }
            await this.persistWorker(rt).catch(() => undefined);
            if ((rt.record.role ?? 'worker') === 'foreman') {
              await this.maybeAutoResumeForeman(rt, 'unreachable', nowMs).catch(
                () => undefined,
              );
            } else if (
              rt.record.machineSpec?.pricing === 'spot' ||
              rt.spotEvictionDetected
            ) {
              await this.maybeAutoHealSpotWorker(rt, 'spot_unreachable', nowMs, {
                hadActiveWork,
              }).catch(() => undefined);
            }
          } else {
            this.appendLog(
              rt,
              'hub',
              'warn',
              `Health probe failed (${failures}/${UNREACHABLE_FAILURE_THRESHOLD}): ${failCause || 'unreachable'}`,
            );
          }
          continue;
        }
      }

      if (this.recordUsageUsd) {
        await this.meterWorkerUsage(rt, nowMs, false);
      }
    }

    if (this.boardService) {
      await this.boardService.reclaimAllExpiredLeases(nowMs).catch(() => undefined);
    }
  }

  private resolveWorkerDeadlineMs(rt: WorkerRuntime): number {
    const rawDeadline = rt.record.deadlineAt ?? rt.record.deadline_at;
    if (rawDeadline) {
      const parsed = Date.parse(rawDeadline);
      if (Number.isFinite(parsed)) return parsed;
    }
    const createdMs = Date.parse(rt.record.createdAt);
    const baseMs = Number.isFinite(createdMs) ? createdMs : Date.now();
    const ttlMaxMin = Math.max(1, rt.record.machineSpec.ttlMaxMinutes || 240);
    return baseMs + ttlMaxMin * 60_000;
  }

  private async pushSidecarTtl(
    rt: WorkerRuntime,
    payload: {
      deadline_at: string;
      ttl_max_minutes: number;
      warning_active?: boolean;
      remaining_minutes?: number;
      message?: string;
    },
  ): Promise<void> {
    if (!rt.sidecarHttpUrl) return;
    await this.postSidecarJsonResponse(
      rt.sidecarHttpUrl,
      '/ttl',
      rt.sidecarAuthToken,
      payload,
    ).catch(() => undefined);
  }

  async getWorkerTtl(
    tenantId: string,
    workerId: string,
    nowMs = Date.now(),
  ): Promise<WorkerTtlInfo> {
    const rt = this.requireWorker(tenantId, workerId);
    const deadlineMs = this.resolveWorkerDeadlineMs(rt);
    const deadlineIso = new Date(deadlineMs).toISOString();
    const remainingMs = Math.max(0, deadlineMs - nowMs);
    const remainingSeconds = Math.floor(remainingMs / 1_000);
    const remainingMinutes =
      remainingMs <= 0 ? 0 : Math.ceil(remainingMs / 60_000);
    const warningSentAt =
      rt.record.ttlWarningSentAt ?? rt.record.ttl_warning_sent_at;

    const activeTaskLeases: WorkerActiveTaskLease[] = [];
    const projectId = rt.record.project_id ?? rt.record.projectId;
    if (this.boardService && projectId) {
      try {
        const state = await this.boardService.getState(
          {
            actorId: 'system:exorig',
            actorRole: 'system',
            tenantId,
          },
          projectId,
          { nowMs },
        );
        for (const task of state.in_progress_tasks) {
          if (
            task.owner_worker_id !== workerId &&
            task.owner_worker_id !== `worker:${workerId}`
          ) {
            continue;
          }
          if (!task.lease_expires_at) continue;
          const leaseExpMs = Date.parse(task.lease_expires_at);
          const leaseRemSec = Number.isFinite(leaseExpMs)
            ? Math.max(0, Math.floor((leaseExpMs - nowMs) / 1_000))
            : 0;
          activeTaskLeases.push({
            task_id: task.task_id,
            title: task.title,
            round: task.round,
            lease_expires_at: task.lease_expires_at,
            remaining_seconds: leaseRemSec,
          });
        }
      } catch {
        // Best-effort board lease projection; never fail /ttl
      }
    }

    return {
      worker_id: rt.record.workerId,
      deadline_at: deadlineIso,
      ttl_max_minutes: rt.record.machineSpec.ttlMaxMinutes,
      ttl_idle_minutes: rt.record.machineSpec.ttlIdleMinutes,
      remaining_seconds: remainingSeconds,
      remaining_minutes: remainingMinutes,
      warning_sent: Boolean(warningSentAt),
      ...(warningSentAt ? { ttl_warning_sent_at: warningSentAt } : {}),
      active_task_leases: activeTaskLeases,
    };
  }

  async extendWorkerTtl(
    tenantId: string,
    workerId: string,
    input: WorkerExtendTtlInput,
    nowMs = Date.now(),
  ): Promise<WorkerExtendTtlResult> {
    const rt = this.requireWorker(tenantId, workerId);
    if (rt.record.state === 'stopped' || rt.record.state === 'unreachable') {
      throw new Error(
        `Worker "${workerId}" cannot have its TTL extended from state "${rt.record.state}"`,
      );
    }

    const rawAdd = input.add_minutes ?? input.addMinutes;
    const rawTargetMax = input.ttl_max_minutes ?? input.ttlMaxMinutes;
    const currentDeadlineMs = this.resolveWorkerDeadlineMs(rt);
    const createdMs = Date.parse(rt.record.createdAt);
    const baseCreatedMs = Number.isFinite(createdMs) ? createdMs : nowMs;

    let newDeadlineMs: number;
    let newTtlMaxMinutes: number;

    if (typeof rawAdd === 'number' && Number.isFinite(rawAdd)) {
      const clampedAdd = Math.min(
        MAX_EXTEND_TTL_MINUTES,
        Math.max(MIN_EXTEND_TTL_MINUTES, Math.round(rawAdd)),
      );
      newDeadlineMs = Math.max(nowMs, currentDeadlineMs) + clampedAdd * 60_000;
      newTtlMaxMinutes = Math.max(
        rt.record.machineSpec.ttlMaxMinutes + clampedAdd,
        Math.ceil((newDeadlineMs - baseCreatedMs) / 60_000),
      );
    } else if (
      typeof rawTargetMax === 'number' &&
      Number.isFinite(rawTargetMax) &&
      rawTargetMax > 0
    ) {
      const targetMax = Math.round(rawTargetMax);
      const proposedDeadlineMs = baseCreatedMs + targetMax * 60_000;
      const minAllowedMs = Math.max(nowMs, currentDeadlineMs) + MIN_EXTEND_TTL_MINUTES * 60_000;
      const maxAllowedMs = Math.max(nowMs, currentDeadlineMs) + MAX_EXTEND_TTL_MINUTES * 60_000;
      if (proposedDeadlineMs <= nowMs) {
        throw new Error(
          `ttl_max_minutes (${targetMax}) would result in a deadline in the past`,
        );
      }
      newDeadlineMs = Math.min(
        maxAllowedMs,
        Math.max(minAllowedMs, proposedDeadlineMs),
      );
      newTtlMaxMinutes = Math.max(
        targetMax,
        Math.ceil((newDeadlineMs - baseCreatedMs) / 60_000),
      );
    } else {
      throw new Error('add_minutes or ttl_max_minutes is required');
    }

    const newDeadlineIso = new Date(newDeadlineMs).toISOString();
    const newRemainingMs = Math.max(0, newDeadlineMs - nowMs);
    const newRemainingMinutes = Math.ceil(newRemainingMs / 60_000);

    rt.record.deadlineAt = newDeadlineIso;
    rt.record.deadline_at = newDeadlineIso;
    rt.record.machineSpec = {
      ...rt.record.machineSpec,
      ttlMaxMinutes: newTtlMaxMinutes,
    };
    const leadMs = this.ttlWarningLeadMinutes * 60_000;
    if (newRemainingMs > leadMs) {
      rt.record.ttlWarningSentAt = undefined;
      rt.record.ttl_warning_sent_at = undefined;
    }
    rt.record.updatedAt = new Date(nowMs).toISOString();

    this.appendLog(
      rt,
      'hub',
      'info',
      `Worker TTL extended: deadline=${newDeadlineIso} (ttl_max_minutes=${newTtlMaxMinutes}, remaining=${newRemainingMinutes}m)`,
    );
    await this.persistWorker(rt);

    await this.pushSidecarTtl(rt, {
      deadline_at: newDeadlineIso,
      ttl_max_minutes: newTtlMaxMinutes,
      warning_active: newRemainingMs <= leadMs,
      remaining_minutes: newRemainingMinutes,
      message: `TTL extended to ${newDeadlineIso} (${newRemainingMinutes}m remaining)`,
    });

    this.emitWorkerEvent(rt, 'worker_ttl_extended', {
      deadline_at: newDeadlineIso,
      ttl_max_minutes: newTtlMaxMinutes,
      remaining_minutes: newRemainingMinutes,
    });

    const projectId = rt.record.project_id ?? rt.record.projectId;
    if (this.boardService && projectId) {
      await this.boardService
        .emitSystemEvent(
          tenantId,
          projectId,
          'system.ttl_extended',
          `Worker ${workerId} TTL extended to ${newDeadlineIso} (${newRemainingMinutes}m remaining)`,
          {
            round: rt.record.round,
            data: {
              worker_id: workerId,
              deadline_at: newDeadlineIso,
              ttl_max_minutes: newTtlMaxMinutes,
              remaining_minutes: newRemainingMinutes,
            },
          },
        )
        .catch(() => undefined);
    }

    return {
      ...(await this.getWorkerTtl(tenantId, workerId, nowMs)),
      worker: this.toLivePublicWorkerRecord(rt, nowMs),
    };
  }

  async runTtlSweep(
    nowMs = Date.now(),
  ): Promise<{ warned: string[]; stopped: string[] }> {
    const warned: string[] = [];
    const stopped: string[] = [];
    const leadMs = this.ttlWarningLeadMinutes * 60_000;

    for (const rt of Array.from(this.workers.values())) {
      if (rt.record.state !== 'running') continue;
      const deadlineMs = this.resolveWorkerDeadlineMs(rt);
      const deadlineIso = new Date(deadlineMs).toISOString();
      if (!rt.record.deadlineAt) {
        rt.record.deadlineAt = deadlineIso;
        rt.record.deadline_at = deadlineIso;
      }

      const remainingMs = deadlineMs - nowMs;

      if (remainingMs <= 0) {
        this.appendLog(
          rt,
          'system',
          'warn',
          `Worker reached max TTL deadline (${deadlineIso}); initiating graceful auto-shutdown`,
        );
        const autoPushBranch = (
          rt.record.autoPushBranch ?? rt.record.auto_push_branch
        )?.trim();
        if (autoPushBranch && rt.sidecarHttpUrl) {
          await this.pushWorker(rt.record.tenantId, rt.record.workerId, {
            branch: autoPushBranch,
            committed_only:
              (rt.record.autoPushCommittedOnly ??
                rt.record.auto_push_committed_only) !== false,
            create_pr:
              Boolean(
                rt.record.autoPushCreatePr ?? rt.record.auto_push_create_pr,
              ) && !rt.record.lastPrUrl,
          }).catch(() => undefined);
        }
        await this.stopWorker(rt.record.tenantId, rt.record.workerId, {
          reason: 'ttl_max_exceeded',
        }).catch(() => undefined);
        stopped.push(rt.record.workerId);
        if ((rt.record.role ?? 'worker') === 'foreman') {
          await this.maybeAutoResumeForeman(
            rt,
            'ttl_max_exceeded',
            nowMs,
          ).catch(() => undefined);
        }
        continue;
      }

      const alreadyWarned = Boolean(
        rt.record.ttlWarningSentAt ?? rt.record.ttl_warning_sent_at,
      );
      if (remainingMs <= leadMs && !alreadyWarned) {
        const nowIso = new Date(nowMs).toISOString();
        const remainingMinutes = Math.max(1, Math.ceil(remainingMs / 60_000));
        rt.record.ttlWarningSentAt = nowIso;
        rt.record.ttl_warning_sent_at = nowIso;
        rt.record.updatedAt = nowIso;

        const windDownMessage = `${TTL_WARNING_PROMPT_PREFIX} This worker has ~${remainingMinutes} minute(s) remaining before automatic shutdown at ${deadlineIso}. Please wrap up cleanly: commit and push your work, post your status or submit your board task, and do not start large new tasks. If more time is needed, an operator can run \`exorig worker extend ${rt.record.workerId} --add-minutes 120\`.`;

        const queue = rt.record.promptQueue ?? [];
        const hasExistingTtlPrompt = queue.some((item) =>
          item.prompt.startsWith(TTL_WARNING_PROMPT_PREFIX),
        );
        if (!hasExistingTtlPrompt) {
          const item: QueuedPromptItem = {
            id: `ttl-${crypto.randomBytes(4).toString('hex')}`,
            prompt: windDownMessage,
            queuedAt: nowIso,
            queued_at: nowIso,
          };
          queue.unshift(item);
          rt.record.promptQueue = queue;
          rt.record.prompt_queue = queue;
        }

        this.appendLog(rt, 'system', 'warn', windDownMessage);
        await this.persistWorker(rt).catch(() => undefined);

        await this.pushSidecarTtl(rt, {
          deadline_at: deadlineIso,
          ttl_max_minutes: rt.record.machineSpec.ttlMaxMinutes,
          warning_active: true,
          remaining_minutes: remainingMinutes,
          message: windDownMessage,
        });

        this.emitWorkerEvent(rt, 'worker_ttl_warning', {
          deadline_at: deadlineIso,
          ttl_max_minutes: rt.record.machineSpec.ttlMaxMinutes,
          remaining_minutes: remainingMinutes,
        });

        const projectId = rt.record.project_id ?? rt.record.projectId;
        if (this.boardService && projectId) {
          await this.boardService
            .emitSystemEvent(
              rt.record.tenantId,
              projectId,
              'system.ttl_warning',
              `Worker ${rt.record.workerId} has ${remainingMinutes}m remaining before TTL auto-shutdown (${deadlineIso})`,
              {
                round: rt.record.round,
                data: {
                  worker_id: rt.record.workerId,
                  deadline_at: deadlineIso,
                  remaining_minutes: remainingMinutes,
                },
              },
            )
            .catch(() => undefined);
        }

        warned.push(rt.record.workerId);
      }
    }

    return { warned, stopped };
  }

  private touchWorkerActivity(rt: WorkerRuntime, nowMs = Date.now()): void {
    rt.lastActivityAtMs = nowMs;
    const iso = new Date(nowMs).toISOString();
    rt.record.lastActivityAt = iso;
    rt.record.last_activity_at = iso;
  }

  /**
   * Test/diagnostic helper to inspect or set a worker's lastActivityAt timestamp.
   */
  setWorkerLastActivityForTest(
    tenantId: string,
    workerId: string,
    timestampMs: number,
  ): void {
    const rt = this.requireWorker(tenantId, workerId);
    this.touchWorkerActivity(rt, timestampMs);
  }

  async handleSpotInterruption(
    tenantId: string,
    workerId: string,
    options?: SpotInterruptionOptions,
  ): Promise<SpotInterruptionResult> {
    const rt = this.requireWorker(tenantId, workerId);
    if (rt.spotAutoHealInFlight) {
      return {
        ok: true,
        worker_id: workerId,
        already_handling: true,
        snapshot_seq: rt.record.snapshotSeq ?? rt.record.latestSnapshotSeq,
        git_pushed: false,
        auto_heal_scheduled: false,
      };
    }

    rt.spotEvictionDetected = true;
    const hadActiveWork = Boolean(
      rt.activeTurn ||
        (rt.record.promptQueue?.length ?? 0) > 0 ||
        rt.lastDispatchedPrompt,
    );
    const action = options?.action?.trim() || 'terminate';
    const noticeTime = options?.noticeTime?.trim() || new Date().toISOString();

    this.appendLog(
      rt,
      'hub',
      'warn',
      `EC2 Spot 2-minute interruption notice received (action=${action}, notice_time=${noticeTime}) — initiating emergency snapshot & migration`,
    );

    // Step 1: Emergency S3 snapshot (best-effort so recovery proceeds even if sidecar is half-dead)
    if (rt.record.state !== 'stopped') {
      try {
        await this.captureSnapshot(rt, 'spot_interruption');
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.appendLog(
          rt,
          'hub',
          'warn',
          `Emergency Spot snapshot failed (continuing recovery): ${msg}`,
        );
      }
    }

    // Step 2: Best-effort safe committed-only git push (never fails the webhook)
    let gitPushed = false;
    const projectId = rt.record.project_id ?? rt.record.projectId;
    if (
      rt.record.state !== 'stopped' &&
      rt.sidecarHttpUrl &&
      (projectId ||
        rt.record.autoPushBranch ||
        rt.record.auto_push_branch ||
        this.resolveWorkerPushTarget)
    ) {
      try {
        const pushRes = await this.pushWorker(tenantId, workerId, {
          committed_only: true,
          include_dirty: false,
          create_pr: false,
        });
        gitPushed = pushRes.status === 'pushed';
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.appendLog(
          rt,
          'hub',
          'warn',
          `Emergency Spot committed-only git push skipped/failed (continuing recovery): ${msg}`,
        );
      }
    }

    // Step 3: Emit SSE + Board system event
    const snapshotSeq = rt.record.snapshotSeq ?? rt.record.latestSnapshotSeq;
    this.emitWorkerEvent(rt, 'worker_spot_interruption', {
      action,
      notice_time: noticeTime,
      snapshot_seq: snapshotSeq,
      git_pushed: gitPushed,
    });
    if (this.boardService && projectId) {
      await this.boardService
        .emitSystemEvent(
          rt.record.tenantId,
          projectId,
          'system.spot_interruption',
          `EC2 Spot 2-minute interruption notice received for ${workerId} (action=${action}); emergency snapshot #${snapshotSeq} saved${gitPushed ? ' and commits pushed' : ''}`,
          {
            round: rt.record.round,
            data: {
              worker_id: workerId,
              action,
              notice_time: noticeTime,
              snapshot_seq: snapshotSeq,
              git_pushed: gitPushed,
            },
          },
        )
        .catch(() => undefined);
    }

    // Step 4: Schedule automatic self-heal (or await deterministically when waitForHeal === true)
    let autoHealScheduled = false;
    if (options?.autoHeal !== false && rt.record.state !== 'stopped') {
      const nowMs = Date.now();
      const healPromise =
        (rt.record.role ?? 'worker') === 'foreman'
          ? this.autoHealSpotForeman(rt, nowMs)
          : this.maybeAutoHealSpotWorker(rt, 'spot_interruption', nowMs, {
              hadActiveWork,
            });
      if (options?.waitForHeal === true) {
        autoHealScheduled = await healPromise.catch(() => false);
      } else {
        autoHealScheduled = true;
        void healPromise.catch(() => undefined);
      }
    }

    return {
      ok: true,
      worker_id: workerId,
      snapshot_seq: rt.record.snapshotSeq ?? rt.record.latestSnapshotSeq,
      git_pushed: gitPushed,
      auto_heal_scheduled: autoHealScheduled,
    };
  }

  private async autoHealSpotForeman(
    rt: WorkerRuntime,
    nowMs = Date.now(),
  ): Promise<boolean> {
    if ((rt.record.role ?? 'worker') !== 'foreman') return false;
    if (rt.spotAutoHealInFlight) return false;
    if (!this.workers.has(rt.record.workerId)) return false;
    if (rt.record.state === 'stopped') return false;

    rt.spotAutoHealInFlight = true;
    try {
      await this.meterWorkerUsage(rt, nowMs, true).catch(() => undefined);
      if (rt.client) {
        await rt.client.close().catch(() => undefined);
        rt.client = undefined;
      }
      rt.activeTurn = false;
      rt.activePrompt = undefined;

      const oldMachineId = rt.record.machineId;
      if (oldMachineId) {
        await this.destroyMachineGracefully(oldMachineId).catch(() => undefined);
        rt.record.machineId = undefined;
      }
      if (
        rt.record.state === 'running' ||
        rt.record.state === 'booting' ||
        rt.record.state === 'awaiting_approval'
      ) {
        this.transition(rt, 'unreachable', 'spot_interruption');
      }

      const resumed = await this.maybeAutoResumeForeman(
        rt,
        'unreachable',
        nowMs,
      );
      if (resumed) {
        rt.spotEvictionDetected = false;
        rt.consecutiveHealthFailures = 0;
        const recoveryMsg = `Spot Foreman ${rt.record.workerId} recovered after spot_interruption: migrated ${oldMachineId ?? 'previous-machine'} -> ${rt.record.machineId ?? 'new-machine'} (snapshot #${rt.record.latestSnapshotSeq})`;
        this.appendLog(rt, 'hub', 'info', recoveryMsg);
        this.emitWorkerEvent(rt, 'worker_spot_recovered', {
          cause: 'spot_interruption',
          previous_machine_id: oldMachineId,
          machine_id: rt.record.machineId,
          snapshot_seq: rt.record.latestSnapshotSeq,
          message: recoveryMsg,
        });
        const projectId = rt.record.project_id ?? rt.record.projectId;
        if (this.boardService && projectId) {
          await this.boardService
            .emitSystemEvent(
              rt.record.tenantId,
              projectId,
              'system.worker_spot_recovered',
              recoveryMsg,
              {
                round: rt.record.round,
                data: {
                  worker_id: rt.record.workerId,
                  cause: 'spot_interruption',
                  previous_machine_id: oldMachineId,
                  machine_id: rt.record.machineId,
                  snapshot_seq: rt.record.latestSnapshotSeq,
                },
              },
            )
            .catch(() => undefined);
        }
      }
      return resumed;
    } finally {
      rt.spotAutoHealInFlight = false;
    }
  }

  private async maybeAutoHealSpotWorker(
    rt: WorkerRuntime,
    cause: 'spot_interruption' | 'spot_unreachable',
    nowMs: number,
    opts?: { hadActiveWork?: boolean },
  ): Promise<boolean> {
    if ((rt.record.role ?? 'worker') === 'foreman') return false;
    if (
      rt.record.machineSpec?.pricing !== 'spot' &&
      !rt.spotEvictionDetected
    ) {
      return false;
    }
    if (rt.spotAutoHealInFlight) return false;
    if (!this.workers.has(rt.record.workerId)) return false;
    if (rt.record.state === 'stopped') return false;
    if (
      rt.lastStopReason === 'round_budget_exceeded' ||
      rt.lastStopReason === 'budget_exceeded'
    ) {
      return false;
    }

    const deadlineMs = this.resolveWorkerDeadlineMs(rt);
    if (Number.isFinite(deadlineMs) && nowMs >= deadlineMs) {
      this.appendLog(
        rt,
        'hub',
        'warn',
        `Skipping Spot auto-heal for ${rt.record.workerId} (${cause}): max TTL deadline reached`,
      );
      return false;
    }

    const projectId = rt.record.project_id ?? rt.record.projectId;
    if (this.boardService && projectId) {
      try {
        await this.boardService.assertRoundCanSpend(
          rt.record.tenantId,
          projectId,
          rt.record.round,
          0,
        );
      } catch {
        this.appendLog(
          rt,
          'hub',
          'warn',
          `Skipping Spot auto-heal for ${rt.record.workerId} (${cause}): round budget exceeded`,
        );
        return false;
      }
    }

    const history = (rt.spotAutoHealTimestampsMs ?? []).filter(
      (ts) => nowMs - ts < 3_600_000,
    );
    if (history.length >= this.spotMaxAutoHealsPerHour) {
      rt.spotAutoHealTimestampsMs = history;
      this.appendLog(
        rt,
        'hub',
        'error',
        `Spot worker ${rt.record.workerId} reached max auto-heals (${this.spotMaxAutoHealsPerHour}/hr) after ${cause}; manual resume required`,
      );
      return false;
    }

    history.push(nowMs);
    rt.spotAutoHealTimestampsMs = history;
    rt.spotAutoHealInFlight = true;

    try {
      await this.meterWorkerUsage(rt, nowMs, true).catch(() => undefined);
      if (rt.client) {
        await rt.client.close().catch(() => undefined);
        rt.client = undefined;
      }
      rt.activeTurn = false;
      rt.activePrompt = undefined;

      // Destroy doomed/dead Spot machine so resumeWorker spawns a fresh replacement across AZs
      const oldMachineId = rt.record.machineId;
      if (oldMachineId) {
        await this.destroyMachineGracefully(oldMachineId).catch(() => undefined);
        rt.record.machineId = undefined;
      }

      if (
        rt.record.state === 'running' ||
        rt.record.state === 'booting' ||
        rt.record.state === 'awaiting_approval'
      ) {
        this.transition(rt, 'unreachable', cause);
      }

      await this.resumeWorker({
        tenantId: rt.record.tenantId,
        workerId: rt.record.workerId,
        async: false,
      });

      rt.spotEvictionDetected = false;
      rt.consecutiveHealthFailures = 0;

      const newMachineId = rt.record.machineId;
      const snapshotSeq = rt.record.snapshotSeq ?? rt.record.latestSnapshotSeq;
      const recoveryMsg = `Spot worker ${rt.record.workerId} recovered after ${cause}: migrated ${oldMachineId ?? 'previous-machine'} -> ${newMachineId ?? 'new-machine'} (snapshot #${snapshotSeq}, heal ${history.length}/${this.spotMaxAutoHealsPerHour} this hour)`;
      this.appendLog(rt, 'hub', 'info', recoveryMsg);
      this.emitWorkerEvent(rt, 'worker_spot_recovered', {
        cause,
        previous_machine_id: oldMachineId,
        machine_id: newMachineId,
        snapshot_seq: snapshotSeq,
        heal_count_1h: history.length,
        message: recoveryMsg,
      });

      if (this.boardService && projectId) {
        await this.boardService
          .emitSystemEvent(
            rt.record.tenantId,
            projectId,
            'system.worker_spot_recovered',
            recoveryMsg,
            {
              round: rt.record.round,
              data: {
                worker_id: rt.record.workerId,
                cause,
                previous_machine_id: oldMachineId,
                machine_id: newMachineId,
                snapshot_seq: snapshotSeq,
                heal_count_1h: history.length,
              },
            },
          )
          .catch(() => undefined);
      }

      // Automatic Continuation: resume active work on the replacement machine
      if (
        opts?.hadActiveWork &&
        !rt.activeTurn &&
        rt.record.state === 'running'
      ) {
        if ((rt.record.promptQueue?.length ?? 0) > 0) {
          void this.drainPromptQueue(rt);
        } else {
          await this.promptWorker(
            rt.record.tenantId,
            rt.record.workerId,
            SPOT_CONTINUATION_PROMPT,
          ).catch((err) => {
            const msg = err instanceof Error ? err.message : String(err);
            this.appendLog(
              rt,
              'hub',
              'warn',
              `Spot continuation prompt failed after recovery: ${msg}`,
            );
          });
        }
      }

      return true;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.appendLog(
        rt,
        'hub',
        'error',
        `Spot auto-heal failed for ${rt.record.workerId} after ${cause}: ${errMsg}`,
      );
      return false;
    } finally {
      rt.spotAutoHealInFlight = false;
    }
  }

  private async maybeAutoResumeForeman(
    rt: WorkerRuntime,
    cause: 'ttl_max_exceeded' | 'unreachable' | 'stalled',
    nowMs = Date.now(),
  ): Promise<boolean> {
    if ((rt.record.role ?? 'worker') !== 'foreman') return false;
    if (
      rt.lastStopReason === 'round_budget_exceeded' ||
      rt.lastStopReason === 'budget_exceeded'
    ) {
      return false;
    }
    const history = (rt.autoRestartTimestampsMs ?? []).filter(
      (ts) => nowMs - ts < 3_600_000,
    );
    const projectId = rt.record.project_id ?? rt.record.projectId;
    if (this.boardService && projectId) {
      try {
        await this.boardService.assertRoundCanSpend(
          rt.record.tenantId,
          projectId,
          rt.record.round,
          0,
        );
      } catch {
        return false;
      }
    }

    if (history.length >= this.foremanMaxAutoRestartsPerHour) {
      rt.autoRestartTimestampsMs = history;
      const alertMsg = `Foreman ${rt.record.workerId} reached max auto-restarts (${this.foremanMaxAutoRestartsPerHour}/hr) after ${cause}; manual owner intervention required.`;
      this.appendLog(rt, 'system', 'error', alertMsg);
      this.emitWorkerEvent(rt, 'foreman_alert', {
        severity: 'error',
        cause,
        rate_limit_exceeded: true,
        message: alertMsg,
      });
      if (this.boardService && projectId) {
        await this.boardService
          .emitSystemEvent(
            rt.record.tenantId,
            projectId,
            'system.foreman_alert',
            alertMsg,
            {
              round: rt.record.round,
              data: {
                worker_id: rt.record.workerId,
                cause,
                rate_limit_exceeded: true,
              },
            },
          )
          .catch(() => undefined);
      }
      return false;
    }

    history.push(nowMs);
    rt.autoRestartTimestampsMs = history;

    try {
      await this.resumeWorker({
        tenantId: rt.record.tenantId,
        workerId: rt.record.workerId,
        async: false,
      });
      this.touchWorkerActivity(rt, nowMs);
      const evtType =
        cause === 'stalled'
          ? 'system.foreman_stalled_restarted'
          : 'system.foreman_auto_resumed';
      const msg =
        cause === 'stalled'
          ? `Foreman ${rt.record.workerId} stalled and was automatically restarted (restart ${history.length}/${this.foremanMaxAutoRestartsPerHour} this hour).`
          : `Foreman ${rt.record.workerId} automatically resumed after ${cause} (restart ${history.length}/${this.foremanMaxAutoRestartsPerHour} this hour).`;
      this.appendLog(rt, 'system', 'warn', msg);
      this.emitWorkerEvent(rt, 'foreman_alert', {
        severity: 'warn',
        cause,
        auto_resumed: true,
        restart_count_1h: history.length,
        message: msg,
      });
      if (this.boardService && projectId) {
        await this.boardService
          .emitSystemEvent(rt.record.tenantId, projectId, evtType, msg, {
            round: rt.record.round,
            data: {
              worker_id: rt.record.workerId,
              cause,
              restart_count_1h: history.length,
            },
          })
          .catch(() => undefined);
      }
      return true;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const alertMsg = `Foreman ${rt.record.workerId} auto-resume failed after ${cause}: ${errMsg}`;
      this.appendLog(rt, 'system', 'error', alertMsg);
      this.emitWorkerEvent(rt, 'foreman_alert', {
        severity: 'error',
        cause,
        auto_resumed: false,
        error: errMsg,
        message: alertMsg,
      });
      if (this.boardService && projectId) {
        await this.boardService
          .emitSystemEvent(
            rt.record.tenantId,
            projectId,
            'system.foreman_alert',
            alertMsg,
            {
              round: rt.record.round,
              data: {
                worker_id: rt.record.workerId,
                cause,
                error: errMsg,
              },
            },
          )
          .catch(() => undefined);
      }
      return false;
    }
  }

  async runForemanWatchdog(
    nowMs = Date.now(),
  ): Promise<{ restarted: string[]; alerted: string[] }> {
    const restarted: string[] = [];
    const alerted: string[] = [];

    for (const rt of Array.from(this.workers.values())) {
      if ((rt.record.role ?? 'worker') !== 'foreman') continue;

      if (rt.record.state === 'unreachable') {
        const ok = await this.maybeAutoResumeForeman(rt, 'stalled', nowMs);
        if (ok) restarted.push(rt.record.workerId);
        else alerted.push(rt.record.workerId);
        continue;
      }

      if (rt.record.state === 'running' && rt.activeTurn) {
        const lastMs = rt.lastActivityAtMs ?? Date.parse(rt.record.updatedAt) ?? nowMs;
        if (nowMs - lastMs >= this.foremanStallTimeoutMs) {
          this.appendLog(
            rt,
            'system',
            'warn',
            `Foreman stall watchdog triggered after ${Math.round((nowMs - lastMs) / 60_000)}m without activity`,
          );
          await this.interruptWorker(
            rt.record.tenantId,
            rt.record.workerId,
          ).catch(() => undefined);
          await this.stopWorker(rt.record.tenantId, rt.record.workerId, {
            reason: 'foreman_stalled',
          }).catch(() => undefined);
          const ok = await this.maybeAutoResumeForeman(rt, 'stalled', nowMs);
          if (ok) restarted.push(rt.record.workerId);
          else alerted.push(rt.record.workerId);
        }
      }
    }

    return { restarted, alerted };
  }

  /**
   * Periodic milestone-due check (every 15 min in production sweep):
   * emits `system.milestone_due` at most once per cadence window for each project
   * with an active Cloud Foreman when elapsed >= target_interval_hours and approved
   * tasks exist since the previous checkpoint.
   */
  async runMilestoneDueSweep(nowMs = Date.now()): Promise<string[]> {
    if (!this.checkpointService || !this.boardService) {
      return [];
    }

    const activeForemenByProject = new Map<
      string,
      { tenantId: string; projectId: string; foremanCreatedAt: string }
    >();
    for (const rt of this.workers.values()) {
      if ((rt.record.role ?? 'worker') !== 'foreman') continue;
      if (rt.record.state !== 'running') continue;
      const projectId = rt.record.projectId ?? rt.record.project_id;
      if (!projectId) continue;
      const key = `${rt.record.tenantId}#${projectId}`;
      if (!activeForemenByProject.has(key)) {
        activeForemenByProject.set(key, {
          tenantId: rt.record.tenantId,
          projectId,
          foremanCreatedAt: rt.record.createdAt,
        });
      }
    }

    const remindedProjects: string[] = [];
    for (const { tenantId, projectId, foremanCreatedAt } of activeForemenByProject.values()) {
      try {
        const listRes = await this.checkpointService.listCheckpoints(
          tenantId,
          projectId,
          nowMs,
        );
        const latest = listRes.checkpoints[0];
        const latestMs = latest ? Date.parse(latest.created_at) : NaN;

        const boardState = await this.boardService.getState(
          {
            actorId: 'system:exorig',
            actorRole: 'owner',
            tenantId,
          },
          projectId,
          { nowMs },
        );

        const approvedSinceLast = boardState.completed_tasks
          .filter((t) => {
            if (t.status !== 'approved') return false;
            if (Number.isFinite(latestMs)) {
              const reviewedMs = Date.parse(t.reviewed_at ?? t.updated_at);
              return Number.isFinite(reviewedMs) && reviewedMs > latestMs;
            }
            return true;
          })
          .sort((a, b) =>
            (a.reviewed_at ?? a.updated_at).localeCompare(
              b.reviewed_at ?? b.updated_at,
            ),
          );

        const hasApprovedTasksSinceLast = approvedSinceLast.length > 0;
        const projectStartAt =
          approvedSinceLast[0]?.reviewed_at ??
          approvedSinceLast[0]?.updated_at ??
          foremanCreatedAt;

        const due = await this.checkpointService.isMilestoneDueForReminder(
          tenantId,
          projectId,
          hasApprovedTasksSinceLast,
          { nowMs, projectStartAt },
        );
        if (!due) continue;

        const targetHours = listRes.policy.target_interval_hours;
        const hoursDesc =
          listRes.hours_since_last !== null
            ? `${listRes.hours_since_last}h since last milestone`
            : `>= ${targetHours}h elapsed`;

        await this.boardService.emitSystemEvent(
          tenantId,
          projectId,
          'system.milestone_due',
          `Project milestone checkpoint is due (${hoursDesc}; target ${targetHours}h; ${approvedSinceLast.length} approved task(s) since last checkpoint). Prepare visual/artifact evidence and publish a milestone checkpoint.`,
          {
            data: {
              project_id: projectId,
              approved_task_count: approvedSinceLast.length,
              approved_task_ids: approvedSinceLast.map((t) => t.task_id),
              target_interval_hours: targetHours,
              hours_since_last: listRes.hours_since_last,
            },
          },
        );
        remindedProjects.push(projectId);
      } catch {
        // Non-fatal per-project sweep error
      }
    }

    return remindedProjects;
  }

  private handleBoardEventForForeman(evt: BoardEvent): void {
    // Track board activity for any worker that posted the event
    if (evt.actor_id.startsWith('worker:')) {
      const actorWid = evt.actor_id.slice('worker:'.length);
      const actorRt = this.workers.get(actorWid);
      if (actorRt && actorRt.record.tenantId === evt.tenant_id) {
        this.touchWorkerActivity(actorRt);
      }
    }

    const shouldWake =
      evt.type === 'task.submitted' ||
      evt.type === 'note' ||
      evt.type === 'task.lease_expired' ||
      evt.type === 'system.worker_unreachable' ||
      evt.type === 'system.spot_interruption' ||
      evt.type === 'system.budget_warning' ||
      evt.type === 'system.budget_exceeded' ||
      evt.type === 'system.ttl_warning' ||
      evt.type === 'system.milestone_due';
    if (!shouldWake) return;

    const summary = `[seq #${evt.seq} ${evt.type} by ${evt.actor_id}] ${evt.message ?? ''}`.trim();
    for (const rt of this.workers.values()) {
      if (rt.record.tenantId !== evt.tenant_id) continue;
      if ((rt.record.role ?? 'worker') !== 'foreman') continue;
      if (rt.record.state !== 'running') continue;
      const wProject = rt.record.projectId ?? rt.record.project_id;
      if (wProject !== evt.project_id) continue;
      // Never wake a Foreman on its own board notes or its own Spot eviction!
      if (evt.type === 'note' && evt.actor_id === `worker:${rt.record.workerId}`) {
        continue;
      }
      if (
        evt.type === 'system.spot_interruption' &&
        evt.data?.worker_id === rt.record.workerId
      ) {
        continue;
      }
      this.scheduleForemanWakeup(rt.record.workerId, summary);
    }
  }

  private notifyProjectForemanWorkerIdle(workerRt: WorkerRuntime): void {
    if ((workerRt.record.role ?? 'worker') === 'foreman') return;
    if ((workerRt.record.promptQueue?.length ?? 0) > 0) return;
    const projectId = workerRt.record.project_id ?? workerRt.record.projectId;
    if (!projectId) return;

    const summary = `[worker_idle ${workerRt.record.workerId}] Finished turn (${workerRt.lastTurnStatus ?? 'completed'}) with empty queue`;
    for (const rt of this.workers.values()) {
      if (rt.record.tenantId !== workerRt.record.tenantId) continue;
      if ((rt.record.role ?? 'worker') !== 'foreman') continue;
      if (rt.record.state !== 'running') continue;
      const wProject = rt.record.projectId ?? rt.record.project_id;
      if (wProject !== projectId) continue;
      this.scheduleForemanWakeup(rt.record.workerId, summary);
    }
  }

  private scheduleForemanWakeup(foremanWorkerId: string, reason: string): void {
    const existing = this.pendingForemanWakeups.get(foremanWorkerId);
    if (existing) {
      if (!existing.reasons.includes(reason)) {
        existing.reasons.push(reason);
      }
      return;
    }
    const reasons = [reason];
    const timer = setTimeout(() => {
      this.pendingForemanWakeups.delete(foremanWorkerId);
      void this.flushForemanWakeup(foremanWorkerId, reasons).catch(
        () => undefined,
      );
    }, this.foremanWakeupDebounceMs);
    timer.unref?.();
    this.pendingForemanWakeups.set(foremanWorkerId, { reasons, timer });
  }

  private async flushForemanWakeup(
    foremanWorkerId: string,
    reasons: string[],
  ): Promise<void> {
    const rt = this.workers.get(foremanWorkerId);
    if (!rt || rt.record.state !== 'running') return;
    if ((rt.record.role ?? 'worker') !== 'foreman') return;

    const bulletLines = reasons.slice(0, 12).map((r) => `- ${r}`).join('\n');
    const wakeupPrompt = `${FOREMAN_WAKEUP_PROMPT_PREFIX} New project activity:\n${bulletLines}\nInspect \`exorig board state\` / \`exorig board read\` and take action.`;

    if (rt.activeTurn) {
      // Queue at most 1 deduplicated wakeup when Foreman is currently mid-turn
      const queue = rt.record.promptQueue ?? [];
      const existingIdx = queue.findIndex((item) =>
        item.prompt.startsWith(FOREMAN_WAKEUP_PROMPT_PREFIX),
      );
      const nowIso = new Date().toISOString();
      if (existingIdx >= 0) {
        queue[existingIdx] = {
          ...queue[existingIdx],
          prompt: `${queue[existingIdx].prompt}\n${bulletLines}`.slice(0, 4000),
          queuedAt: nowIso,
          queued_at: nowIso,
        };
      } else {
        queue.push({
          id: `wake-${crypto.randomBytes(4).toString('hex')}`,
          prompt: wakeupPrompt,
          queuedAt: nowIso,
          queued_at: nowIso,
        });
      }
      rt.record.promptQueue = queue;
      rt.record.prompt_queue = queue;
      await this.persistWorker(rt).catch(() => undefined);
      this.emitWorkerEvent(rt, 'queue_updated', {
        queue_depth: queue.length,
      });
      return;
    }

    if (rt.client?.isConnected && rt.record.acpSessionId) {
      await this.promptWorker(
        rt.record.tenantId,
        rt.record.workerId,
        wakeupPrompt,
      ).catch(() => undefined);
    }
  }

  listWorkers(tenantId: string, projectId?: string): WorkerRecord[] {
    const result: WorkerRecord[] = [];
    for (const rt of this.workers.values()) {
      if (rt.record.tenantId !== tenantId) continue;
      if (projectId && rt.record.projectId !== projectId) continue;
      result.push(this.toLivePublicWorkerRecord(rt));
    }
    return result;
  }

  listPendingApprovals(tenantId: string, projectId?: string): PendingApproval[] {
    const result: PendingApproval[] = [];
    for (const rt of this.workers.values()) {
      if (rt.record.tenantId !== tenantId) continue;
      if (projectId && rt.record.projectId !== projectId) continue;
      for (const approval of rt.record.pendingApprovals) {
        result.push(structuredClone(approval));
      }
    }
    return result;
  }

  countActiveWorkersByCredential(tenantId: string): Map<string, number> {
    const counts = new Map<string, number>();
    for (const rt of this.workers.values()) {
      if (rt.record.tenantId !== tenantId) continue;
      if (rt.record.state === 'stopped') continue;
      const cid = rt.record.credential_id ?? rt.record.credentialId;
      if (!cid) continue;
      counts.set(cid, (counts.get(cid) ?? 0) + 1);
    }
    return counts;
  }

  /**
   * Counts all active (non-idle, non-stopped) workers for a tenant.
   */
  countActiveWorkers(tenantId: string): number {
    let count = 0;
    for (const rt of this.workers.values()) {
      if (rt.record.tenantId !== tenantId) continue;
      if (
        rt.record.state === 'booting' ||
        rt.record.state === 'provisioning' ||
        rt.record.state === 'restoring' ||
        rt.record.state === 'running' ||
        rt.record.state === 'awaiting_approval' ||
        rt.record.state === 'snapshotting'
      ) {
        count += 1;
      }
    }
    return count;
  }

  /**
   * Computes live un-flushed USD accrued since `lastMeteredAtMs` across active
   * Modal AND AWS EC2 workers for `tenantId` so status/tenant endpoints report
   * real-time spend even before the 60s billing flush runs.
   */
  getPendingModalCostUsd(tenantId: string, nowMs = Date.now()): number {
    return this.getPendingComputeCostUsd(tenantId, nowMs);
  }

  getPendingComputeCostUsd(tenantId: string, nowMs = Date.now()): number {
    let total = 0;
    for (const rt of this.workers.values()) {
      if (rt.record.tenantId !== tenantId) continue;
      if (
        rt.record.state !== 'running' &&
        rt.record.state !== 'awaiting_approval' &&
        rt.record.state !== 'snapshotting' &&
        rt.record.state !== 'booting'
      ) {
        continue;
      }
      const provider = rt.record.actualProvider ?? rt.record.actual_provider;
      if (!isMeteredCloudProvider(provider)) continue;
      if (!rt.lastMeteredAtMs) continue;
      const elapsedMs = Math.max(0, nowMs - rt.lastMeteredAtMs);
      if (elapsedMs <= 0) continue;
      const hourlyRate = workerHourlyRateUsd(rt.record.machineSpec, provider);
      total += hourlyRate * (elapsedMs / 3_600_000);
    }
    return Number(total.toFixed(6));
  }

  /**
   * Internal-only lookup used by ControlPlaneServer to mint a short-lived
   * opaque desktop proxy ticket for a running virtual-gui / Windows worker.
   */
  getDesktopTarget(
    tenantId: string,
    workerId: string,
  ): {
    machineId: string;
    privateIp: string;
    username: string;
    password: string;
  } {
    const rt = this.requireWorker(tenantId, workerId);
    if (rt.record.state !== 'running') {
      throw new Error(
        `Worker "${workerId}" must be running to open a desktop session (current: ${rt.record.state})`,
      );
    }
    if (
      rt.record.machineSpec.display !== 'virtual-gui' &&
      rt.record.machineSpec.os !== 'windows'
    ) {
      throw new Error(
        `Worker "${workerId}" is headless and does not expose an interactive desktop session`,
      );
    }
    if (!rt.record.machineId || !rt.privateIp) {
      throw new Error(
        `Worker "${workerId}" does not have an active private VPC desktop endpoint`,
      );
    }
    return {
      machineId: rt.record.machineId,
      privateIp: rt.privateIp,
      username: rt.desktopUser ?? 'Administrator',
      password: rt.desktopPassword ?? '',
    };
  }

  getWorker(tenantId: string, workerId: string): WorkerRecord | undefined {
    const rt = this.workers.get(workerId);
    if (!rt || rt.record.tenantId !== tenantId) return undefined;
    return this.toLivePublicWorkerRecord(rt);
  }

  getInjectedHandoff(
    tenantId: string,
    workerId: string,
  ): HandoffDocument | undefined {
    const rt = this.requireWorker(tenantId, workerId);
    return rt.injectedHandoff ? structuredClone(rt.injectedHandoff) : undefined;
  }

  validateMachineSpec(spec: MachineSpec): void {
    try {
      if (this.machineProvider.validateSpec) {
        this.machineProvider.validateSpec(spec);
        return;
      }
      if (this.machineProvider.previewRoute) {
        this.machineProvider.previewRoute(spec);
      } else if (this.machineProvider.decideRoute) {
        this.machineProvider.decideRoute(spec);
      }
    } catch (err) {
      if (err instanceof GpuAmiNotConfiguredError) {
        throw err;
      }
    }
  }

  async createWorker(input: CreateWorkerInput): Promise<WorkerRecord> {
    // Validate adapter profile
    this.adapterRegistry.get(input.agentProfile);
    // Validate machine spec upfront (fail loud on unconfigured Linux GPU AMI before creating record or returning 202)
    this.validateMachineSpec(input.machineSpec);
    // Enforce project round budget cap upfront before creating worker or returning 202
    if (this.boardService && input.projectId) {
      await this.boardService.assertRoundCanSpend(
        input.tenantId,
        input.projectId,
        input.round,
        0,
      );
    }

    const workerId =
      input.workerId ?? `wrk-${crypto.randomBytes(6).toString('hex')}`;
    if (this.workers.has(workerId)) {
      throw new Error(`Worker "${workerId}" already exists`);
    }

    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const initialDeadlineIso = new Date(
      nowMs + Math.max(1, input.machineSpec.ttlMaxMinutes || 240) * 60_000,
    ).toISOString();
    const trimmedModel = input.model?.trim() || undefined;
    const trimmedEffort = input.effort?.trim() || undefined;
    const trimmedAutoPushBranch = input.autoPushBranch?.trim() || undefined;
    const resolvedAutoPushCommittedOnly =
      input.autoPushCommittedOnly !== undefined
        ? Boolean(input.autoPushCommittedOnly)
        : trimmedAutoPushBranch
          ? true
          : undefined;
    const resolvedAutoPushCreatePr =
      input.autoPushCreatePr !== undefined
        ? Boolean(input.autoPushCreatePr)
        : trimmedAutoPushBranch
          ? false
          : undefined;
    const resolvedAutoPushInterval =
      input.autoPushIntervalMinutes !== undefined &&
      Number.isFinite(input.autoPushIntervalMinutes)
        ? Math.max(0, Math.round(input.autoPushIntervalMinutes))
        : trimmedAutoPushBranch
          ? DEFAULT_AUTO_PUSH_INTERVAL_MINUTES
          : undefined;
    const trimmedAutoCollectDir =
      input.autoCollectArtifactsDir?.trim() || undefined;
    const plannedRoute = this.resolvePlannedProvider(input.machineSpec);
    const record: WorkerRecord = {
      workerId,
      tenantId: input.tenantId,
      ...(input.projectId
        ? { projectId: input.projectId, project_id: input.projectId }
        : {}),
      ...(input.role ? { role: input.role } : {}),
      ...(typeof input.round === 'number' &&
      Number.isInteger(input.round) &&
      input.round > 0
        ? { round: input.round }
        : {}),
      ...(input.credentialId
        ? {
            credentialId: input.credentialId,
            credential_id: input.credentialId,
            credential_label: input.credentialLabel,
          }
        : {}),
      ...(plannedRoute?.target
        ? {
            actualProvider: plannedRoute.target,
            actual_provider: plannedRoute.target,
          }
        : {}),
      ...(plannedRoute?.reason
        ? {
            routingReason: plannedRoute.reason,
            routing_reason: plannedRoute.reason,
          }
        : {}),
      agentProfile: input.agentProfile,
      ...(trimmedModel ? { model: trimmedModel } : {}),
      ...(trimmedEffort ? { effort: trimmedEffort } : {}),
      ...(trimmedAutoPushBranch
        ? {
            autoPushBranch: trimmedAutoPushBranch,
            auto_push_branch: trimmedAutoPushBranch,
          }
        : {}),
      ...(resolvedAutoPushCommittedOnly !== undefined
        ? {
            autoPushCommittedOnly: resolvedAutoPushCommittedOnly,
            auto_push_committed_only: resolvedAutoPushCommittedOnly,
          }
        : {}),
      ...(resolvedAutoPushCreatePr !== undefined
        ? {
            autoPushCreatePr: resolvedAutoPushCreatePr,
            auto_push_create_pr: resolvedAutoPushCreatePr,
          }
        : {}),
      ...(resolvedAutoPushInterval !== undefined
        ? {
            autoPushIntervalMinutes: resolvedAutoPushInterval,
            auto_push_interval_minutes: resolvedAutoPushInterval,
          }
        : {}),
      ...(trimmedAutoCollectDir
        ? {
            autoCollectArtifactsDir: trimmedAutoCollectDir,
            auto_collect_artifacts_dir: trimmedAutoCollectDir,
          }
        : {}),
      promptQueue: [],
      prompt_queue: [],
      machineSpec: { ...input.machineSpec },
      state: 'idle',
      latestSnapshotSeq: 0,
      snapshotSeq: 0,
      snapshot_seq: 0,
      pendingApprovals: [],
      deadlineAt: initialDeadlineIso,
      deadline_at: initialDeadlineIso,
      lastActivityAt: now,
      last_activity_at: now,
      objective: input.objective,
      createdAt: now,
      updatedAt: now,
    };

    const defaultWorkerCwd =
      input.machineSpec.os === 'windows' ? 'C:\\workspace' : this.defaultCwd;
    const boardToken = input.projectId
      ? `exb_${crypto.randomBytes(16).toString('hex')}`
      : undefined;
    const rt: WorkerRuntime = {
      record,
      cwd: input.cwd ?? defaultWorkerCwd,
      explicitCwd: Boolean(input.cwd),
      mcpServers: input.mcpServers ?? [],
      vcsRevision: input.vcsRevision ?? 'rev-initial',
      activeLeases: [...(input.activeLeases ?? [])],
      completedSteps: [],
      artifactUrls: [],
      pendingDeferreds: new Map(),
      sidecarAuthToken: input.sidecarAuthToken ?? this.sidecarAuthToken,
      ...(boardToken ? { boardToken } : {}),
      logs: [],
      lastLogSeq: 0,
      lastSidecarEventIndex: 0,
      lastActivityAtMs: nowMs,
      autoRestartTimestampsMs: [],
    };
    this.workers.set(workerId, rt);
    if (boardToken && input.projectId) {
      this.boardTokens.set(boardToken, {
        tenantId: input.tenantId,
        projectId: input.projectId,
        workerId,
        role: input.role ?? 'worker',
      });
    }

    if (input.async) {
      this.setBootPhase(rt, 'provisioning_machine');
      this.transition(rt, 'booting', 'async_spawn_accepted');
      await this.persistWorker(rt);

      void this.bootAndAttachSession(rt, {
        spawnNewMachine: true,
        dispatchInitialObjective: true,
        keepBootingState: true,
      }).catch(() => undefined);

      return this.toLivePublicWorkerRecord(rt);
    }

    await this.persistWorker(rt);
    await this.bootAndAttachSession(rt, {
      spawnNewMachine: true,
      dispatchInitialObjective: true,
    });
    return this.toLivePublicWorkerRecord(rt);
  }

  async resumeWorker(input: ResumeWorkerInput): Promise<WorkerRecord> {
    const rt = this.requireWorker(input.tenantId, input.workerId);
    if (
      rt.record.state !== 'stopped' &&
      rt.record.state !== 'idle' &&
      rt.record.state !== 'awaiting_approval' &&
      rt.record.state !== 'unreachable'
    ) {
      throw new Error(
        `Worker "${input.workerId}" cannot be resumed from state "${rt.record.state}"`,
      );
    }
    rt.consecutiveHealthFailures = 0;

    const agentSwitched = Boolean(
      input.agentProfile && input.agentProfile !== rt.record.agentProfile,
    );
    if (input.agentProfile) {
      this.adapterRegistry.get(input.agentProfile);
      rt.record.agentProfile = input.agentProfile;
    }
    if (agentSwitched) {
      // Clear stale native/ACP session ID so new agent starts a fresh session while keeping /workspace intact
      rt.record.acpSessionId = undefined;
      if (input.credentialId === undefined) {
        if (this.selectFailoverCredential) {
          const selected = await this.selectFailoverCredential(
            rt.record.tenantId,
            rt.record.agentProfile,
            [],
          );
          if (selected) {
            rt.record.credentialId = selected.credential_id;
            rt.record.credential_id = selected.credential_id;
            rt.record.credential_label = selected.label;
          } else {
            rt.record.credentialId = undefined;
            rt.record.credential_id = undefined;
            rt.record.credential_label = undefined;
          }
        } else {
          rt.record.credentialId = undefined;
          rt.record.credential_id = undefined;
          rt.record.credential_label = undefined;
        }
      }
    }
    if (input.credentialId !== undefined) {
      const cid = input.credentialId.trim();
      if (cid) {
        rt.record.credentialId = cid;
        rt.record.credential_id = cid;
        rt.record.credential_label = input.credentialLabel;
      } else {
        rt.record.credentialId = undefined;
        rt.record.credential_id = undefined;
        rt.record.credential_label = undefined;
      }
    }
    if (input.model !== undefined) {
      rt.record.model = input.model.trim() || undefined;
    }
    if (input.effort !== undefined) {
      rt.record.effort = input.effort.trim() || undefined;
    }
    if (input.autoPushBranch !== undefined) {
      const b = input.autoPushBranch.trim() || undefined;
      rt.record.autoPushBranch = b;
      rt.record.auto_push_branch = b;
    }
    if (input.autoPushCommittedOnly !== undefined) {
      rt.record.autoPushCommittedOnly = Boolean(input.autoPushCommittedOnly);
      rt.record.auto_push_committed_only = Boolean(input.autoPushCommittedOnly);
    } else if (
      (rt.record.autoPushBranch ?? rt.record.auto_push_branch) &&
      rt.record.autoPushCommittedOnly === undefined
    ) {
      rt.record.autoPushCommittedOnly = true;
      rt.record.auto_push_committed_only = true;
    }
    if (input.autoPushCreatePr !== undefined) {
      rt.record.autoPushCreatePr = Boolean(input.autoPushCreatePr);
      rt.record.auto_push_create_pr = Boolean(input.autoPushCreatePr);
    } else if (
      (rt.record.autoPushBranch ?? rt.record.auto_push_branch) &&
      rt.record.autoPushCreatePr === undefined
    ) {
      rt.record.autoPushCreatePr = false;
      rt.record.auto_push_create_pr = false;
    }
    if (
      input.autoPushIntervalMinutes !== undefined &&
      Number.isFinite(input.autoPushIntervalMinutes)
    ) {
      const interval = Math.max(0, Math.round(input.autoPushIntervalMinutes));
      rt.record.autoPushIntervalMinutes = interval;
      rt.record.auto_push_interval_minutes = interval;
    } else if (
      (rt.record.autoPushBranch ?? rt.record.auto_push_branch) &&
      rt.record.autoPushIntervalMinutes === undefined
    ) {
      rt.record.autoPushIntervalMinutes = DEFAULT_AUTO_PUSH_INTERVAL_MINUTES;
      rt.record.auto_push_interval_minutes = DEFAULT_AUTO_PUSH_INTERVAL_MINUTES;
    }
    if (input.autoCollectArtifactsDir !== undefined) {
      const dir = input.autoCollectArtifactsDir.trim() || undefined;
      rt.record.autoCollectArtifactsDir = dir;
      rt.record.auto_collect_artifacts_dir = dir;
    }
    // Resume on a fresh or restarted machine
    const nextMachineSpec = input.machineSpec
      ? { ...input.machineSpec }
      : rt.record.machineSpec;
    const spawnNew = !rt.record.machineId || Boolean(input.machineSpec);
    if (spawnNew) {
      this.validateMachineSpec(nextMachineSpec);
    }
    if (input.machineSpec) {
      rt.record.machineSpec = nextMachineSpec;
    }
    if (input.cwd) {
      rt.cwd = input.cwd;
    }
    if (input.mcpServers) {
      rt.mcpServers = input.mcpServers;
    }
    if (input.sidecarAuthToken) {
      rt.sidecarAuthToken = input.sidecarAuthToken;
    }

    const refreshedDeadlineIso = new Date(
      Date.now() +
        Math.max(1, rt.record.machineSpec.ttlMaxMinutes || 240) * 60_000,
    ).toISOString();
    rt.record.deadlineAt = refreshedDeadlineIso;
    rt.record.deadline_at = refreshedDeadlineIso;
    rt.record.ttlWarningSentAt = undefined;
    rt.record.ttl_warning_sent_at = undefined;

    if (input.async) {
      rt.record.errorMessage = undefined;
      rt.record.error_message = undefined;
      this.setBootPhase(rt, 'provisioning_machine');
      this.transition(rt, 'booting', 'async_resume_accepted');
      await this.persistWorker(rt);

      void this.bootAndAttachSession(rt, {
        spawnNewMachine: spawnNew,
        keepBootingState: true,
      }).catch(() => undefined);

      return this.toLivePublicWorkerRecord(rt);
    }

    await this.bootAndAttachSession(rt, { spawnNewMachine: spawnNew });
    return this.toLivePublicWorkerRecord(rt);
  }

  async promptWorker(
    tenantId: string,
    workerId: string,
    text: string,
    opts?: { model?: string; effort?: string },
  ): Promise<AcpSessionPromptResult> {
    const rt = this.requireWorker(tenantId, workerId);
    if (rt.record.state !== 'running') {
      throw new Error(
        `Worker "${workerId}" must be in "running" state to accept prompts (current: ${rt.record.state})`,
      );
    }
    if (!rt.client?.isConnected && rt.sidecarHttpUrl) {
      await this.reconnectWorkerAcp(rt).catch(() => false);
    }
    if (!rt.client || !rt.record.acpSessionId) {
      throw new Error(`Worker "${workerId}" does not have an active ACP session`);
    }

    rt.activeTurn = true;
    rt.activePrompt = this.buildActivePromptState(text);
    rt.lastDispatchedPrompt = text;
    this.touchWorkerActivity(rt);
    this.emitWorkerEvent(rt, 'turn_started', {
      prompt_preview: rt.activePrompt.preview,
    });
    try {
      const res = await this.executePromptWithRateLimitFailover(rt, text, opts);
      const failedTurn =
        res.stopReason === 'error' ||
        (typeof res.exitCode === 'number' && res.exitCode !== 0);
      const cancelledTurn = res.stopReason === 'cancelled';

      rt.lastTurnStatus = cancelledTurn
        ? 'interrupted'
        : failedTurn
          ? 'failed'
          : 'completed';
      rt.lastResultSummary = this.extractPromptSummary(res, text);

      rt.completedSteps.push(`prompt:${text.slice(0, 80)} (${res.stopReason})`);
      await this.captureSnapshot(rt, 'turn_completed');
      await this.maybeAutoPushAfterTurn(rt, res);
      await this.maybeAutoCollectArtifactsAfterTurn(rt, res);
      rt.activeTurn = false;
      rt.activePrompt = undefined;
      this.emitWorkerEvent(
        rt,
        cancelledTurn
          ? 'turn_interrupted'
          : failedTurn
            ? 'turn_failed'
            : 'turn_completed',
        {
          stop_reason: res.stopReason,
          summary: rt.lastResultSummary,
        },
      );
      if (!cancelledTurn) {
        this.notifyProjectForemanWorkerIdle(rt);
      }
      return res;
    } catch (err) {
      rt.lastTurnStatus = 'failed';
      rt.lastResultSummary = err instanceof Error ? err.message : String(err);
      const probe = await this.probeSidecarSession(rt);
      if (probe.reachable && !isRateLimitError(err)) {
        rt.client = undefined;
        this.emit('worker_reconnecting', {
          workerId: rt.record.workerId,
          tenantId: rt.record.tenantId,
          sessionId: rt.record.acpSessionId,
          sessionRunning: probe.sessionRunning,
          reason: 'mid_turn_prompt_disconnect',
          timestamp: new Date().toISOString(),
        });
        void this.reconnectWorkerAcp(rt).catch(() => undefined);
      }
      this.emitWorkerEvent(rt, 'turn_failed', {
        error: rt.lastResultSummary,
      });
      throw err;
    } finally {
      rt.activeTurn = false;
      rt.activePrompt = undefined;
      if (
        rt.record.state === 'running' &&
        (rt.record.promptQueue?.length ?? 0) > 0 &&
        !rt.drainingQueue
      ) {
        void this.drainPromptQueue(rt);
      }
    }
  }

  async interruptWorker(
    tenantId: string,
    workerId: string,
  ): Promise<WorkerInterruptResult> {
    const rt = this.requireWorker(tenantId, workerId);
    let interrupted = Boolean(rt.activeTurn);

    if (rt.sidecarHttpUrl && rt.record.acpSessionId) {
      try {
        const res = await this.fetchFn(
          `${rt.sidecarHttpUrl.replace(/\/+$/, '')}/sessions/${encodeURIComponent(rt.record.acpSessionId)}/cancel`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(rt.sidecarAuthToken
                ? { Authorization: `Bearer ${rt.sidecarAuthToken}` }
                : {}),
            },
            body: '{}',
            signal: AbortSignal.timeout(5_000),
          },
        );
        if (res.ok) {
          const data = (await res.json().catch(() => ({}))) as {
            cancelled?: boolean;
          };
          if (data.cancelled) {
            interrupted = true;
          }
        }
      } catch {
        // Fallback to ACP WS notification below
      }
    }

    if (rt.client?.isConnected && rt.record.acpSessionId) {
      await rt.client
        .sessionCancel(rt.record.acpSessionId)
        .catch(() => undefined);
    }

    rt.activeTurn = false;
    rt.activePrompt = undefined;
    rt.lastTurnStatus = 'interrupted';
    rt.lastResultSummary = 'Turn interrupted by user';
    rt.record.updatedAt = new Date().toISOString();
    this.appendLog(rt, 'hub', 'info', 'Turn interrupted by user');
    await this.persistWorker(rt).catch(() => undefined);
    this.emitWorkerEvent(rt, 'turn_interrupted', { interrupted });

    return {
      worker_id: workerId,
      interrupted,
      active_turn: false,
      queue_depth: rt.record.promptQueue?.length ?? 0,
    };
  }

  async steerWorker(
    tenantId: string,
    workerId: string,
    input: WorkerSteerInput,
  ): Promise<WorkerSteerResult> {
    const rt = this.requireWorker(tenantId, workerId);
    if (rt.record.state !== 'running') {
      throw new Error(
        `Worker "${workerId}" must be in "running" state to steer (current: ${rt.record.state})`,
      );
    }
    const text = (input.prompt ?? '').trim();
    if (!text) {
      throw new Error('prompt is required to steer worker');
    }

    let interruptedPrevious = false;
    const preProbe = rt.sidecarHttpUrl
      ? await this.probeSidecarSession(rt)
      : { reachable: false, sessionRunning: false };

    if (rt.activeTurn || preProbe.sessionRunning) {
      const cancelRes = await this.interruptWorker(tenantId, workerId);
      interruptedPrevious = cancelRes.interrupted || preProbe.sessionRunning;

      // Wait up to 5s for interrupted sidecar subprocess to wind down cleanly
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        if (!rt.sidecarHttpUrl) break;
        const p = await this.probeSidecarSession(rt);
        if (!p.sessionRunning) break;
        await new Promise((r) => setTimeout(r, 50));
      }
    }

    const postProbe = rt.sidecarHttpUrl
      ? await this.probeSidecarSession(rt)
      : { reachable: false, sessionRunning: false };

    // If still winding down or queue drainer holds lock, insert at head (index 0) so it runs NEXT!
    if (rt.activeTurn || rt.drainingQueue || postProbe.sessionRunning) {
      const nowIso = new Date().toISOString();
      const model = input.model?.trim() || undefined;
      const effort = input.effort?.trim() || undefined;
      const queue = rt.record.promptQueue ?? [];
      queue.unshift({
        id: `q-${crypto.randomBytes(4).toString('hex')}`,
        prompt: text,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        queuedAt: nowIso,
        queued_at: nowIso,
      });
      rt.record.promptQueue = queue;
      rt.record.prompt_queue = queue;
      rt.record.updatedAt = nowIso;
      this.appendLog(
        rt,
        'hub',
        'info',
        `Steer queued at head (index 0): ${text.slice(0, 80)}`,
      );
      await this.persistWorker(rt).catch(() => undefined);
      this.emitWorkerEvent(rt, 'queue_updated', {
        queue_depth: queue.length,
        action: 'steer_queued_next',
      });
      return {
        worker_id: workerId,
        steered: true,
        mode: 'queued_next',
        interrupted_previous: interruptedPrevious,
        queue_depth: queue.length,
        queue: structuredClone(queue),
      };
    }

    const result = await this.promptWorker(tenantId, workerId, text, {
      model: input.model,
      effort: input.effort,
    });
    return {
      worker_id: workerId,
      steered: true,
      mode: 'immediate',
      interrupted_previous: interruptedPrevious,
      queue_depth: rt.record.promptQueue?.length ?? 0,
      result,
    };
  }

  async waitForWorker(
    tenantId: string,
    workerId: string,
    opts?: { timeoutSec?: number; includeQueue?: boolean },
  ): Promise<WorkerWaitResult> {
    const rt = this.requireWorker(tenantId, workerId);
    const rawSec = opts?.timeoutSec ?? 45;
    const timeoutSec = Math.min(
      55,
      Math.max(1, Number.isFinite(rawSec) ? rawSec : 45),
    );
    const includeQueue = Boolean(opts?.includeQueue);
    const startedMs = Date.now();

    const isSatisfied = (): boolean => {
      if (
        rt.record.state === 'stopped' ||
        rt.record.state === 'unreachable' ||
        rt.record.state === 'awaiting_approval'
      ) {
        return true;
      }
      if (rt.record.state === 'booting' || rt.record.state === 'provisioning') {
        return false;
      }
      if (rt.activeTurn) return false;
      if (
        includeQueue &&
        ((rt.record.promptQueue?.length ?? 0) > 0 || rt.drainingQueue)
      ) {
        return false;
      }
      return true;
    };

    const buildResult = (timedOut: boolean): WorkerWaitResult => ({
      worker_id: workerId,
      state: rt.record.state,
      active_turn: Boolean(rt.activeTurn),
      queue_depth: rt.record.promptQueue?.length ?? 0,
      timed_out: timedOut,
      last_turn_status: rt.lastTurnStatus ?? 'idle',
      last_result_summary: rt.lastResultSummary ?? '',
      ...(rt.record.lastPushedBranch
        ? { last_pushed_branch: rt.record.lastPushedBranch }
        : {}),
      ...(rt.record.lastPrUrl ? { last_pr_url: rt.record.lastPrUrl } : {}),
      elapsed_ms: Math.max(0, Date.now() - startedMs),
    });

    if (isSatisfied()) {
      return buildResult(false);
    }

    return new Promise<WorkerWaitResult>((resolve) => {
      let settled = false;
      const finish = (timedOut: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.off('worker_event', onWorkerEvent);
        this.off('state_changed', onStateChanged);
        resolve(buildResult(timedOut));
      };

      const onWorkerEvent = (evt: WorkerLifecycleEvent) => {
        if (evt.workerId !== workerId || evt.tenantId !== tenantId) return;
        if (isSatisfied()) {
          finish(false);
        }
      };

      const onStateChanged = (evt: StateTransitionEvent) => {
        if (evt.workerId !== workerId || evt.tenantId !== tenantId) return;
        if (isSatisfied()) {
          finish(false);
        }
      };

      const timer = setTimeout(() => finish(true), timeoutSec * 1_000);
      timer.unref?.();

      this.on('worker_event', onWorkerEvent);
      this.on('state_changed', onStateChanged);

      // Re-check after subscribing in case state changed synchronously
      if (isSatisfied()) {
        finish(false);
      }
    });
  }

  async enqueuePrompts(
    tenantId: string,
    workerId: string,
    items: Array<string | QueuePromptInput>,
  ): Promise<{
    worker_id: string;
    queued: number;
    queue: QueuedPromptItem[];
  }> {
    const rt = this.requireWorker(tenantId, workerId);
    if (!Array.isArray(items) || items.length === 0) {
      throw new Error('At least one prompt is required');
    }
    const queue = rt.record.promptQueue ?? [];
    const nowIso = new Date().toISOString();
    let added = 0;

    for (const raw of items) {
      const text = (typeof raw === 'string' ? raw : raw?.prompt ?? '').trim();
      if (!text) continue;
      const model =
        typeof raw === 'object' && raw.model ? raw.model.trim() : undefined;
      const effort =
        typeof raw === 'object' && raw.effort ? raw.effort.trim() : undefined;
      queue.push({
        id: `q-${crypto.randomBytes(4).toString('hex')}`,
        prompt: text,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        queuedAt: nowIso,
        queued_at: nowIso,
      });
      added++;
    }
    if (added === 0) {
      throw new Error('At least one non-empty prompt is required');
    }

    rt.record.promptQueue = queue;
    rt.record.prompt_queue = queue;
    rt.record.updatedAt = nowIso;
    this.appendLog(
      rt,
      'hub',
      'info',
      `Queued ${added} prompt(s); pending=${queue.length}`,
    );
    await this.persistWorker(rt);
    this.emitWorkerEvent(rt, 'queue_updated', {
      queue_depth: queue.length,
      queued: added,
    });

    if (
      rt.record.state === 'running' &&
      !rt.activeTurn &&
      !rt.drainingQueue
    ) {
      void this.drainPromptQueue(rt);
    }

    return {
      worker_id: workerId,
      queued: added,
      queue: structuredClone(queue),
    };
  }

  getPromptQueue(
    tenantId: string,
    workerId: string,
  ): {
    worker_id: string;
    active_turn: boolean;
    active_prompt: ActivePromptInfo | null;
    pending: QueuedPromptItem[];
    queue: QueuedPromptItem[];
  } {
    const rt = this.requireWorker(tenantId, workerId);
    const pending = structuredClone(rt.record.promptQueue ?? []);
    const activePrompt: ActivePromptInfo | null =
      rt.activeTurn && rt.activePrompt
        ? {
            prompt: rt.activePrompt.prompt,
            preview: rt.activePrompt.preview,
            started_at: rt.activePrompt.startedAt,
            elapsed_sec: Math.max(
              0,
              Math.floor((Date.now() - rt.activePrompt.startedAtMs) / 1_000),
            ),
          }
        : null;
    return {
      worker_id: workerId,
      active_turn: Boolean(rt.activeTurn),
      active_prompt: activePrompt,
      pending,
      queue: structuredClone(pending),
    };
  }

  async clearPromptQueue(
    tenantId: string,
    workerId: string,
  ): Promise<{
    worker_id: string;
    cleared: number;
    queue: QueuedPromptItem[];
  }> {
    const rt = this.requireWorker(tenantId, workerId);
    const cleared = (rt.record.promptQueue ?? []).length;
    rt.record.promptQueue = [];
    rt.record.prompt_queue = [];
    rt.record.updatedAt = new Date().toISOString();
    this.appendLog(rt, 'hub', 'info', `Cleared ${cleared} queued prompt(s)`);
    await this.persistWorker(rt);
    this.emitWorkerEvent(rt, 'queue_updated', {
      queue_depth: 0,
      cleared,
    });
    return {
      worker_id: workerId,
      cleared,
      queue: [],
    };
  }

  private async drainPromptQueue(rt: WorkerRuntime): Promise<void> {
    if (rt.drainingQueue || rt.activeTurn) return;
    rt.drainingQueue = true;
    try {
      while (
        rt.record.state === 'running' &&
        (rt.record.promptQueue?.length ?? 0) > 0
      ) {
        if (!rt.client?.isConnected && rt.sidecarHttpUrl) {
          const ok = await this.reconnectWorkerAcp(rt).catch(() => false);
          if (!ok) break;
        }
        if (!rt.client || !rt.record.acpSessionId) break;

        // Bug A fix: PEEK head of queue before sending; NEVER drop on -32009 active-turn conflict!
        const next = rt.record.promptQueue![0];
        if (!next) break;

        rt.activeTurn = true;
        rt.activePrompt = this.buildActivePromptState(next.prompt);
        rt.lastDispatchedPrompt = next.prompt;
        this.emitWorkerEvent(rt, 'turn_started', {
          prompt_id: next.id,
          prompt_preview: rt.activePrompt.preview,
        });
        let res: AcpSessionPromptResult;
        let keepActiveTurn = false;
        try {
          res = await this.executePromptWithRateLimitFailover(rt, next.prompt, {
            model: next.model,
            effort: next.effort,
          });
        } catch (err) {
          if (isActiveTurnConflictError(err)) {
            // Sidecar reports session still has an active turn (-32009): keep prompt at head
            // and keep rt.activeTurn = true until the in-flight turn completes!
            keepActiveTurn = true;
            this.appendLog(
              rt,
              'hub',
              'info',
              `Deferred queued prompt ${next.id}: session still has an active turn (-32009); keeping at queue head`,
            );
            await this.persistWorker(rt).catch(() => undefined);
            break;
          }
          // Non-conflict error: remove attempted item from head and pause queue cleanly
          if (rt.record.promptQueue?.[0]?.id === next.id) {
            rt.record.promptQueue.shift();
            rt.record.prompt_queue = rt.record.promptQueue;
          }
          const msg = err instanceof Error ? err.message : String(err);
          rt.lastTurnStatus = 'failed';
          rt.lastResultSummary = msg;
          this.appendLog(
            rt,
            'hub',
            'error',
            `Queue paused after turn error (${next.id}): ${msg}; ${rt.record.promptQueue?.length ?? 0} prompt(s) remaining`,
          );
          await this.persistWorker(rt).catch(() => undefined);
          rt.activeTurn = false;
          rt.activePrompt = undefined;
          this.emitWorkerEvent(rt, 'turn_failed', {
            prompt_id: next.id,
            error: msg,
          });
          break;
        } finally {
          if (!keepActiveTurn) {
            rt.activeTurn = false;
            rt.activePrompt = undefined;
          }
        }

        // Turn was accepted & completed: now dequeue from head cleanly
        if (rt.record.promptQueue?.[0]?.id === next.id) {
          rt.record.promptQueue.shift();
          rt.record.prompt_queue = rt.record.promptQueue;
        }
        rt.record.updatedAt = new Date().toISOString();
        this.appendLog(
          rt,
          'hub',
          'info',
          `Completed queued prompt ${next.id}: ${next.prompt.slice(0, 80)} (${res.stopReason})`,
        );

        rt.completedSteps.push(
          `queued:${next.prompt.slice(0, 80)} (${res.stopReason})`,
        );
        await this.captureSnapshot(rt, 'turn_completed').catch(() => undefined);

        const failedTurn =
          res.stopReason === 'error' ||
          (typeof res.exitCode === 'number' && res.exitCode !== 0);
        const cancelledTurn = res.stopReason === 'cancelled';
        rt.lastTurnStatus = cancelledTurn
          ? 'interrupted'
          : failedTurn
            ? 'failed'
            : 'completed';
        rt.lastResultSummary = this.extractPromptSummary(res, next.prompt);

        if (failedTurn) {
          this.appendLog(
            rt,
            'hub',
            'error',
            `Queue paused: turn ${next.id} returned stopReason=${res.stopReason}${res.exitCode !== undefined ? ` exitCode=${res.exitCode}` : ''}; ${rt.record.promptQueue?.length ?? 0} prompt(s) remaining`,
          );
          await this.persistWorker(rt).catch(() => undefined);
          this.emitWorkerEvent(rt, 'turn_failed', {
            prompt_id: next.id,
            stop_reason: res.stopReason,
            summary: rt.lastResultSummary,
          });
          break;
        }

        await this.maybeAutoPushAfterTurn(rt, res);
        await this.maybeAutoCollectArtifactsAfterTurn(rt, res);
        this.emitWorkerEvent(
          rt,
          cancelledTurn ? 'turn_interrupted' : 'turn_completed',
          {
            prompt_id: next.id,
            stop_reason: res.stopReason,
            summary: rt.lastResultSummary,
          },
        );
        if (!cancelledTurn && (rt.record.promptQueue?.length ?? 0) === 0) {
          this.notifyProjectForemanWorkerIdle(rt);
        }
      }
    } finally {
      rt.drainingQueue = false;
      this.emitWorkerEvent(rt, 'queue_updated', {
        queue_depth: rt.record.promptQueue?.length ?? 0,
      });
    }
  }

  private async maybeAutoCollectArtifactsAfterTurn(
    rt: WorkerRuntime,
    res: AcpSessionPromptResult,
  ): Promise<void> {
    const failedTurn =
      res.stopReason === 'error' ||
      (typeof res.exitCode === 'number' && res.exitCode !== 0);
    if (failedTurn) return;
    const autoDir = (
      rt.record.autoCollectArtifactsDir ?? rt.record.auto_collect_artifacts_dir
    )?.trim();
    if (!autoDir || !rt.sidecarHttpUrl || !this.artifactService) return;

    try {
      const result = await this.pullWorkerArtifactsDir(
        rt.record.tenantId,
        rt.record.workerId,
        { dir: autoDir },
      );
      if (result.uploaded.length > 0 || result.errors.length > 0) {
        this.appendLog(
          rt,
          'hub',
          'info',
          `Auto-collected ${result.uploaded.length} artifact(s) from ${result.dir}${result.errors.length > 0 ? ` (${result.errors.length} error(s))` : ''}`,
        );
        await this.persistWorker(rt).catch(() => undefined);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.appendLog(
        rt,
        'hub',
        'info',
        `Auto-collect artifacts skipped for ${autoDir}: ${msg}`,
      );
    }
  }

  private async maybeAutoPushAfterTurn(
    rt: WorkerRuntime,
    res: AcpSessionPromptResult,
  ): Promise<void> {
    const failedTurn =
      res.stopReason === 'error' ||
      (typeof res.exitCode === 'number' && res.exitCode !== 0);
    if (failedTurn) return;
    const autoPushBranch = (
      rt.record.autoPushBranch ?? rt.record.auto_push_branch
    )?.trim();
    if (!autoPushBranch || !rt.sidecarHttpUrl) return;

    const committedOnly =
      (rt.record.autoPushCommittedOnly ??
        rt.record.auto_push_committed_only) !== false;
    const shouldCreatePr =
      Boolean(rt.record.autoPushCreatePr ?? rt.record.auto_push_create_pr) &&
      !rt.record.lastPrUrl;
    try {
      const pushResult = await this.pushWorker(
        rt.record.tenantId,
        rt.record.workerId,
        {
          branch: autoPushBranch,
          committed_only: committedOnly,
          create_pr: shouldCreatePr,
        },
      );
      this.appendLog(
        rt,
        'hub',
        'info',
        `Auto-push (${pushResult.status}) -> ${pushResult.branch}${pushResult.pr_url ? ` (${pushResult.pr_url})` : ''}`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.appendLog(rt, 'hub', 'warn', `Auto-push failed: ${msg}`);
    }
  }

  async pushWorker(
    tenantId: string,
    workerId: string,
    input: WorkerPushInput = {},
  ): Promise<WorkerPushResult> {
    const rt = this.requireWorker(tenantId, workerId);
    // Serialize concurrent pushes per worker (e.g. periodic auto-push vs manual push)
    const previous = rt.pushInFlight ?? Promise.resolve();
    const runPush = async (): Promise<WorkerPushResult> =>
      this.executePushWorkerLocked(rt, tenantId, workerId, input);
    const current = previous.catch(() => undefined).then(runPush);
    rt.pushInFlight = current.catch(() => undefined);
    return current;
  }

  private async executePushWorkerLocked(
    rt: WorkerRuntime,
    tenantId: string,
    workerId: string,
    input: WorkerPushInput = {},
  ): Promise<WorkerPushResult> {
    if (!rt.sidecarHttpUrl) {
      throw new Error(
        `Worker "${workerId}" does not have an active sidecar HTTP endpoint for git push`,
      );
    }

    const target = this.resolveWorkerPushTarget
      ? await this.resolveWorkerPushTarget(
          tenantId,
          rt.record.project_id ?? rt.record.projectId,
          { alias: input.alias, mountPath: input.mount_path },
        )
      : undefined;

    const explicitBranch = (input.branch ?? '').trim();
    const fallbackBranch =
      (rt.record.autoPushBranch ?? rt.record.auto_push_branch)?.trim() ||
      `exorig/${workerId}`;
    const includeDirty =
      input.include_dirty === true || input.committed_only === false;
    const committedOnly = !includeDirty;
    const dryRun = input.dry_run === true;
    const shouldCreatePr = input.create_pr === true;

    const objectiveSnippet = (rt.record.objective || workerId)
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 72);
    const commitMessage =
      (input.commit_message ?? '').trim() || `exorig: ${objectiveSnippet}`;

    const sidecarPayload: Record<string, unknown> = {
      ...(explicitBranch ? { branch: explicitBranch } : {}),
      fallback_branch: fallbackBranch,
      ...(target?.baseBranch ? { default_branch: target.baseBranch } : {}),
      commit_message: commitMessage,
      committed_only: committedOnly,
      include_dirty: includeDirty,
      ...(dryRun ? { dry_run: true } : {}),
    };
    const resolvedAlias = (input.alias ?? target?.alias)?.trim();
    const resolvedMount = (input.mount_path ?? target?.mountPath)?.trim();
    if (resolvedAlias) sidecarPayload.alias = resolvedAlias;
    if (resolvedMount) sidecarPayload.mount_path = resolvedMount;
    if (target?.authToken) sidecarPayload.auth_token = target.authToken;

    let pushResp: {
      status?: 'pushed' | 'no_changes' | 'dry_run';
      up_to_date?: boolean;
      branch?: string;
      target_branch?: string;
      commit_sha?: string;
      latest_commit_subject?: string;
      files_changed?: number;
      commits_to_push?: number;
      uncommitted_files_count?: number;
      include_dirty?: boolean;
      dry_run?: boolean;
      remote_url?: string;
    };
    try {
      pushResp = await this.postSidecarJsonResponse(
        rt.sidecarHttpUrl,
        '/workspace/push',
        rt.sidecarAuthToken,
        sidecarPayload,
        target?.authToken ? [target.authToken] : undefined,
      );
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      // Treat "Everything up-to-date" gracefully as clean no_changes, never a failure!
      if (/everything up-to-date/i.test(errMsg)) {
        pushResp = {
          status: 'no_changes',
          up_to_date: true,
          branch: explicitBranch || fallbackBranch,
          target_branch: explicitBranch || fallbackBranch,
          commit_sha: rt.vcsRevision,
          files_changed: 0,
          commits_to_push: 0,
          uncommitted_files_count: 0,
        };
      } else {
        if (!dryRun) {
          const failedAt = new Date().toISOString();
          rt.record.lastPushStatus = 'failed';
          rt.record.last_push_status = 'failed';
          rt.record.lastPushAt = failedAt;
          rt.record.last_push_at = failedAt;
          rt.record.lastPushError = errMsg;
          rt.record.last_push_error = errMsg;
          rt.record.updatedAt = failedAt;
          await this.persistWorker(rt).catch(() => undefined);
        }
        throw err;
      }
    }

    const pushedBranch =
      pushResp.target_branch ||
      pushResp.branch ||
      explicitBranch ||
      fallbackBranch;
    const commitSha = pushResp.commit_sha ?? '';
    const latestCommitSubject = (pushResp.latest_commit_subject ?? '')
      .replace(/\s+/g, ' ')
      .trim();
    const filesChanged = Number(pushResp.files_changed ?? 0);
    const commitsToPush = Number(
      pushResp.commits_to_push ?? (pushResp.status === 'pushed' ? 1 : 0),
    );
    const uncommittedFilesCount = Number(pushResp.uncommitted_files_count ?? 0);
    const remoteUrl = pushResp.remote_url;

    if (dryRun || pushResp.status === 'dry_run') {
      return {
        worker_id: workerId,
        status: 'dry_run',
        ...(pushResp.up_to_date ? { up_to_date: true } : {}),
        branch: pushedBranch,
        target_branch: pushedBranch,
        commit_sha: commitSha,
        ...(latestCommitSubject
          ? { latest_commit_subject: latestCommitSubject }
          : {}),
        files_changed: filesChanged,
        commits_to_push: commitsToPush,
        uncommitted_files_count: uncommittedFilesCount,
        include_dirty: includeDirty,
        create_pr: shouldCreatePr,
        dry_run: true,
        ...(remoteUrl ? { remote_url: remoteUrl } : {}),
      };
    }

    const status: 'pushed' | 'no_changes' =
      pushResp.status === 'no_changes' || pushResp.up_to_date === true
        ? 'no_changes'
        : 'pushed';
    const upToDate = status === 'no_changes' || Boolean(pushResp.up_to_date);
    const nowIso = new Date().toISOString();

    if (commitSha) {
      rt.vcsRevision = commitSha;
    }
    if (status === 'pushed') {
      rt.record.lastPushedBranch = pushedBranch;
      rt.record.last_pushed_branch = pushedBranch;
    }
    rt.record.lastPushStatus = status;
    rt.record.last_push_status = status;
    rt.record.lastPushAt = nowIso;
    rt.record.last_push_at = nowIso;
    rt.record.lastPushError = undefined;
    rt.record.last_push_error = undefined;

    rt.completedSteps.push(`push:${pushedBranch} (${status})`);
    rt.record.updatedAt = nowIso;
    await this.persistWorker(rt);

    const result: WorkerPushResult = {
      worker_id: workerId,
      status,
      ...(upToDate ? { up_to_date: true } : {}),
      branch: pushedBranch,
      target_branch: pushedBranch,
      commit_sha: commitSha,
      ...(latestCommitSubject
        ? { latest_commit_subject: latestCommitSubject }
        : {}),
      files_changed: filesChanged,
      commits_to_push: commitsToPush,
      uncommitted_files_count: uncommittedFilesCount,
      include_dirty: includeDirty,
      create_pr: shouldCreatePr,
      dry_run: false,
      ...(remoteUrl ? { remote_url: remoteUrl } : {}),
    };

    if (
      status === 'pushed' &&
      shouldCreatePr &&
      this.createPullRequest
    ) {
      const gitUrl = target?.gitUrl ?? remoteUrl;
      if (gitUrl) {
        const baseBranch =
          (input.base_branch ?? '').trim() || target?.baseBranch || 'main';
        const defaultPrTitle = latestCommitSubject
          ? `[${pushedBranch}] ${latestCommitSubject}`.slice(0, 100)
          : `[${pushedBranch}] Updates from ${workerId}`.slice(0, 100);
        const prTitle = (input.pr_title ?? '').trim() || defaultPrTitle;
        const prBody =
          (input.pr_body ?? '').trim() ||
          `Automated pull request from ExoRig worker \`${workerId}\` (${rt.record.agentProfile}).\n\nBranch: \`${pushedBranch}\`\nCommit: \`${commitSha || 'n/a'}\`${latestCommitSubject ? ` (${latestCommitSubject})` : ''}\nFiles changed: ${filesChanged}`;

        const pr = await this.createPullRequest(tenantId, {
          gitUrl,
          head: pushedBranch,
          base: baseBranch,
          title: prTitle,
          body: prBody,
          draft: true,
        });
        if (pr) {
          result.pr_url = pr.pr_url;
          result.pr_number = pr.pr_number;
          rt.record.lastPrUrl = pr.pr_url;
          rt.record.last_pr_url = pr.pr_url;
        }
      }
    }

    this.appendLog(
      rt,
      'hub',
      'info',
      `Push ${status}: branch=${pushedBranch} sha=${commitSha || 'n/a'} files=${filesChanged}${result.pr_url ? ` pr=${result.pr_url}` : ''}`,
    );
    await this.persistWorker(rt);
    this.emitWorkerEvent(rt, 'worker_pushed', {
      status,
      up_to_date: upToDate,
      branch: pushedBranch,
      commit_sha: commitSha,
      ...(result.pr_url ? { pr_url: result.pr_url } : {}),
    });

    const pushProjectId = rt.record.project_id ?? rt.record.projectId;
    if (status === 'pushed' && this.boardService && pushProjectId) {
      await this.boardService
        .emitSystemEvent(
          tenantId,
          pushProjectId,
          'system.worker_pushed',
          `Worker ${workerId} pushed ${pushedBranch} (${commitSha || 'n/a'})${result.pr_url ? ` PR: ${result.pr_url}` : ''}`,
          {
            round: rt.record.round,
            data: {
              worker_id: workerId,
              branch: pushedBranch,
              commit_sha: commitSha,
              ...(result.pr_url ? { pr_url: result.pr_url } : {}),
            },
          },
        )
        .catch(() => undefined);
    }

    return result;
  }

  /**
   * Executes `git fetch --prune` (and optional `merge` or `rebase`) inside the running
   * worker's workspace repo via Bearer-protected sidecar `POST /workspace/sync` using a
   * transient read-only GitHub token.
   */
  async syncWorker(
    tenantId: string,
    workerId: string,
    input: WorkerSyncInput = {},
  ): Promise<WorkerSyncResult> {
    const rt = this.requireWorker(tenantId, workerId);
    if (!rt.sidecarHttpUrl) {
      throw new Error(
        `Worker "${workerId}" does not have an active sidecar HTTP endpoint for git sync`,
      );
    }

    const requestedAlias = (input.repo ?? input.alias)?.trim();
    const target = this.resolveWorkerPushTarget
      ? await this.resolveWorkerPushTarget(
          tenantId,
          rt.record.project_id ?? rt.record.projectId,
          { alias: requestedAlias, mountPath: input.mount_path },
        )
      : undefined;

    const mode = input.mode ?? 'fetch';
    const resolvedRef = (input.ref ?? target?.baseBranch)?.trim();
    const sidecarPayload: Record<string, unknown> = {
      mode,
    };
    const resolvedAlias = (requestedAlias ?? target?.alias)?.trim();
    const resolvedMount = (input.mount_path ?? target?.mountPath)?.trim();
    const resolvedRemote = input.remote?.trim();
    if (resolvedAlias) {
      sidecarPayload.alias = resolvedAlias;
      sidecarPayload.repo = resolvedAlias;
    }
    if (resolvedMount) sidecarPayload.mount_path = resolvedMount;
    if (resolvedRemote) sidecarPayload.remote = resolvedRemote;
    if (resolvedRef) sidecarPayload.ref = resolvedRef;
    if (target?.authToken) sidecarPayload.auth_token = target.authToken;

    const syncResp = await this.postSidecarJsonResponse<{
      ok?: boolean;
      status?: string;
      repo_alias?: string;
      repo_dir?: string;
      branch?: string;
      fetched_ref?: string;
      head_before?: string;
      head_after?: string;
      head_sha?: string;
      remote_url?: string;
      remote_refs_updated?: boolean;
      mode?: string;
      merged?: boolean;
      rebased?: boolean;
      conflict?: boolean;
      message?: string;
    }>(
      rt.sidecarHttpUrl,
      '/workspace/sync',
      rt.sidecarAuthToken,
      sidecarPayload,
      target?.authToken ? [target.authToken] : undefined,
    );

    const headBefore = syncResp.head_before ?? syncResp.head_sha ?? '';
    const headAfter = syncResp.head_after ?? syncResp.head_sha ?? headBefore;
    const conflict = Boolean(syncResp.conflict);
    const ok = syncResp.ok !== undefined ? Boolean(syncResp.ok) : !conflict;

    const result: WorkerSyncResult = {
      ok,
      status: syncResp.status ?? (conflict ? 'conflict' : 'synced'),
      repo_alias: syncResp.repo_alias ?? resolvedAlias ?? '',
      repo_dir: syncResp.repo_dir ?? resolvedMount ?? '',
      branch: syncResp.branch ?? '',
      fetched_ref: syncResp.fetched_ref ?? (resolvedRef ? `origin/${resolvedRef}` : 'origin/main'),
      head_before: headBefore,
      head_after: headAfter,
      head_sha: headAfter,
      remote_url: syncResp.remote_url ?? '',
      remote_refs_updated: syncResp.remote_refs_updated ?? true,
      mode: syncResp.mode ?? mode,
      merged: Boolean(syncResp.merged),
      rebased: Boolean(syncResp.rebased),
      conflict,
      message:
        syncResp.message ??
        (conflict ? 'Sync conflict detected (aborted cleanly)' : 'Workspace synced cleanly'),
    };

    this.appendLog(
      rt,
      'hub',
      conflict ? 'warn' : 'info',
      `Workspace sync (${result.mode}, ${result.status}): ${result.message}`,
    );
    await this.persistWorker(rt).catch(() => undefined);
    return result;
  }

  /**
   * Calls the running worker sidecar `POST /artifacts/upload` (Bearer-protected)
   * to stream a file under `/workspace` or `/scratch` to a presigned S3 PUT URL.
   */
  async pullWorkerArtifact(
    tenantId: string,
    workerId: string,
    opts: { path: string; uploadUrl: string; contentType?: string },
  ): Promise<{
    status: string;
    path: string;
    size_bytes: number;
    content_type: string;
  }> {
    const rt = this.requireWorker(tenantId, workerId);
    if (!rt.sidecarHttpUrl) {
      throw new Error(
        `Worker "${workerId}" does not have an active sidecar HTTP endpoint for artifact pull`,
      );
    }
    const resp = await this.postSidecarJsonResponse<{
      status?: string;
      path?: string;
      size_bytes?: number;
      content_type?: string;
    }>(
      rt.sidecarHttpUrl,
      '/artifacts/upload',
      rt.sidecarAuthToken,
      {
        path: opts.path,
        upload_url: opts.uploadUrl,
        ...(opts.contentType ? { content_type: opts.contentType } : {}),
      },
      [opts.uploadUrl],
    );
    const sizeBytes = Number(resp.size_bytes ?? 0);
    const contentType = resp.content_type || opts.contentType || 'application/octet-stream';
    this.appendLog(
      rt,
      'hub',
      'info',
      `Artifact pulled from ${opts.path} (${sizeBytes} bytes, ${contentType})`,
    );
    await this.persistWorker(rt);
    return {
      status: resp.status ?? 'uploaded',
      path: resp.path ?? opts.path,
      size_bytes: sizeBytes,
      content_type: contentType,
    };
  }

  /**
   * Lists matching files under a validated workspace/scratch directory via
   * sidecar `POST /artifacts/list-dir`, then mints presigned PUT URLs and
   * uploads each file via `POST /artifacts/upload`.
   */
  async pullWorkerArtifactsDir(
    tenantId: string,
    workerId: string,
    input: WorkerArtifactPullDirInput,
    artifactServiceOverride?: ArtifactService,
  ): Promise<WorkerArtifactPullDirResult> {
    const svc = artifactServiceOverride ?? this.artifactService;
    if (!svc) {
      throw new ArtifactError('ArtifactService is not configured', 500);
    }
    const dir = (input.dir ?? '').trim();
    if (!dir) {
      throw new ArtifactError('dir is required', 400);
    }
    if (dir.includes('\0') || dir.split(/[\\/]/).includes('..')) {
      throw new ArtifactError(
        `Invalid container directory "${dir}": path traversal is forbidden`,
        400,
      );
    }

    const rt = this.requireWorker(tenantId, workerId);
    if (!rt.sidecarHttpUrl) {
      throw new Error(
        `Worker "${workerId}" does not have an active sidecar HTTP endpoint for artifact pull`,
      );
    }

    const payload: Record<string, unknown> = { dir };
    if (Array.isArray(input.extensions) && input.extensions.length > 0) {
      payload.extensions = input.extensions
        .map((e) => e.trim())
        .filter((e) => e.length > 0);
    }
    if (
      typeof input.maxFiles === 'number' &&
      Number.isFinite(input.maxFiles) &&
      input.maxFiles > 0
    ) {
      payload.max_files = Math.min(100, Math.max(1, Math.floor(input.maxFiles)));
    }

    const listResp = await this.postSidecarJsonResponse<{
      dir?: string;
      files?: Array<{
        path?: string;
        filename?: string;
        size_bytes?: number;
        content_type?: string;
      }>;
    }>(rt.sidecarHttpUrl, '/artifacts/list-dir', rt.sidecarAuthToken, payload);

    const files = Array.isArray(listResp.files) ? listResp.files : [];
    const uploaded: WorkerArtifactUploadItem[] = [];
    const errors: Array<{ path?: string; filename?: string; error: string }> = [];

    for (const file of files) {
      const containerPath = (file.path ?? '').trim();
      if (!containerPath) continue;
      const rawName =
        (file.filename ?? '').trim() ||
        nodePath.posix.basename(containerPath.replaceAll('\\', '/'));
      const flatName = rawName
        .replaceAll('\\', '/')
        .replace(/^\/+/, '')
        .replaceAll('/', '_')
        .replace(/[^a-zA-Z0-9._-]/g, '_');
      const safeName =
        flatName.length > 0 && !flatName.startsWith('.')
          ? flatName
          : `artifact_${flatName.replace(/^\.+/, '') || 'file'}`;

      try {
        const presigned = await svc.presignUpload(
          tenantId,
          workerId,
          safeName,
          file.content_type?.trim() || undefined,
        );
        const up = await this.pullWorkerArtifact(tenantId, workerId, {
          path: containerPath,
          uploadUrl: presigned.upload_url,
          contentType: presigned.content_type,
        });
        const finalContentType = up.content_type || presigned.content_type;
        svc.recordUploadedArtifact({
          key: presigned.key,
          filename: presigned.filename,
          content_type: finalContentType,
          size_bytes: up.size_bytes,
        });
        const previewUrl = await svc.presignPreview(presigned.key);
        uploaded.push({
          key: presigned.key,
          filename: presigned.filename,
          size_bytes: up.size_bytes,
          content_type: finalContentType,
          preview_url: previewUrl,
        });
      } catch (err) {
        errors.push({
          path: containerPath,
          filename: rawName,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return {
      worker_id: workerId,
      dir: listResp.dir || dir,
      uploaded,
      errors,
    };
  }

  /**
   * Returns incremental or tailed logs for a worker (combining Hub lifecycle logs,
   * live ACP agent events, and any newly buffered sidecar `/sessions/{id}` events).
   * Works while booting/running AND after stopped.
   */
  async getWorkerLogs(
    tenantId: string,
    workerId: string,
    opts?: { since?: number; tail?: number },
  ): Promise<WorkerLogsResponse> {
    const rt = this.requireWorker(tenantId, workerId);
    const since =
      typeof opts?.since === 'number' && Number.isFinite(opts.since) && opts.since > 0
        ? Math.floor(opts.since)
        : 0;
    const tail =
      typeof opts?.tail === 'number' && Number.isFinite(opts.tail) && opts.tail > 0
        ? Math.min(MAX_WORKER_LOG_ENTRIES, Math.floor(opts.tail))
        : 200;

    const isActive =
      rt.record.state === 'booting' ||
      rt.record.state === 'provisioning' ||
      rt.record.state === 'restoring' ||
      rt.record.state === 'running' ||
      rt.record.state === 'awaiting_approval' ||
      rt.record.state === 'snapshotting';

    let sidecarRunning = rt.record.state === 'running';

    if (isActive && rt.sidecarHttpUrl && rt.record.acpSessionId) {
      const base = rt.sidecarHttpUrl.replace(/\/+$/, '');
      try {
        const res = await this.fetchFn(
          `${base}/sessions/${encodeURIComponent(rt.record.acpSessionId)}`,
          {
            method: 'GET',
            headers: rt.sidecarAuthToken
              ? { Authorization: `Bearer ${rt.sidecarAuthToken}` }
              : undefined,
            signal: AbortSignal.timeout(3_000),
          },
        );
        if (res.ok) {
          const data = (await res.json().catch(() => ({}))) as {
            running?: boolean;
            events?: unknown[];
          };
          if (typeof data.running === 'boolean') {
            sidecarRunning = data.running || rt.record.state === 'running';
          }
          if (Array.isArray(data.events)) {
            if (data.events.length < rt.lastSidecarEventIndex) {
              rt.lastSidecarEventIndex = 0;
            }
            for (let i = rt.lastSidecarEventIndex; i < data.events.length; i++) {
              const formatted = formatAcpUpdateMessage(data.events[i]);
              if (formatted) {
                this.appendLog(rt, 'agent', formatted.level, formatted.message, {
                  timestamp: formatted.timestamp,
                  replayed: formatted.replayed,
                });
              }
            }
            rt.lastSidecarEventIndex = data.events.length;
          }
        }
      } catch {
        // Sidecar poll is best-effort; never fail /logs when sidecar is booting or briefly unreachable
      }
    }

    const entries =
      since > 0
        ? rt.logs.filter((e) => e.seq > since)
        : rt.logs.slice(-tail);
    const nextSince =
      entries.length > 0
        ? entries[entries.length - 1].seq
        : Math.max(since, rt.lastLogSeq);

    return {
      worker_id: rt.record.workerId,
      state: rt.record.state,
      ...(rt.record.bootPhase ? { boot_phase: rt.record.bootPhase } : {}),
      running: sidecarRunning,
      snapshot_seq: rt.record.latestSnapshotSeq,
      ...(rt.record.lastSnapshotError
        ? { last_snapshot_error: rt.record.lastSnapshotError }
        : {}),
      next_since: nextSince,
      entries: structuredClone(entries),
    };
  }

  async resolveApproval(
    tenantId: string,
    workerId: string,
    approvalId: string,
    outcome: AcpPermissionOutcome,
  ): Promise<WorkerRecord> {
    const rt = this.requireWorker(tenantId, workerId);
    const deferred = rt.pendingDeferreds.get(approvalId);
    if (!deferred) {
      throw new Error(
        `Approval "${approvalId}" not found for worker "${workerId}"`,
      );
    }

    rt.pendingDeferreds.delete(approvalId);
    rt.record.pendingApprovals = rt.record.pendingApprovals.filter(
      (a) => a.approvalId !== approvalId,
    );
    rt.record.updatedAt = new Date().toISOString();

    const wasStoppedForCost = deferred.approval.machineStoppedForCost;

    if (wasStoppedForCost) {
      // Restart stopped GPU machine (or spawn fresh) and reconnect/restore session
      if (rt.client?.isConnected && deferred.resolve) {
        if (rt.record.machineId && this.machineProvider.start) {
          await this.machineProvider.start(rt.record.machineId);
        }
        this.transition(rt, 'running', 'approval_resolved_gpu_resumed');
        deferred.resolve({ outcome });
      } else {
        // Machine was fully disconnected when stopped; boot + restore via dual-track snapshot
        await this.bootAndAttachSession(rt, {
          spawnNewMachine: !rt.record.machineId || !this.machineProvider.start,
        });
        // Deliver decision continuation into the restored ACP session
        if (rt.client?.isConnected && rt.record.acpSessionId) {
          await rt.client.sessionPrompt({
            sessionId: rt.record.acpSessionId,
            profile: rt.record.agentProfile,
            prompt: [
              {
                type: 'text',
                text: `Approval ${approvalId} for tool "${deferred.approval.toolCall.title}" resolved: ${JSON.stringify(outcome)}`,
              },
            ],
          });
        }
      }
    } else {
      if (rt.record.state === 'awaiting_approval') {
        this.transition(rt, 'running', 'approval_resolved');
      }
      deferred.resolve?.({ outcome });
    }

    this.emit('approval_resolved', {
      type: 'approval_resolved',
      tenantId,
      workerId,
      approval: deferred.approval,
      outcome,
      timestamp: new Date().toISOString(),
    } satisfies ApprovalEvent);

    await this.persistWorker(rt);
    return this.toLivePublicWorkerRecord(rt);
  }

  private async destroyMachineGracefully(
    machineId: string,
  ): Promise<DestroyResult> {
    try {
      const res = await this.machineProvider.destroy(machineId);
      if (res && typeof res === 'object') {
        return res;
      }
      return {
        instanceState: 'terminated',
        verified: true,
        checkedVolumeIds: [],
        deletedVolumeIds: [],
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes('InvalidInstanceID.NotFound')) {
        throw err;
      }
      return {
        instanceState: 'terminated',
        verified: true,
        checkedVolumeIds: [],
        deletedVolumeIds: [],
      };
    }
  }

  private async inspectSidecarUnpushed(
    baseUrl: string,
    authToken?: string,
  ): Promise<
    | {
        branch: string;
        count: number;
        uncommitted_files_count: number;
        commits: UnpushedCommit[];
      }
    | undefined
  > {
    const cleanBase = baseUrl.replace(/\/+$/, '');
    const headers: Record<string, string> = {};
    if (authToken) {
      headers.Authorization = `Bearer ${authToken}`;
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5_000);
    timer.unref?.();
    try {
      const res = await this.fetchFn(`${cleanBase}/workspace/unpushed`, {
        method: 'GET',
        headers,
        signal: ctrl.signal,
      });
      if (!res.ok) {
        return undefined;
      }
      const data = (await res.json()) as {
        branch?: string;
        count?: number;
        uncommitted_files_count?: number;
        commits?: UnpushedCommit[];
      };
      const commits = Array.isArray(data.commits) ? data.commits : [];
      const count =
        typeof data.count === 'number' && Number.isFinite(data.count)
          ? data.count
          : commits.length;
      return {
        branch: typeof data.branch === 'string' ? data.branch : '',
        count,
        uncommitted_files_count:
          typeof data.uncommitted_files_count === 'number' &&
          Number.isFinite(data.uncommitted_files_count)
            ? data.uncommitted_files_count
            : 0,
        commits,
      };
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  async stopWorker(
    tenantId: string,
    workerId: string,
    options?: {
      destroyMachine?: boolean;
      reason?: string;
      skipSnapshot?: boolean;
      onDestroyResult?: (result: DestroyResult) => void;
    },
  ): Promise<WorkerRecord> {
    const rt = this.requireWorker(tenantId, workerId);
    if (options?.reason) {
      rt.lastStopReason = options.reason;
    }
    if (rt.record.state === 'stopped') {
      if (options?.destroyMachine && rt.record.machineId) {
        const res = await this.destroyMachineGracefully(rt.record.machineId);
        options.onDestroyResult?.(res);
        rt.record.machineId = undefined;
        rt.record.updatedAt = new Date().toISOString();
        await this.persistWorker(rt).catch(() => undefined);
      }
      return this.toLivePublicWorkerRecord(rt);
    }

    if (rt.record.state === 'booting') {
      rt.bootCancelled = true;
    }

    // Final usage accrual before tearing down compute (never let DB write errors block shutdown!)
    try {
      await this.meterWorkerUsage(rt, Date.now(), true);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.appendLog(
        rt,
        'hub',
        'warn',
        `Final usage metering failed during stop (continuing shutdown): ${errMsg}`,
      );
    }

    // Cancel any open permission deferreds cleanly
    for (const [id, deferred] of rt.pendingDeferreds.entries()) {
      deferred.resolve?.({ outcome: { outcome: 'cancelled' } });
      rt.pendingDeferreds.delete(id);
    }
    rt.record.pendingApprovals = [];

    if (
      !options?.skipSnapshot &&
      (rt.record.state === 'running' ||
        rt.record.state === 'awaiting_approval')
    ) {
      this.transition(rt, 'snapshotting', options?.reason ?? 'stop_requested');
      try {
        await this.captureSnapshot(rt, options?.reason ?? 'stop_requested');
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        rt.record.lastSnapshotSaved = false;
        rt.record.last_snapshot_saved = false;
        rt.record.lastSnapshotError = errMsg;
        rt.record.last_snapshot_error = errMsg;
        this.appendLog(
          rt,
          'hub',
          'warn',
          `Snapshot failed before stop: ${errMsg}`,
        );
        // Never allow a snapshot upload failure on a dead/unreachable sidecar to leak compute
        this.emit('snapshot_warning', {
          workerId: rt.record.workerId,
          tenantId: rt.record.tenantId,
          reason: options?.reason ?? 'stop_requested',
          error: errMsg,
          timestamp: new Date().toISOString(),
        });
      }
    }

    if (rt.client) {
      await rt.client.close();
      rt.client = undefined;
    }

    if (rt.record.machineId) {
      if (options?.destroyMachine) {
        const res = await this.destroyMachineGracefully(rt.record.machineId);
        options.onDestroyResult?.(res);
        rt.record.machineId = undefined;
      } else {
        await this.machineProvider.stop(rt.record.machineId);
        if (
          rt.record.machineSpec.pricing === 'spot' &&
          rt.record.machineSpec.os === 'linux'
        ) {
          // One-time Spot instances are terminated on stop; clear machineId so
          // subsequent resume spawns a fresh Spot machine and restores from S3 snapshot.
          rt.record.machineId = undefined;
        }
      }
    }

    this.transition(rt, 'stopped', options?.reason ?? 'stopped');
    rt.activeTurn = false;
    rt.activePrompt = undefined;
    this.appendLog(
      rt,
      'system',
      'info',
      `Worker stopped (${options?.reason ?? 'stopped'}); snapshot_seq=${rt.record.latestSnapshotSeq}, snapshot_saved=${rt.record.lastSnapshotSaved ?? true}${typeof rt.totalCostUsd === 'number' ? `, cost=$${rt.totalCostUsd.toFixed(4)}` : ''}`,
    );
    try {
      await this.persistWorker(rt);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.appendLog(
        rt,
        'hub',
        'warn',
        `Failed to persist stopped worker state (machine already stopped): ${errMsg}`,
      );
    }
    this.emitWorkerEvent(rt, 'worker_stopped', {
      reason: options?.reason ?? 'stopped',
    });
    const stopProjectId = rt.record.project_id ?? rt.record.projectId;
    if (this.boardService && stopProjectId) {
      await this.boardService
        .emitSystemEvent(
          tenantId,
          stopProjectId,
          'system.worker_stopped',
          `Worker ${workerId} stopped (${options?.reason ?? 'stopped'})`,
          {
            round: rt.record.round,
            data: {
              worker_id: workerId,
              reason: options?.reason ?? 'stopped',
            },
          },
        )
        .catch(() => undefined);
      await this.boardService
        .releaseLeasesForWorker(
          tenantId,
          stopProjectId,
          workerId,
          options?.reason ?? 'worker_stopped',
        )
        .catch(() => undefined);
    }
    return this.toLivePublicWorkerRecord(rt);
  }

  async destroyWorker(
    tenantId: string,
    workerId: string,
    options?: { force?: boolean },
  ): Promise<DestroyWorkerResult> {
    const rt = this.requireWorker(tenantId, workerId);
    const provider =
      rt.record.actualProvider ??
      rt.record.actual_provider ??
      rt.record.machineSpec?.provider;
    const force = Boolean(options?.force);

    // P2-7 Unpushed commits guard: inspect running sidecar BEFORE stopping or terminating!
    if (!force && rt.sidecarHttpUrl && rt.record.state === 'running') {
      const unpushed = await this.inspectSidecarUnpushed(
        rt.sidecarHttpUrl,
        rt.sidecarAuthToken,
      );
      if (unpushed && unpushed.count > 0) {
        throw new UnpushedCommitsError({
          worker_id: workerId,
          branch: unpushed.branch,
          count: unpushed.count,
          uncommitted_files_count: unpushed.uncommitted_files_count,
          commits: unpushed.commits,
        });
      }
    }

    let destroyResult: DestroyResult | undefined;
    await this.stopWorker(tenantId, workerId, {
      destroyMachine: true,
      reason: 'destroy_requested',
      onDestroyResult: (res) => {
        destroyResult = res;
      },
    });
    if (rt.record.machineId) {
      destroyResult = await this.destroyMachineGracefully(rt.record.machineId);
      rt.record.machineId = undefined;
    }
    if (rt.boardToken) {
      this.boardTokens.delete(rt.boardToken);
    }
    this.workers.delete(workerId);
    try {
      await this.workerStore.deleteWorker(tenantId, workerId);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      console.warn(
        `[l3-orchestrator] workerStore.deleteWorker failed for ${workerId} (machine already destroyed): ${errMsg}`,
      );
    }
    return {
      status: 'deleted',
      destroyed: true,
      workerId,
      worker_id: workerId,
      ...(provider ? { provider } : {}),
      force,
      cleanup_verified: destroyResult?.verified ?? true,
      ...(destroyResult?.instanceState
        ? { instance_state: destroyResult.instanceState }
        : {}),
      checked_volume_ids: destroyResult?.checkedVolumeIds ?? [],
      deleted_volume_ids: destroyResult?.deletedVolumeIds ?? [],
    };
  }

  async getDisplayStreamUrl(
    tenantId: string,
    workerId: string,
    options?: DisplayStreamOptions,
  ): Promise<DisplayStreamTicket> {
    const rt = this.requireWorker(tenantId, workerId);
    if (!rt.record.machineId) {
      throw new Error(`Worker "${workerId}" has no active machine`);
    }
    return this.machineProvider.getDisplayStreamUrl(
      rt.record.machineId,
      options,
    );
  }

  async gracefulStopWorkersForRoundBudget(
    tenantId: string,
    projectId: string,
    round: number,
  ): Promise<{ stoppedWorkerIds: string[] }> {
    const key = `${tenantId}::${projectId}::${round}`;
    if (this.hardStoppingRounds.has(key)) {
      return { stoppedWorkerIds: [] };
    }
    this.hardStoppingRounds.add(key);
    const stoppedWorkerIds: string[] = [];
    try {
      const targets = Array.from(this.workers.values()).filter((rt) => {
        if (rt.record.tenantId !== tenantId) return false;
        if (rt.record.state === 'stopped') return false;
        const pid = rt.record.project_id ?? rt.record.projectId;
        if (pid !== projectId) return false;
        if (rt.record.round !== undefined && rt.record.round !== round) {
          return false;
        }
        return true;
      });
      for (const rt of targets) {
        rt.lastStopReason = 'round_budget_exceeded';
        if (rt.sidecarHttpUrl && rt.record.state === 'running') {
          await this.pushWorker(tenantId, rt.record.workerId, {
            committed_only: true,
            include_dirty: false,
            create_pr: false,
          }).catch(() => undefined);
        }
        await this.stopWorker(tenantId, rt.record.workerId, {
          destroyMachine: false,
          reason: 'round_budget_exceeded',
          skipSnapshot: false,
        }).catch(() => undefined);
        stoppedWorkerIds.push(rt.record.workerId);
      }
      return { stoppedWorkerIds };
    } finally {
      this.hardStoppingRounds.delete(key);
    }
  }

  async gracefulHardStopTenant(
    tenantId: string,
    reason = 'budget_exceeded',
  ): Promise<{ tenantId: string; stoppedWorkerIds: string[] }> {
    const targets = Array.from(this.workers.values()).filter(
      (rt) => rt.record.tenantId === tenantId && rt.record.state !== 'stopped',
    );
    const stoppedWorkerIds: string[] = [];
    for (const rt of targets) {
      rt.lastStopReason = reason;
      if (rt.sidecarHttpUrl && rt.record.state === 'running') {
        await this.pushWorker(tenantId, rt.record.workerId, {
          committed_only: true,
          include_dirty: false,
          create_pr: false,
        }).catch(() => undefined);
      }
      await this.stopWorker(tenantId, rt.record.workerId, {
        destroyMachine: false,
        reason,
        skipSnapshot: false,
      }).catch(() => undefined);
      stoppedWorkerIds.push(rt.record.workerId);
    }
    return { tenantId, stoppedWorkerIds };
  }

  async emergencyStopAll(tenantId: string): Promise<{
    tenantId: string;
    stoppedWorkerIds: string[];
  }> {
    const targets = Array.from(this.workers.values()).filter(
      (rt) => rt.record.tenantId === tenantId && rt.record.state !== 'stopped',
    );
    const stoppedWorkerIds: string[] = [];
    for (const rt of targets) {
      await this.stopWorker(tenantId, rt.record.workerId, {
        destroyMachine: false,
        reason: 'emergency_stop_all',
      });
      stoppedWorkerIds.push(rt.record.workerId);
    }
    return { tenantId, stoppedWorkerIds };
  }

  private async resumeInterruptedBoot(rt: WorkerRuntime): Promise<void> {
    const machineId = rt.record.machineId;
    if (!machineId) return;

    await this.bootAndAttachSession(rt, {
      spawnNewMachine: false,
      recoverAllocatedMachine: true,
      dispatchInitialObjective:
        rt.completedSteps.length === 0 &&
        !rt.record.acpSessionId &&
        rt.record.objective.trim().length > 0,
      keepBootingState: true,
    });
  }

  private async waitForSidecarHealthFallback(
    sidecarHttpUrl: string,
    timeoutMs = 300_000,
    pollIntervalMs = 2_000,
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    const healthUrl = `${sidecarHttpUrl.replace(/\/+$/, '')}/healthz`;
    let lastError = 'no response';
    while (Date.now() <= deadline) {
      try {
        const res = await this.fetchFn(healthUrl, {
          method: 'GET',
          signal: AbortSignal.timeout(5_000),
        });
        if (res.status === 200) return;
        lastError = `HTTP ${res.status}`;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await new Promise((r) =>
        setTimeout(r, Math.min(pollIntervalMs, remaining)),
      );
    }
    throw new Error(
      `Timed out waiting for hydrated sidecar readiness at ${healthUrl} (last: ${lastError})`,
    );
  }

  private async applyAllocatedMachineInfo(
    rt: WorkerRuntime,
    partial: AllocatedMachineInfo,
  ): Promise<void> {
    rt.record.machineId = partial.machineId;
    rt.record.actualProvider = partial.actualProvider;
    rt.record.actual_provider = partial.actualProvider;
    if (partial.routingReason) {
      rt.record.routingReason = partial.routingReason;
      rt.record.routing_reason = partial.routingReason;
    }
    if (partial.privateIp) {
      rt.privateIp = partial.privateIp;
    }
    if (partial.sidecarHttpUrl) {
      rt.sidecarHttpUrl = partial.sidecarHttpUrl;
    }
    if (partial.sidecarWsUrl) {
      rt.sidecarWsUrl = partial.sidecarWsUrl;
    } else if (partial.sidecarHttpUrl && !rt.sidecarWsUrl) {
      rt.sidecarWsUrl = deriveSidecarWsUrl(partial.sidecarHttpUrl);
    }
    if (partial.sidecarAuthToken) {
      rt.sidecarAuthToken = partial.sidecarAuthToken;
    }
    if (partial.desktopUser) {
      rt.desktopUser = partial.desktopUser;
    }
    if (partial.desktopPassword) {
      rt.desktopPassword = partial.desktopPassword;
    }
    if (isMeteredCloudProvider(partial.actualProvider)) {
      rt.lastMeteredAtMs = rt.lastMeteredAtMs ?? Date.now();
    }
    rt.record.updatedAt = new Date().toISOString();
    await this.persistWorker(rt).catch(() => undefined);
  }

  private async bootAndAttachSession(
    rt: WorkerRuntime,
    opts: {
      spawnNewMachine: boolean;
      recoverAllocatedMachine?: boolean;
      dispatchInitialObjective?: boolean;
      keepBootingState?: boolean;
    },
  ): Promise<void> {
    rt.bootCancelled = false;
    rt.record.errorMessage = undefined;
    rt.record.error_message = undefined;
    this.setBootPhase(rt, 'provisioning_machine');

    if (opts.keepBootingState) {
      if (rt.record.state !== 'booting') {
        this.transition(rt, 'booting', 'boot_machine');
      }
    } else {
      this.transition(rt, 'provisioning', 'boot_machine');
    }

    const spawnHooks = {
      onAllocated: async (partial: AllocatedMachineInfo) => {
        await this.applyAllocatedMachineInfo(rt, partial);
      },
    };

    try {
      let handle;
      if (opts.recoverAllocatedMachine && rt.record.machineId) {
        if (this.machineProvider.waitUntilReady) {
          handle = await this.machineProvider.waitUntilReady(
            rt.record.machineId,
            {
              tenantId: rt.record.tenantId,
              spec: rt.record.machineSpec,
              privateIp: rt.privateIp,
              sidecarHttpUrl: rt.sidecarHttpUrl,
              sidecarAuthToken: rt.sidecarAuthToken,
              desktopUser: rt.desktopUser,
              desktopPassword: rt.desktopPassword,
            },
          );
        } else if (rt.sidecarHttpUrl) {
          await this.waitForSidecarHealthFallback(rt.sidecarHttpUrl, 60_000, 50);
          handle = {
            machineId: rt.record.machineId,
            tenantId: rt.record.tenantId,
            spec: rt.record.machineSpec,
            status: 'running' as const,
            actualProvider: rt.record.actualProvider,
            actual_provider: rt.record.actual_provider,
            privateIp: rt.privateIp,
            sidecarHttpUrl: rt.sidecarHttpUrl,
            sidecarWsUrl:
              rt.sidecarWsUrl ?? deriveSidecarWsUrl(rt.sidecarHttpUrl),
            sidecarAuthToken: rt.sidecarAuthToken,
            desktopUser: rt.desktopUser,
            desktopPassword: rt.desktopPassword,
            createdAt: rt.record.createdAt,
          };
        } else {
          throw new Error(
            `Cannot recover booting machine "${rt.record.machineId}": no waitUntilReady driver or persisted sidecarHttpUrl`,
          );
        }
      } else if (
        !opts.spawnNewMachine &&
        rt.record.machineId &&
        this.machineProvider.start
      ) {
        try {
          handle = await this.machineProvider.start(rt.record.machineId);
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          const isModal =
            (rt.record.actualProvider ?? rt.record.actual_provider) ===
              'modal' || rt.record.machineId.startsWith('sb-');
          const isTerminatedEc2 =
            errMsg.includes('InvalidInstanceID.NotFound') ||
            errMsg.includes('IncorrectInstanceState') ||
            errMsg.includes('terminated') ||
            errMsg.includes('shutting-down') ||
            errMsg.includes('Spot');
          if (isModal || isTerminatedEc2) {
            handle = await this.machineProvider.spawn(
              rt.record.tenantId,
              {
                ...rt.record.machineSpec,
                workerId: rt.record.workerId,
              },
              spawnHooks,
            );
          } else {
            throw err;
          }
        }
      } else {
        handle = await this.machineProvider.spawn(
          rt.record.tenantId,
          {
            ...rt.record.machineSpec,
            workerId: rt.record.workerId,
          },
          spawnHooks,
        );
      }

      if (rt.bootCancelled || !this.workers.has(rt.record.workerId)) {
        await this.machineProvider.destroy(handle.machineId).catch(() => undefined);
        return;
      }

      rt.record.machineId = handle.machineId;
      rt.sidecarHttpUrl = handle.sidecarHttpUrl ?? rt.sidecarHttpUrl;
      rt.sidecarWsUrl =
        handle.sidecarWsUrl ??
        (rt.sidecarHttpUrl
          ? deriveSidecarWsUrl(rt.sidecarHttpUrl)
          : rt.sidecarWsUrl);
      if (handle.sidecarAuthToken) {
        rt.sidecarAuthToken = handle.sidecarAuthToken;
      }
      if (handle.privateIp) {
        rt.privateIp = handle.privateIp;
      }
      if (handle.desktopUser) {
        rt.desktopUser = handle.desktopUser;
      }
      if (handle.desktopPassword) {
        rt.desktopPassword = handle.desktopPassword;
      }
      if (handle.actualProvider ?? handle.actual_provider) {
        const provider = handle.actualProvider ?? handle.actual_provider;
        rt.record.actualProvider = provider;
        rt.record.actual_provider = provider;
      }
      if (handle.routingReason ?? handle.routing_reason) {
        const reason = handle.routingReason ?? handle.routing_reason;
        rt.record.routingReason = reason;
        rt.record.routing_reason = reason;
      }
      if (handle.spec?.pricing && handle.spec.pricing !== rt.record.machineSpec.pricing) {
        rt.record.machineSpec = {
          ...rt.record.machineSpec,
          pricing: handle.spec.pricing,
        };
      }
      if (
        isMeteredCloudProvider(
          rt.record.actualProvider ?? rt.record.actual_provider,
        )
      ) {
        rt.lastMeteredAtMs = rt.lastMeteredAtMs ?? Date.now();
      }

      this.setBootPhase(rt, 'bootstrapping_workspace');
      if (opts.keepBootingState) {
        await this.persistWorker(rt);
      } else {
        this.transition(rt, 'restoring', 'attach_acp_and_restore_state');
      }

      const latestSnapshot = await this.snapshotStore.getLatest(
        rt.record.tenantId,
        rt.record.workerId,
      );

      // Real cloud sidecar bootstrap sequence (strict order: creds -> workspace/bootstrap -> snapshot/restore)
      // so workspace overlays apply cleanly onto freshly cloned repos and injected credentials are never overwritten.
      if (rt.sidecarHttpUrl) {
        // 1. Inject fresh decrypted credentials + worker-scoped board & TTL env vars
        const credId = rt.record.credential_id ?? rt.record.credentialId;
        const boardProjectId = rt.record.project_id ?? rt.record.projectId;
        const deadlineIso = new Date(
          this.resolveWorkerDeadlineMs(rt),
        ).toISOString();
        rt.record.deadlineAt = deadlineIso;
        rt.record.deadline_at = deadlineIso;
        const ttlEnv: Record<string, string> = {
          EXORIG_DEADLINE_AT: deadlineIso,
          EXORIG_TTL_MAX_MINUTES: String(
            Math.max(1, rt.record.machineSpec.ttlMaxMinutes || 240),
          ),
        };
        const boardEnv: Record<string, string> | undefined =
          rt.boardToken && boardProjectId
            ? {
                EXORIG_BOARD_API_URL: this.publicApiBaseUrl,
                EXORIG_BOARD_TOKEN: rt.boardToken,
                EXORIG_PROJECT_ID: boardProjectId,
                EXORIG_WORKER_ID: rt.record.workerId,
                EXORIG_WORKER_ROLE: rt.record.role ?? 'worker',
                ...ttlEnv,
              }
            : ttlEnv;
        let injectedCreds = false;
        if (credId && this.resolveCredentialPayload) {
          const payload = await this.resolveCredentialPayload(
            rt.record.tenantId,
            rt.record.agentProfile,
            credId,
          );
          if (payload) {
            const sidecarAuthMode =
              payload.auth_mode === 'api_key'
                ? 'api_key'
                : 'oauth_subscription';
            await this.postSidecarJsonResponse(
              rt.sidecarHttpUrl,
              '/credentials',
              rt.sidecarAuthToken,
              {
                provider: payload.provider,
                auth_mode: sidecarAuthMode,
                secret_payload: payload.secret_value,
                ...(boardEnv ? { board_env: boardEnv } : {}),
              },
              [
                payload.secret_value,
                ...(rt.boardToken ? [rt.boardToken] : []),
              ],
            );
            injectedCreds = true;
          }
        }
        if (!injectedCreds && boardEnv) {
          await this.postSidecarJsonResponse(
            rt.sidecarHttpUrl,
            '/credentials',
            rt.sidecarAuthToken,
            { board_env: boardEnv },
            rt.boardToken ? [rt.boardToken] : undefined,
          );
        }

        // 2. Clone clean base repo(s) from GitHub & inject enabled remote MCP proxy specs (ZERO secrets)
        const projectId = rt.record.project_id ?? rt.record.projectId;
        const remoteMcpServers = await this.resolveRemoteMcpServersForWorker(
          rt.record.tenantId,
          projectId,
        );
        let syncedMcpViaBootstrap = false;
        if (projectId && this.resolveProjectBootstrap) {
          const bootstrap = await this.resolveProjectBootstrap(
            rt.record.tenantId,
            projectId,
          );
          if (bootstrap && bootstrap.repos.length > 0) {
            await this.postSidecarJson(
              rt.sidecarHttpUrl,
              '/workspace/bootstrap',
              rt.sidecarAuthToken,
              {
                ...bootstrap,
                ...(remoteMcpServers.length > 0
                  ? { remote_mcp_servers: remoteMcpServers }
                  : {}),
              },
            );
            syncedMcpViaBootstrap = true;
            if (!rt.explicitCwd) {
              const first = bootstrap.repos[0];
              const mountPath = first.mount_path.trim();
              if (rt.record.machineSpec.os === 'windows') {
                const rel = mountPath
                  .replace(/^\/workspace\/?/i, '')
                  .replace(/^C:\\workspace\\?/i, '')
                  .replace(/^[/\\]+/, '')
                  .replaceAll('/', '\\');
                rt.cwd = rel
                  ? `C:\\workspace\\${rel}`
                  : `C:\\workspace\\${first.alias}`;
              } else if (mountPath.startsWith('/workspace/')) {
                rt.cwd = mountPath;
              } else if (mountPath.length > 0) {
                rt.cwd = `/workspace/${mountPath.replace(/^\/+/, '')}`;
              } else {
                rt.cwd = `/workspace/${first.alias}`;
              }
            }
          }
        }
        if (!syncedMcpViaBootstrap && remoteMcpServers.length > 0) {
          await this.postSidecarJsonResponse(
            rt.sidecarHttpUrl,
            '/mcp/sync',
            rt.sidecarAuthToken,
            {
              remote_mcp_servers: remoteMcpServers,
              ...(rt.boardToken ? { board_token: rt.boardToken } : {}),
            },
            rt.boardToken ? [rt.boardToken] : undefined,
          ).catch(() => undefined);
        }

        // 3. Apply snapshot bundle (state/, agent_homes/, workspace/ unpushed commits + diffs + untracked files)
        if (latestSnapshot && this.snapshotStore.createDownloadUrl) {
          const downloadUrl = await this.snapshotStore.createDownloadUrl(
            rt.record.tenantId,
            rt.record.workerId,
            latestSnapshot.seq,
          );
          if (downloadUrl) {
            await this.postSidecarJson(
              rt.sidecarHttpUrl,
              '/snapshot/restore',
              rt.sidecarAuthToken,
              { download_url: downloadUrl },
            );
            this.appendLog(
              rt,
              'hub',
              'info',
              `Snapshot #${latestSnapshot.seq} restored`,
            );
          }
        }
      }

      if (rt.bootCancelled || !this.workers.has(rt.record.workerId)) {
        await this.machineProvider.destroy(handle.machineId).catch(() => undefined);
        return;
      }

      this.setBootPhase(rt, 'connecting_agent');
      if (opts.keepBootingState) {
        await this.persistWorker(rt);
      }

      const wsUrl = rt.sidecarWsUrl;
      if (!wsUrl) {
        throw new Error(
          `Machine "${handle.machineId}" did not expose a sidecarWsUrl`,
        );
      }

      const client = this.createBoundAcpClient(rt, wsUrl);
      await client.connect();
      rt.client = client;

      const initResult = await client.initialize();

      let resumeMode: ResumeMode;
      let sessionId: string;
      rt.injectedHandoff = undefined;

      const sessionModelOpts = {
        ...(rt.record.model ? { model: rt.record.model } : {}),
        ...(rt.record.effort ? { effort: rt.record.effort } : {}),
      };

      if (
        latestSnapshot &&
        latestSnapshot.agentProfile === rt.record.agentProfile &&
        latestSnapshot.acpSessionId &&
        initResult.agentCapabilities?.loadSession === true
      ) {
        // Track 1: Lossless same-agent resume via ACP session/load
        const loaded = await client.sessionLoad({
          sessionId: latestSnapshot.acpSessionId,
          cwd: rt.cwd,
          mcpServers: rt.mcpServers,
          profile: rt.record.agentProfile,
          ...sessionModelOpts,
        });
        sessionId = loaded.sessionId;
        resumeMode = 'session_load';
      } else if (latestSnapshot) {
        // Track 2: Cross-agent handoff (or loadSession unsupported) via session/new + handoff.json injection
        const created = await client.sessionNew({
          cwd: rt.cwd,
          mcpServers: rt.mcpServers,
          profile: rt.record.agentProfile,
          ...sessionModelOpts,
          metadata: {
            handoff: latestSnapshot.handoff,
            previousAgent: latestSnapshot.agentProfile,
            previousSnapshotSeq: latestSnapshot.seq,
          },
        });
        sessionId = created.sessionId;
        resumeMode = 'handoff_fallback';
        rt.injectedHandoff = latestSnapshot.handoff;

        await client.sessionPrompt({
          sessionId,
          profile: rt.record.agentProfile,
          ...sessionModelOpts,
          prompt: [
            {
              type: 'text',
              text: formatHandoffInjectionPrompt(latestSnapshot.handoff),
            },
          ],
        });
      } else {
        // Fresh session
        const created = await client.sessionNew({
          cwd: rt.cwd,
          mcpServers: rt.mcpServers,
          profile: rt.record.agentProfile,
          ...sessionModelOpts,
        });
        sessionId = created.sessionId;
        resumeMode = 'fresh';
      }

      rt.record.acpSessionId = sessionId;
      rt.record.resumeMode = resumeMode;
      if (latestSnapshot) {
        const nextSeq = Math.max(
          rt.record.latestSnapshotSeq,
          latestSnapshot.seq,
        );
        rt.record.latestSnapshotSeq = nextSeq;
        rt.record.snapshotSeq = nextSeq;
        rt.record.snapshot_seq = nextSeq;
      }

      // Persist running worker state + sidecar/session/billing metadata BEFORE dispatching initial objective!
      this.setBootPhase(rt, 'ready');
      this.transition(rt, 'running', `session_ready:${resumeMode}`);
      if (
        isMeteredCloudProvider(
          rt.record.actualProvider ?? rt.record.actual_provider,
        )
      ) {
        rt.lastMeteredAtMs = rt.lastMeteredAtMs ?? Date.now();
      }
      await this.persistWorker(rt);
      const startedProjectId = rt.record.project_id ?? rt.record.projectId;
      if (this.boardService && startedProjectId) {
        await this.boardService
          .emitSystemEvent(
            rt.record.tenantId,
            startedProjectId,
            'system.worker_started',
            `Worker ${rt.record.workerId} started (${rt.record.agentProfile})`,
            {
              round: rt.record.round,
              data: {
                worker_id: rt.record.workerId,
                agent_profile: rt.record.agentProfile,
                resume_mode: resumeMode,
              },
            },
          )
          .catch(() => undefined);
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      rt.record.errorMessage = errMsg;
      rt.record.error_message = errMsg;
      this.appendLog(rt, 'hub', 'error', `Boot failed: ${errMsg}`);
      if (rt.client) {
        await rt.client.close().catch(() => undefined);
        rt.client = undefined;
      }
      if (rt.record.state !== 'stopped') {
        this.transition(rt, 'stopped', 'boot_failed');
      }
      await this.persistWorker(rt).catch(() => undefined);
      throw err;
    }

    // Dispatch initial objective OUTSIDE boot_failed catch so a mid-turn WS disconnect
    // while the sidecar job is still running NEVER marks the worker as 'stopped'!
    if (
      opts.dispatchInitialObjective &&
      rt.sidecarHttpUrl &&
      rt.client &&
      rt.record.acpSessionId &&
      rt.record.objective.trim().length > 0
    ) {
      rt.activeTurn = true;
      rt.activePrompt = this.buildActivePromptState(rt.record.objective);
      rt.lastDispatchedPrompt = rt.record.objective;
      this.emitWorkerEvent(rt, 'turn_started', {
        prompt_preview: rt.activePrompt.preview,
      });
      let objectiveSucceeded = false;
      try {
        const res = await this.executePromptWithRateLimitFailover(
          rt,
          rt.record.objective,
        );
        rt.completedSteps.push(
          `objective:${rt.record.objective.slice(0, 80)} (${res.stopReason})`,
        );
        await this.captureSnapshot(rt, 'turn_completed');
        await this.maybeAutoPushAfterTurn(rt, res);
        await this.maybeAutoCollectArtifactsAfterTurn(rt, res);
        objectiveSucceeded =
          res.stopReason !== 'error' &&
          !(typeof res.exitCode === 'number' && res.exitCode !== 0);
        rt.lastTurnStatus =
          res.stopReason === 'cancelled'
            ? 'interrupted'
            : objectiveSucceeded
              ? 'completed'
              : 'failed';
        rt.lastResultSummary = this.extractPromptSummary(
          res,
          rt.record.objective,
        );
        rt.activeTurn = false;
        rt.activePrompt = undefined;
        this.emitWorkerEvent(
          rt,
          res.stopReason === 'cancelled'
            ? 'turn_interrupted'
            : objectiveSucceeded
              ? 'turn_completed'
              : 'turn_failed',
          {
            stop_reason: res.stopReason,
            summary: rt.lastResultSummary,
          },
        );
      } catch (err) {
        rt.lastTurnStatus = 'failed';
        rt.lastResultSummary = err instanceof Error ? err.message : String(err);
        if (isRateLimitError(err)) {
          this.emitWorkerEvent(rt, 'turn_failed', {
            error: rt.lastResultSummary,
          });
          throw err;
        }
        const probe = await this.probeSidecarSession(rt);
        if (probe.reachable) {
          // Sidecar / agent subprocess is still alive — keep worker running and reconnect in background!
          rt.client = undefined;
          this.emit('worker_reconnecting', {
            workerId: rt.record.workerId,
            tenantId: rt.record.tenantId,
            sessionId: rt.record.acpSessionId,
            sessionRunning: probe.sessionRunning,
            reason: 'mid_turn_disconnect',
            timestamp: new Date().toISOString(),
          });
          void this.reconnectWorkerAcp(rt).catch(() => undefined);
          return;
        }
        // Sidecar genuinely died mid-turn
        await this.meterWorkerUsage(rt, Date.now(), true);
        if (rt.client) {
          await rt.client.close().catch(() => undefined);
          rt.client = undefined;
        }
        if (rt.record.state !== 'stopped') {
          this.transition(rt, 'stopped', 'sidecar_lost_mid_turn');
        }
        await this.persistWorker(rt).catch(() => undefined);
        throw err;
      } finally {
        rt.activeTurn = false;
        rt.activePrompt = undefined;
      }

      if (
        objectiveSucceeded &&
        rt.record.state === 'running' &&
        (rt.record.promptQueue?.length ?? 0) > 0 &&
        !rt.drainingQueue
      ) {
        void this.drainPromptQueue(rt);
      }
    } else if (
      rt.record.state === 'running' &&
      (rt.record.promptQueue?.length ?? 0) > 0 &&
      !rt.activeTurn &&
      !rt.drainingQueue
    ) {
      void this.drainPromptQueue(rt);
    }
  }

  private async executePromptWithRateLimitFailover(
    rt: WorkerRuntime,
    text: string,
    opts?: { model?: string; effort?: string },
  ): Promise<AcpSessionPromptResult> {
    const MAX_FAILOVERS = 5;
    const triedCredIds: string[] = [];
    const initialCredId = rt.record.credential_id ?? rt.record.credentialId;
    if (initialCredId) {
      triedCredIds.push(initialCredId);
    }
    const effectiveModel = (opts?.model ?? rt.record.model)?.trim() || undefined;
    const effectiveEffort =
      (opts?.effort ?? rt.record.effort)?.trim() || undefined;

    for (let attempt = 0; attempt <= MAX_FAILOVERS; attempt++) {
      if (!rt.client || !rt.record.acpSessionId) {
        throw new Error(
          `Worker "${rt.record.workerId}" does not have an active ACP session`,
        );
      }

      let rateLimitErr: unknown;
      try {
        const res = await rt.client.sessionPrompt({
          sessionId: rt.record.acpSessionId,
          profile: rt.record.agentProfile,
          ...(effectiveModel ? { model: effectiveModel } : {}),
          ...(effectiveEffort ? { effort: effectiveEffort } : {}),
          prompt: [{ type: 'text', text }],
        });
        if (!isRateLimitError(res)) {
          return res;
        }
        rateLimitErr = new Error(
          `Rate limit detected in agent turn response: ${JSON.stringify(res)}`,
        );
      } catch (err) {
        if (!isRateLimitError(err)) {
          throw err;
        }
        rateLimitErr = err;
      }

      const currentCredId = rt.record.credential_id ?? rt.record.credentialId;
      const oldLabel =
        rt.record.credential_label ?? currentCredId ?? 'current account';

      if (currentCredId && this.markCredentialRateLimited) {
        await this.markCredentialRateLimited(rt.record.tenantId, currentCredId);
      }

      if (
        !this.resolveCredentialPayload ||
        !rt.sidecarHttpUrl ||
        !this.selectFailoverCredential
      ) {
        throw rateLimitErr;
      }

      if (attempt >= MAX_FAILOVERS) {
        const exhaustedMsg = `All configured accounts for ${rt.record.agentProfile} are currently rate-limited (exceeded ${MAX_FAILOVERS} failovers); retry later or add another account.`;
        this.appendLog(rt, 'hub', 'error', exhaustedMsg);
        await this.persistWorker(rt);
        throw new Error(exhaustedMsg);
      }

      let switched = false;
      while (attempt < MAX_FAILOVERS) {
        const nextCred = await this.selectFailoverCredential(
          rt.record.tenantId,
          rt.record.agentProfile,
          triedCredIds,
        );
        if (!nextCred) {
          const exhaustedMsg = `All configured accounts for ${rt.record.agentProfile} are currently rate-limited; retry later or add another account.`;
          this.appendLog(rt, 'hub', 'error', exhaustedMsg);
          await this.persistWorker(rt);
          throw new Error(exhaustedMsg);
        }

        triedCredIds.push(nextCred.credential_id);
        const payload = await this.resolveCredentialPayload(
          rt.record.tenantId,
          rt.record.agentProfile,
          nextCred.credential_id,
        );
        if (!payload) {
          continue;
        }

        const sidecarAuthMode =
          payload.auth_mode === 'api_key' ? 'api_key' : 'oauth_subscription';
        await this.postSidecarJsonResponse(
          rt.sidecarHttpUrl,
          '/credentials',
          rt.sidecarAuthToken,
          {
            provider: payload.provider,
            auth_mode: sidecarAuthMode,
            secret_payload: payload.secret_value,
          },
          [payload.secret_value],
        );

        rt.record.credentialId = nextCred.credential_id;
        rt.record.credential_id = nextCred.credential_id;
        rt.record.credential_label = nextCred.label;
        const nowIso = new Date().toISOString();
        rt.record.updatedAt = nowIso;

        this.appendLog(
          rt,
          'hub',
          'warn',
          `Rate limit hit on "${oldLabel}"; switched to "${nextCred.label}" and retrying turn...`,
        );
        await this.persistWorker(rt);

        this.emit('worker_credential_failover', {
          type: 'worker_credential_failover',
          tenantId: rt.record.tenantId,
          workerId: rt.record.workerId,
          agentProfile: rt.record.agentProfile,
          previousCredentialId: currentCredId,
          previousCredentialLabel: oldLabel,
          newCredentialId: nextCred.credential_id,
          newCredentialLabel: nextCred.label,
          timestamp: nowIso,
        } satisfies CredentialFailoverEvent);

        switched = true;
        break;
      }

      if (!switched) {
        const exhaustedMsg = `All configured accounts for ${rt.record.agentProfile} are currently rate-limited; retry later or add another account.`;
        this.appendLog(rt, 'hub', 'error', exhaustedMsg);
        await this.persistWorker(rt);
        throw new Error(exhaustedMsg);
      }
    }

    throw new Error(
      `All configured accounts for ${rt.record.agentProfile} are currently rate-limited.`,
    );
  }

  private createBoundAcpClient(rt: WorkerRuntime, wsUrl: string): AcpClient {
    const client = this.acpClientFactory(wsUrl, rt.sidecarAuthToken);
    client.on('session_update', (update: AcpSessionUpdateParams) => {
      const formatted = formatAcpUpdateMessage(update);
      const isReplayed = Boolean(rt.inSessionLoadReplay || formatted?.replayed);
      if (isReplayed) {
        // Bug C: record replayed historical frames with original timestamp + [replay] tag,
        // and NEVER trigger turn-end auto-push or queue-drain from replayed frames!
        if (formatted && !rt.inSessionLoadReplay) {
          this.appendLog(rt, 'agent', formatted.level, formatted.message, {
            timestamp: formatted.timestamp,
            replayed: true,
          });
        }
      } else {
        if (formatted) {
          this.appendLog(rt, 'agent', formatted.level, formatted.message, {
            timestamp: formatted.timestamp,
          });
        }
        rt.lastSidecarEventIndex += 1;
      }
      this.emit('acp_session_update', {
        type: 'acp_session_update',
        tenantId: rt.record.tenantId,
        workerId: rt.record.workerId,
        agentProfile: rt.record.agentProfile,
        payload: update,
        timestamp: formatted?.timestamp ?? new Date().toISOString(),
      } satisfies AcpStreamEvent);
    });
    client.on('close', () => {
      if (rt.client === client) {
        rt.client = undefined;
      }
    });
    client.setPermissionHandler((params) =>
      this.handlePermissionRequest(rt, params),
    );
    return client;
  }

  private async probeSidecarSession(
    rt: WorkerRuntime,
  ): Promise<SidecarProbeResult> {
    if (!rt.sidecarHttpUrl) {
      return { reachable: false, sessionRunning: false };
    }
    const base = rt.sidecarHttpUrl.replace(/\/+$/, '');
    try {
      const healthRes = await this.fetchFn(`${base}/healthz`, {
        method: 'GET',
      });
      if (!healthRes.ok) {
        return { reachable: false, sessionRunning: false };
      }
    } catch {
      return { reachable: false, sessionRunning: false };
    }

    let sessionRunning = false;
    if (rt.record.acpSessionId) {
      try {
        const sessRes = await this.fetchFn(
          `${base}/sessions/${encodeURIComponent(rt.record.acpSessionId)}`,
          {
            method: 'GET',
            headers: rt.sidecarAuthToken
              ? { Authorization: `Bearer ${rt.sidecarAuthToken}` }
              : undefined,
          },
        );
        if (sessRes.ok) {
          const data = (await sessRes.json().catch(() => ({}))) as {
            running?: boolean;
          };
          sessionRunning = Boolean(data.running);
        }
      } catch {
        // /healthz already confirmed sidecar is reachable
      }
    }
    return { reachable: true, sessionRunning };
  }

  async reconnectWorkerAcp(rt: WorkerRuntime): Promise<boolean> {
    if (rt.record.state !== 'running' && rt.record.state !== 'awaiting_approval') {
      return false;
    }
    if (rt.client?.isConnected) {
      return true;
    }
    const wsUrl =
      rt.sidecarWsUrl ??
      (rt.sidecarHttpUrl ? deriveSidecarWsUrl(rt.sidecarHttpUrl) : undefined);
    if (!wsUrl) {
      return false;
    }
    if (this.reconnectingWorkers.has(rt.record.workerId)) {
      return false;
    }

    this.reconnectingWorkers.add(rt.record.workerId);
    try {
      // Sync live activeTurn state from sidecar GET /sessions/{id} on reconnect (Bug A)
      const preProbe = await this.probeSidecarSession(rt);
      if (preProbe.reachable) {
        rt.activeTurn = preProbe.sessionRunning;
      }

      const client = this.createBoundAcpClient(rt, wsUrl);
      await client.connect();
      const initResult = await client.initialize();

      if (
        rt.record.acpSessionId &&
        initResult.agentCapabilities?.loadSession === true
      ) {
        rt.inSessionLoadReplay = true;
        try {
          const loaded = await client.sessionLoad({
            sessionId: rt.record.acpSessionId,
            cwd: rt.cwd,
            mcpServers: rt.mcpServers,
            profile: rt.record.agentProfile,
            ...(rt.record.model ? { model: rt.record.model } : {}),
            ...(rt.record.effort ? { effort: rt.record.effort } : {}),
          });
          rt.record.acpSessionId = loaded.sessionId;
        } finally {
          rt.inSessionLoadReplay = false;
        }
      } else {
        const created = await client.sessionNew({
          cwd: rt.cwd,
          mcpServers: rt.mcpServers,
          profile: rt.record.agentProfile,
          ...(rt.record.model ? { model: rt.record.model } : {}),
          ...(rt.record.effort ? { effort: rt.record.effort } : {}),
        });
        rt.record.acpSessionId = created.sessionId;
      }

      rt.client = client;
      rt.record.updatedAt = new Date().toISOString();
      this.appendLog(
        rt,
        'system',
        'info',
        `Reconnected ACP session ${rt.record.acpSessionId}`,
      );
      await this.persistWorker(rt);
      this.emit('worker_reconnected', {
        workerId: rt.record.workerId,
        tenantId: rt.record.tenantId,
        sessionId: rt.record.acpSessionId,
        timestamp: rt.record.updatedAt,
      });
      return true;
    } finally {
      this.reconnectingWorkers.delete(rt.record.workerId);
    }
  }

  private async postSidecarJson(
    sidecarHttpUrl: string,
    path: string,
    authToken: string | undefined,
    body: unknown,
  ): Promise<void> {
    await this.postSidecarJsonResponse(sidecarHttpUrl, path, authToken, body);
  }

  private async postSidecarJsonResponse<T = Record<string, unknown>>(
    sidecarHttpUrl: string,
    path: string,
    authToken: string | undefined,
    body: unknown,
    redactSecrets?: string[],
  ): Promise<T> {
    const res = await this.fetchFn(
      `${sidecarHttpUrl.replace(/\/+$/, '')}${path}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
        },
        body: JSON.stringify(body),
      },
    );
    const rawText = await res.text().catch(() => '');
    if (!res.ok) {
      let safeErr = rawText;
      const toScrub = [
        ...(authToken ? [authToken] : []),
        ...(redactSecrets ?? []),
      ].filter((s) => s.length > 0);
      for (const secret of toScrub) {
        safeErr = safeErr.replaceAll(secret, '[REDACTED]');
      }
      throw new Error(
        `Sidecar ${path} failed (HTTP ${res.status})${safeErr ? `: ${safeErr.slice(0, 300)}` : ''}`,
      );
    }
    if (!rawText.trim()) return {} as T;
    try {
      return JSON.parse(rawText) as T;
    } catch {
      return {} as T;
    }
  }

  private async handlePermissionRequest(
    rt: WorkerRuntime,
    params: AcpRequestPermissionParams,
  ): Promise<AcpRequestPermissionResult> {
    const approvalId = `apr-${crypto.randomBytes(6).toString('hex')}`;
    const shouldStopGpu =
      this.stopGpuOnApproval &&
      Boolean(rt.record.machineId) &&
      isGpuCompute(rt.record.machineSpec.compute);

    const approval: PendingApproval = {
      approvalId,
      workerId: rt.record.workerId,
      tenantId: rt.record.tenantId,
      sessionId: params.sessionId,
      toolCall: params.toolCall,
      options: params.options,
      machineStoppedForCost: shouldStopGpu,
      requestedAt: new Date().toISOString(),
    };

    rt.record.pendingApprovals.push(approval);
    this.transition(rt, 'awaiting_approval', `permission:${approvalId}`);

    if (shouldStopGpu && rt.record.machineId) {
      // Save dual-track snapshot before stopping GPU machine so state is safe
      await this.captureSnapshot(rt, `approval_pause:${approvalId}`);
      await this.machineProvider.stop(rt.record.machineId);
    }

    this.emit('approval_requested', {
      type: 'approval_requested',
      tenantId: rt.record.tenantId,
      workerId: rt.record.workerId,
      approval,
      timestamp: new Date().toISOString(),
    } satisfies ApprovalEvent);

    return new Promise<AcpRequestPermissionResult>((resolve, reject) => {
      rt.pendingDeferreds.set(approvalId, {
        approval,
        resolve,
        reject,
        disconnectedWhileStopped: false,
      });
    });
  }

  private async captureSnapshot(
    rt: WorkerRuntime,
    reason: string,
  ): Promise<SnapshotManifest> {
    this.snapshottingWorkers.add(rt.record.workerId);
    try {
      const nextSeq = rt.record.latestSnapshotSeq + 1;
      const now = new Date().toISOString();
      const uris = buildSnapshotUris(
        this.snapshotBucket,
        rt.record.tenantId,
        rt.record.workerId,
        nextSeq,
      );

      const handoff: HandoffDocument = {
        schemaVersion: '1.0',
        workerId: rt.record.workerId,
        tenantId: rt.record.tenantId,
        sourceAgent: rt.record.agentProfile,
        objective: rt.record.objective,
        vcsRevision: rt.vcsRevision,
        activeLeases: [...rt.activeLeases],
        completedSteps: [...rt.completedSteps, `snapshot:${reason}`],
        pendingActions: rt.record.pendingApprovals.map(
          (a) => `awaiting_approval:${a.toolCall.title}`,
        ),
        artifactUrls: [...rt.artifactUrls],
        updatedAt: now,
      };

      const manifest: SnapshotManifest = {
        seq: nextSeq,
        workerId: rt.record.workerId,
        tenantId: rt.record.tenantId,
        agentProfile: rt.record.agentProfile,
        acpSessionId: rt.record.acpSessionId ?? '',
        nativeArchiveUri: uris.nativeArchiveUri,
        handoffUri: uris.handoffUri,
        handoff,
        createdAt: now,
      };

      // Upload native tar.zst via presigned S3 URL when live HTTP sidecar is connected
      if (rt.sidecarHttpUrl && this.snapshotStore.createUploadUrl) {
        const uploadUrl = await this.snapshotStore.createUploadUrl(
          rt.record.tenantId,
          rt.record.workerId,
          nextSeq,
        );
        if (uploadUrl) {
          await this.postSidecarJson(
            rt.sidecarHttpUrl,
            '/snapshot/upload',
            rt.sidecarAuthToken,
            { upload_url: uploadUrl },
          );
        }
      }

      await this.snapshotStore.saveManifest(manifest);
      rt.record.latestSnapshotSeq = nextSeq;
      rt.record.snapshotSeq = nextSeq;
      rt.record.snapshot_seq = nextSeq;
      rt.record.lastSnapshotSaved = true;
      rt.record.last_snapshot_saved = true;
      rt.record.lastSnapshotError = undefined;
      rt.record.last_snapshot_error = undefined;
      rt.record.updatedAt = now;
      this.appendLog(
        rt,
        'hub',
        'info',
        `Snapshot #${nextSeq} saved (${reason})`,
      );
      await this.persistWorker(rt);
      return manifest;
    } finally {
      this.snapshottingWorkers.delete(rt.record.workerId);
    }
  }

  private async meterWorkerUsage(
    rt: WorkerRuntime,
    nowMs: number,
    stopping: boolean,
  ): Promise<boolean> {
    if (!this.recordUsageUsd) return false;
    const provider = rt.record.actualProvider ?? rt.record.actual_provider;
    if (!isMeteredCloudProvider(provider)) return false;
    if (!rt.lastMeteredAtMs) {
      if (!stopping) rt.lastMeteredAtMs = nowMs;
      return false;
    }

    const elapsedMs = Math.max(0, nowMs - rt.lastMeteredAtMs);
    rt.lastMeteredAtMs = stopping ? undefined : nowMs;
    if (elapsedMs <= 0) return false;

    const elapsedSeconds = elapsedMs / 1_000;
    const hourlyRate = workerHourlyRateUsd(rt.record.machineSpec, provider);
    const deltaUsd = Number(
      (hourlyRate * (elapsedMs / 3_600_000)).toFixed(6),
    );
    if (deltaUsd <= 0) return false;

    rt.totalBilledSeconds = Number(
      ((rt.totalBilledSeconds ?? 0) + elapsedSeconds).toFixed(3),
    );
    rt.totalCostUsd = Number(((rt.totalCostUsd ?? 0) + deltaUsd).toFixed(6));
    rt.record.totalBilledSeconds = Number(rt.totalBilledSeconds.toFixed(1));
    rt.record.total_billed_seconds = rt.record.totalBilledSeconds;
    rt.record.estimatedCostUsd = Number(rt.totalCostUsd.toFixed(4));
    rt.record.estimated_cost_usd = rt.record.estimatedCostUsd;
    const updated = await this.recordUsageUsd(rt.record.tenantId, deltaUsd);
    const meteredProjectId = rt.record.project_id ?? rt.record.projectId;
    if (this.boardService && meteredProjectId) {
      await this.boardService
        .recordRoundSpend(
          rt.record.tenantId,
          meteredProjectId,
          rt.record.round,
          deltaUsd,
        )
        .catch(() => undefined);
    }
    try {
      await this.persistWorker(rt);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.appendLog(
        rt,
        'hub',
        'warn',
        `Failed to persist worker state after usage metering: ${errMsg}`,
      );
    }

    if (
      !stopping &&
      updated &&
      updated.budget_usd_monthly > 0 &&
      updated.spent_usd_current_month >= updated.budget_usd_monthly &&
      !this.hardStoppingTenants.has(rt.record.tenantId)
    ) {
      this.hardStoppingTenants.add(rt.record.tenantId);
      try {
        if (this.boardService) {
          const affectedProjects = new Set<string>();
          if (meteredProjectId) affectedProjects.add(meteredProjectId);
          for (const w of this.workers.values()) {
            if (w.record.tenantId !== rt.record.tenantId) continue;
            const pid = w.record.project_id ?? w.record.projectId;
            if (pid) affectedProjects.add(pid);
          }
          for (const pid of affectedProjects) {
            await this.boardService
              .emitSystemEvent(
                rt.record.tenantId,
                pid,
                'system.budget_exceeded',
                `Tenant monthly budget exceeded ($${updated.spent_usd_current_month.toFixed(2)} / $${updated.budget_usd_monthly.toFixed(2)}); initiating hard stop`,
                {
                  data: {
                    scope: 'tenant',
                    spent_usd: updated.spent_usd_current_month,
                    budget_usd: updated.budget_usd_monthly,
                  },
                },
              )
              .catch(() => undefined);
          }
        }
        await this.gracefulHardStopTenant(
          rt.record.tenantId,
          'budget_exceeded',
        );
      } finally {
        this.hardStoppingTenants.delete(rt.record.tenantId);
      }
      return true;
    }
    return false;
  }

  private resolvePlannedProvider(
    spec: MachineSpec,
  ): { target: ActualMachineProvider; reason?: string } | undefined {
    if (this.machineProvider.decideRoute) {
      try {
        const decision = this.machineProvider.decideRoute(spec);
        return { target: decision.target, reason: decision.reason };
      } catch {
        // Fall through to explicit/driver fallback
      }
    }
    if (spec.provider === 'aws-ec2' || spec.provider === 'modal') {
      return { target: spec.provider };
    }
    if (
      this.machineProvider.driverName === 'aws-ec2' ||
      this.machineProvider.driverName === 'modal'
    ) {
      return { target: this.machineProvider.driverName };
    }
    return undefined;
  }

  private toLivePublicWorkerRecord(
    rt: WorkerRuntime,
    nowMs = Date.now(),
  ): WorkerRecord {
    let billedSeconds = rt.totalBilledSeconds ?? 0;
    let estCostUsd = rt.totalCostUsd ?? 0;

    const isActive =
      rt.record.state === 'running' ||
      rt.record.state === 'awaiting_approval' ||
      rt.record.state === 'snapshotting' ||
      rt.record.state === 'booting';
    const provider = rt.record.actualProvider ?? rt.record.actual_provider;
    if (isActive && rt.lastMeteredAtMs) {
      const elapsedMs = Math.max(0, nowMs - rt.lastMeteredAtMs);
      if (elapsedMs > 0) {
        billedSeconds += elapsedMs / 1_000;
        if (isMeteredCloudProvider(provider)) {
          estCostUsd +=
            workerHourlyRateUsd(rt.record.machineSpec, provider) *
            (elapsedMs / 3_600_000);
        }
      }
    }

    const roundedSeconds = Number(billedSeconds.toFixed(1));
    const roundedCost = Number(estCostUsd.toFixed(4));
    const effectiveRateProvider =
      provider === 'aws-ec2' || provider === 'modal'
        ? provider
        : this.resolvePlannedProvider(rt.record.machineSpec)?.target ??
          (rt.record.machineSpec.os === 'windows' ||
          rt.record.machineSpec.display === 'virtual-gui'
            ? 'aws-ec2'
            : 'modal');
    const hourlyRateUsd = workerHourlyRateUsd(
      rt.record.machineSpec,
      effectiveRateProvider,
    );
    const storageMonthlyUsd =
      provider === 'aws-ec2' ||
      rt.record.machineSpec.os === 'windows' ||
      rt.record.machineSpec.display === 'virtual-gui' ||
      (rt.record.machineSpec.dataDiskGb ?? 0) > 0 ||
      (rt.record.machineSpec.rootDiskGb ?? 0) > 0
        ? ebsMonthlyStorageUsd(rt.record.machineSpec)
        : undefined;

    return toPublicWorkerRecord({
      ...rt.record,
      totalBilledSeconds: roundedSeconds,
      total_billed_seconds: roundedSeconds,
      estimatedCostUsd: roundedCost,
      estimated_cost_usd: roundedCost,
      hourlyRateUsd,
      hourly_rate_usd: hourlyRateUsd,
      ...(storageMonthlyUsd !== undefined && storageMonthlyUsd > 0
        ? {
            estimatedStorageUsdMonthly: storageMonthlyUsd,
            estimated_storage_usd_monthly: storageMonthlyUsd,
          }
        : {}),
    });
  }

  private buildActivePromptState(prompt: string): {
    prompt: string;
    preview: string;
    startedAt: string;
    startedAtMs: number;
  } {
    const startedAtMs = Date.now();
    const compact = prompt.replace(/\s+/g, ' ').trim();
    const preview =
      compact.length > 120 ? `${compact.slice(0, 117)}...` : compact;
    return {
      prompt,
      preview,
      startedAt: new Date(startedAtMs).toISOString(),
      startedAtMs,
    };
  }

  private extractPromptSummary(
    res: AcpSessionPromptResult,
    fallbackPrompt: string,
  ): string {
    const raw = res as unknown as Record<string, unknown>;
    const candidate =
      (typeof raw.output === 'string' && raw.output.trim()) ||
      (typeof raw.summary === 'string' && raw.summary.trim()) ||
      (typeof raw.error === 'string' && raw.error.trim()) ||
      `${res.stopReason}: ${fallbackPrompt.replace(/\s+/g, ' ').trim()}`;
    return candidate.length > 300 ? `${candidate.slice(0, 297)}...` : candidate;
  }

  private emitWorkerEvent(
    rt: WorkerRuntime,
    type: WorkerEventType,
    extra: Record<string, unknown> = {},
  ): void {
    const projectId = rt.record.project_id ?? rt.record.projectId;
    const evt: WorkerLifecycleEvent = {
      type,
      tenantId: rt.record.tenantId,
      workerId: rt.record.workerId,
      worker_id: rt.record.workerId,
      ...(projectId ? { project_id: projectId } : {}),
      state: rt.record.state,
      active_turn: Boolean(rt.activeTurn),
      queue_depth: rt.record.promptQueue?.length ?? 0,
      timestamp: new Date().toISOString(),
      ...extra,
    };
    this.emit('worker_event', evt);
  }

  private async persistWorker(rt: WorkerRuntime): Promise<void> {
    const boundedLogs = boundPersistedLogs(rt.logs);
    const snapshot: PersistedWorkerState = {
      record: toPublicWorkerRecord(rt.record),
      cwd: rt.cwd,
      explicitCwd: rt.explicitCwd,
      vcsRevision: rt.vcsRevision,
      activeLeases: [...rt.activeLeases],
      completedSteps: boundCompletedSteps(rt.completedSteps),
      artifactUrls: [...rt.artifactUrls],
      ...(rt.sidecarHttpUrl ? { sidecarHttpUrl: rt.sidecarHttpUrl } : {}),
      ...(rt.sidecarWsUrl ? { sidecarWsUrl: rt.sidecarWsUrl } : {}),
      ...(rt.sidecarAuthToken ? { sidecarAuthToken: rt.sidecarAuthToken } : {}),
      ...(rt.boardToken ? { boardToken: rt.boardToken } : {}),
      ...(rt.privateIp ? { privateIp: rt.privateIp } : {}),
      ...(rt.desktopUser ? { desktopUser: rt.desktopUser } : {}),
      ...(rt.desktopPassword ? { desktopPassword: rt.desktopPassword } : {}),
      ...(rt.lastMeteredAtMs
        ? { lastMeteredAt: new Date(rt.lastMeteredAtMs).toISOString() }
        : {}),
      ...(typeof rt.totalBilledSeconds === 'number'
        ? { totalBilledSeconds: rt.totalBilledSeconds }
        : {}),
      ...(typeof rt.totalCostUsd === 'number'
        ? { estimatedCostUsd: rt.totalCostUsd, totalCostUsd: rt.totalCostUsd }
        : {}),
      ...(boundedLogs ? { logs: boundedLogs } : {}),
    };
    await this.workerStore.putWorker(snapshot);
  }

  private appendLog(
    rt: WorkerRuntime,
    source: WorkerLogEntry['source'],
    level: WorkerLogEntry['level'],
    message: string,
    opts?: { timestamp?: string; replayed?: boolean },
  ): void {
    const rawTrimmed = message.trim();
    if (!rawTrimmed) return;
    const prefixed =
      opts?.replayed && !rawTrimmed.startsWith('[replay]')
        ? `[replay] ${rawTrimmed}`
        : rawTrimmed;
    const trimmed = truncateUtf8(prefixed, MAX_IN_MEMORY_LOG_MESSAGE_BYTES);
    if (!trimmed) return;
    rt.lastLogSeq += 1;
    this.touchWorkerActivity(rt);
    const resolvedTs =
      opts?.timestamp && Number.isFinite(Date.parse(opts.timestamp))
        ? opts.timestamp
        : new Date().toISOString();
    rt.logs.push({
      seq: rt.lastLogSeq,
      timestamp: resolvedTs,
      source,
      level,
      message: trimmed,
      ...(opts?.replayed ? { replayed: true } : {}),
    });
    if (rt.logs.length > MAX_WORKER_LOG_ENTRIES) {
      rt.logs.splice(0, rt.logs.length - MAX_WORKER_LOG_ENTRIES);
    }
  }

  private setBootPhase(rt: WorkerRuntime, phase: WorkerBootPhase): void {
    const prev = rt.record.bootPhase;
    rt.record.bootPhase = phase;
    rt.record.boot_phase = phase;
    rt.record.updatedAt = new Date().toISOString();
    if (prev !== phase) {
      this.appendLog(rt, 'hub', 'info', `Boot phase: ${phase}`);
    }
  }

  private transition(
    rt: WorkerRuntime,
    to: WorkerState,
    reason?: string,
  ): void {
    const from = rt.record.state;
    assertTransition(rt.record.workerId, from, to);
    rt.record.state = to;
    rt.record.updatedAt = new Date().toISOString();
    if (from !== to) {
      this.emit('state_changed', {
        workerId: rt.record.workerId,
        tenantId: rt.record.tenantId,
        from,
        to,
        reason,
        timestamp: rt.record.updatedAt,
      } satisfies StateTransitionEvent);
      void this.persistWorker(rt).catch(() => undefined);
    }
  }

  private requireWorker(tenantId: string, workerId: string): WorkerRuntime {
    const rt = this.workers.get(workerId);
    if (!rt || rt.record.tenantId !== tenantId) {
      throw new Error(
        `Worker "${workerId}" not found for tenant "${tenantId}"`,
      );
    }
    return rt;
  }
}
