import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
} from '@aws-sdk/lib-dynamodb';
import type { WorkerLogEntry, WorkerRecord } from '../types.js';

export const MAX_PERSISTED_LOG_ENTRIES = 20;
export const MAX_PERSISTED_LOG_MESSAGE_BYTES = 512;
export const MAX_PERSISTED_LOGS_TOTAL_BYTES = 16 * 1024;
export const MAX_PERSISTED_COMPLETED_STEPS = 30;
export const MAX_PERSISTED_STEP_BYTES = 256;
export const MAX_DYNAMODB_ITEM_BYTES = 128 * 1024;

export function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const ellipsis = '...';
  const target = Math.max(0, maxBytes - ellipsis.length);
  const buf = Buffer.from(text, 'utf8');
  let end = Math.min(buf.length, target);
  // Avoid splitting a multi-byte UTF-8 sequence (continuation bytes match 10xxxxxx)
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end--;
  }
  return `${buf.subarray(0, end).toString('utf8')}${ellipsis}`;
}

export function boundPersistedLogs(
  logs?: WorkerLogEntry[],
): WorkerLogEntry[] | undefined {
  if (!Array.isArray(logs) || logs.length === 0) return undefined;
  const tail = logs.slice(-MAX_PERSISTED_LOG_ENTRIES);
  const keptReversed: WorkerLogEntry[] = [];
  let totalBytes = 2; // "[]"

  for (let i = tail.length - 1; i >= 0; i--) {
    const raw = tail[i];
    const bounded: WorkerLogEntry = {
      seq: raw.seq,
      timestamp: raw.timestamp,
      source: raw.source,
      level: raw.level,
      message: truncateUtf8(
        String(raw.message ?? ''),
        MAX_PERSISTED_LOG_MESSAGE_BYTES,
      ),
      ...(raw.replayed ? { replayed: true } : {}),
    };
    const entryBytes = Buffer.byteLength(JSON.stringify(bounded), 'utf8') + 1;
    if (totalBytes + entryBytes > MAX_PERSISTED_LOGS_TOTAL_BYTES) {
      break;
    }
    totalBytes += entryBytes;
    keptReversed.push(bounded);
  }

  keptReversed.reverse();
  return keptReversed.length > 0 ? keptReversed : undefined;
}

export function boundCompletedSteps(steps?: string[]): string[] {
  if (!Array.isArray(steps) || steps.length === 0) return [];
  return steps
    .slice(-MAX_PERSISTED_COMPLETED_STEPS)
    .map((s) => truncateUtf8(String(s ?? ''), MAX_PERSISTED_STEP_BYTES));
}

export function sanitizePersistedWorkerState(
  state: PersistedWorkerState,
): PersistedWorkerState {
  const boundedLogs = boundPersistedLogs(state.logs);
  const sanitized: PersistedWorkerState = {
    ...state,
    record: toPublicWorkerRecord(state.record),
    completedSteps: boundCompletedSteps(state.completedSteps),
    ...(boundedLogs ? { logs: boundedLogs } : {}),
  };
  if (!boundedLogs) {
    delete sanitized.logs;
  }
  return sanitized;
}

export interface PersistedWorkerState {
  record: WorkerRecord;
  cwd: string;
  explicitCwd: boolean;
  vcsRevision: string;
  activeLeases: string[];
  completedSteps: string[];
  artifactUrls: string[];
  sidecarHttpUrl?: string;
  sidecarWsUrl?: string;
  /**
   * Internal-only sidecar Bearer token persisted in KMS-encrypted DynamoDB
   * for Hub restart recovery. NEVER expose in public HTTP responses.
   */
  sidecarAuthToken?: string;
  /** Internal-only VPC private IP for EC2 desktop proxying. NEVER expose publicly. */
  privateIp?: string;
  /** Internal-only remote desktop username. NEVER expose on WorkerRecord. */
  desktopUser?: string;
  /** Internal-only remote desktop password persisted in KMS-encrypted DynamoDB. NEVER expose on WorkerRecord. */
  desktopPassword?: string;
  /** Internal-only worker-scoped board token (`exb_...`). NEVER expose on WorkerRecord. */
  boardToken?: string;
  lastMeteredAt?: string;
  totalBilledSeconds?: number;
  estimatedCostUsd?: number;
  totalCostUsd?: number;
  logs?: WorkerLogEntry[];
}

/**
 * Strips any internal/sensitive fields (such as sidecarAuthToken) and returns
 * a clean, deep-cloned public WorkerRecord safe for HTTP/WS API responses.
 */
export function toPublicWorkerRecord(record: WorkerRecord): WorkerRecord {
  const seq =
    typeof record.latestSnapshotSeq === 'number' &&
    Number.isFinite(record.latestSnapshotSeq)
      ? record.latestSnapshotSeq
      : typeof record.snapshot_seq === 'number' &&
          Number.isFinite(record.snapshot_seq)
        ? record.snapshot_seq
        : typeof record.snapshotSeq === 'number' &&
            Number.isFinite(record.snapshotSeq)
          ? record.snapshotSeq
          : 0;
  const lastSnapshotSaved =
    record.lastSnapshotSaved ?? record.last_snapshot_saved;
  const lastSnapshotError =
    record.lastSnapshotError ?? record.last_snapshot_error;
  const totalBilledSeconds =
    record.totalBilledSeconds ?? record.total_billed_seconds;
  const estimatedCostUsd =
    record.estimatedCostUsd ?? record.estimated_cost_usd;
  const toolCostUsd = record.toolCostUsd ?? record.tool_cost_usd;
  const hourlyRateUsd = record.hourlyRateUsd ?? record.hourly_rate_usd;
  const estimatedStorageUsdMonthly =
    record.estimatedStorageUsdMonthly ?? record.estimated_storage_usd_monthly;
  const lastPushedBranch =
    record.lastPushedBranch ?? record.last_pushed_branch;
  const lastPrUrl = record.lastPrUrl ?? record.last_pr_url;
  const lastPushStatus = record.lastPushStatus ?? record.last_push_status;
  const lastPushAt = record.lastPushAt ?? record.last_push_at;
  const lastPushError = record.lastPushError ?? record.last_push_error;
  const deadlineAt = record.deadlineAt ?? record.deadline_at;
  const ttlWarningSentAt =
    record.ttlWarningSentAt ?? record.ttl_warning_sent_at;
  const lastActivityAt = record.lastActivityAt ?? record.last_activity_at;
  const autoPushBranch = record.autoPushBranch ?? record.auto_push_branch;
  const autoPushCommittedOnly =
    record.autoPushCommittedOnly ?? record.auto_push_committed_only;
  const autoPushCreatePr =
    record.autoPushCreatePr ?? record.auto_push_create_pr;
  const autoPushIntervalMinutes =
    record.autoPushIntervalMinutes ?? record.auto_push_interval_minutes;
  const autoCollectArtifactsDir =
    record.autoCollectArtifactsDir ?? record.auto_collect_artifacts_dir;
  const rawQueue = record.promptQueue ?? record.prompt_queue;
  const normalizedQueue = Array.isArray(rawQueue)
    ? rawQueue.map((item) => ({
        id: item.id,
        prompt: item.prompt,
        ...(item.model ? { model: item.model } : {}),
        ...(item.effort ? { effort: item.effort } : {}),
        queuedAt: item.queuedAt ?? item.queued_at ?? '',
        queued_at: item.queuedAt ?? item.queued_at ?? '',
      }))
    : [];

  const clean: WorkerRecord = {
    workerId: record.workerId,
    tenantId: record.tenantId,
    ...(record.projectId ? { projectId: record.projectId } : {}),
    ...(record.project_id ? { project_id: record.project_id } : {}),
    ...(record.role ? { role: record.role } : {}),
    ...(typeof record.round === 'number' && Number.isFinite(record.round)
      ? { round: record.round }
      : {}),
    ...(record.credentialId ? { credentialId: record.credentialId } : {}),
    ...(record.credential_id ? { credential_id: record.credential_id } : {}),
    ...(record.credential_label
      ? { credential_label: record.credential_label }
      : {}),
    agentProfile: record.agentProfile,
    ...(record.model ? { model: record.model } : {}),
    ...(record.effort ? { effort: record.effort } : {}),
    ...(autoPushBranch
      ? {
          autoPushBranch,
          auto_push_branch: autoPushBranch,
        }
      : {}),
    ...(autoPushCommittedOnly !== undefined
      ? {
          autoPushCommittedOnly,
          auto_push_committed_only: autoPushCommittedOnly,
        }
      : {}),
    ...(autoPushCreatePr !== undefined
      ? {
          autoPushCreatePr,
          auto_push_create_pr: autoPushCreatePr,
        }
      : {}),
    ...(typeof autoPushIntervalMinutes === 'number' &&
    Number.isFinite(autoPushIntervalMinutes)
      ? {
          autoPushIntervalMinutes,
          auto_push_interval_minutes: autoPushIntervalMinutes,
        }
      : {}),
    ...(autoCollectArtifactsDir
      ? {
          autoCollectArtifactsDir,
          auto_collect_artifacts_dir: autoCollectArtifactsDir,
        }
      : {}),
    promptQueue: normalizedQueue,
    prompt_queue: normalizedQueue,
    machineSpec: structuredClone(record.machineSpec),
    ...(record.machineId ? { machineId: record.machineId } : {}),
    ...(record.actualProvider
      ? { actualProvider: record.actualProvider }
      : {}),
    ...(record.actual_provider
      ? { actual_provider: record.actual_provider }
      : {}),
    ...(record.routingReason ? { routingReason: record.routingReason } : {}),
    ...(record.routing_reason ? { routing_reason: record.routing_reason } : {}),
    state: record.state,
    ...(record.bootPhase ? { bootPhase: record.bootPhase } : {}),
    ...(record.boot_phase ? { boot_phase: record.boot_phase } : {}),
    ...(record.errorMessage ? { errorMessage: record.errorMessage } : {}),
    ...(record.error_message ? { error_message: record.error_message } : {}),
    ...(record.acpSessionId ? { acpSessionId: record.acpSessionId } : {}),
    ...(record.resumeMode ? { resumeMode: record.resumeMode } : {}),
    latestSnapshotSeq: seq,
    snapshotSeq: seq,
    snapshot_seq: seq,
    ...(lastSnapshotSaved !== undefined
      ? {
          lastSnapshotSaved,
          last_snapshot_saved: lastSnapshotSaved,
        }
      : {}),
    ...(lastSnapshotError
      ? {
          lastSnapshotError,
          last_snapshot_error: lastSnapshotError,
        }
      : {}),
    ...(typeof totalBilledSeconds === 'number' &&
    Number.isFinite(totalBilledSeconds)
      ? {
          totalBilledSeconds,
          total_billed_seconds: totalBilledSeconds,
        }
      : {}),
    ...(typeof estimatedCostUsd === 'number' &&
    Number.isFinite(estimatedCostUsd)
      ? {
          estimatedCostUsd,
          estimated_cost_usd: estimatedCostUsd,
        }
      : {}),
    ...(typeof toolCostUsd === 'number' && Number.isFinite(toolCostUsd)
      ? {
          toolCostUsd,
          tool_cost_usd: toolCostUsd,
        }
      : {}),
    ...(typeof hourlyRateUsd === 'number' && Number.isFinite(hourlyRateUsd)
      ? {
          hourlyRateUsd,
          hourly_rate_usd: hourlyRateUsd,
        }
      : {}),
    ...(typeof estimatedStorageUsdMonthly === 'number' &&
    Number.isFinite(estimatedStorageUsdMonthly)
      ? {
          estimatedStorageUsdMonthly,
          estimated_storage_usd_monthly: estimatedStorageUsdMonthly,
        }
      : {}),
    ...(lastPushedBranch
      ? {
          lastPushedBranch,
          last_pushed_branch: lastPushedBranch,
        }
      : {}),
    ...(lastPrUrl
      ? {
          lastPrUrl,
          last_pr_url: lastPrUrl,
        }
      : {}),
    ...(lastPushStatus
      ? {
          lastPushStatus,
          last_push_status: lastPushStatus,
        }
      : {}),
    ...(lastPushAt
      ? {
          lastPushAt,
          last_push_at: lastPushAt,
        }
      : {}),
    ...(lastPushError
      ? {
          lastPushError,
          last_push_error: lastPushError,
        }
      : {}),
    ...(deadlineAt
      ? {
          deadlineAt,
          deadline_at: deadlineAt,
        }
      : {}),
    ...(ttlWarningSentAt
      ? {
          ttlWarningSentAt,
          ttl_warning_sent_at: ttlWarningSentAt,
        }
      : {}),
    ...(lastActivityAt
      ? {
          lastActivityAt,
          last_activity_at: lastActivityAt,
        }
      : {}),
    pendingApprovals: structuredClone(record.pendingApprovals ?? []),
    objective: record.objective,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
  return clean;
}

export interface WorkerStore {
  putWorker(state: PersistedWorkerState): Promise<void>;
  getWorker(
    tenantId: string,
    workerId: string,
  ): Promise<PersistedWorkerState | undefined>;
  listWorkersByTenant(tenantId: string): Promise<PersistedWorkerState[]>;
  listAllWorkers(): Promise<PersistedWorkerState[]>;
  deleteWorker(tenantId: string, workerId: string): Promise<void>;
}

export class InMemoryWorkerStore implements WorkerStore {
  private readonly items = new Map<string, PersistedWorkerState>();

  private key(tenantId: string, workerId: string): string {
    return `${tenantId}::${workerId}`;
  }

  async putWorker(state: PersistedWorkerState): Promise<void> {
    this.items.set(
      this.key(state.record.tenantId, state.record.workerId),
      structuredClone(state),
    );
  }

  async getWorker(
    tenantId: string,
    workerId: string,
  ): Promise<PersistedWorkerState | undefined> {
    const found = this.items.get(this.key(tenantId, workerId));
    return found ? structuredClone(found) : undefined;
  }

  async listWorkersByTenant(tenantId: string): Promise<PersistedWorkerState[]> {
    const result: PersistedWorkerState[] = [];
    for (const item of this.items.values()) {
      if (item.record.tenantId === tenantId) {
        result.push(structuredClone(item));
      }
    }
    return result;
  }

  async listAllWorkers(): Promise<PersistedWorkerState[]> {
    return Array.from(this.items.values()).map((item) => structuredClone(item));
  }

  async deleteWorker(tenantId: string, workerId: string): Promise<void> {
    this.items.delete(this.key(tenantId, workerId));
  }
}

export interface DynamoDbWorkerStoreConfig {
  tableName: string;
  region: string;
  docClient?: Pick<DynamoDBDocumentClient, 'send'>;
}

/**
 * Persists logical worker records and internal runtime recovery metadata in
 * DynamoDB table `exorig-workers` (PK `tenant_id`, SK `worker_id`, GSI `by-machine` on `machine_id`).
 */
export class DynamoDbWorkerStore implements WorkerStore {
  private readonly tableName: string;
  private readonly doc: Pick<DynamoDBDocumentClient, 'send'>;

  constructor(config: DynamoDbWorkerStoreConfig) {
    this.tableName = config.tableName;
    this.doc =
      config.docClient ??
      DynamoDBDocumentClient.from(
        new DynamoDBClient({ region: config.region }),
        { marshallOptions: { removeUndefinedValues: true } },
      );
  }

  async putWorker(state: PersistedWorkerState): Promise<void> {
    const bounded = sanitizePersistedWorkerState(state);
    const pub = bounded.record;
    const item: Record<string, unknown> = {
      tenant_id: pub.tenantId,
      worker_id: pub.workerId,
      state: pub.state,
      latest_snapshot_seq: pub.latestSnapshotSeq,
      updated_at: pub.updatedAt,
      created_at: pub.createdAt,
      record: pub,
      cwd: bounded.cwd,
      explicit_cwd: bounded.explicitCwd,
      vcs_revision: bounded.vcsRevision,
      active_leases: bounded.activeLeases,
      completed_steps: bounded.completedSteps,
      artifact_urls: bounded.artifactUrls,
    };
    if (Array.isArray(bounded.logs) && bounded.logs.length > 0) {
      item.logs = bounded.logs;
    }
    if (pub.machineId && pub.machineId.trim().length > 0) {
      item.machine_id = pub.machineId;
    }
    if (pub.acpSessionId) {
      item.acp_session_id = pub.acpSessionId;
    }
    if (bounded.sidecarHttpUrl) {
      item.sidecar_http_url = bounded.sidecarHttpUrl;
    }
    if (bounded.sidecarWsUrl) {
      item.sidecar_ws_url = bounded.sidecarWsUrl;
    }
    if (bounded.sidecarAuthToken) {
      item.sidecar_auth_token = bounded.sidecarAuthToken;
    }
    if (bounded.privateIp) {
      item.private_ip = bounded.privateIp;
    }
    if (bounded.desktopUser) {
      item.desktop_user = bounded.desktopUser;
    }
    if (bounded.desktopPassword) {
      item.desktop_password = bounded.desktopPassword;
    }
    if (bounded.boardToken) {
      item.board_token = bounded.boardToken;
    }
    if (bounded.lastMeteredAt) {
      item.last_metered_at = bounded.lastMeteredAt;
    }
    if (typeof bounded.totalBilledSeconds === 'number') {
      item.total_billed_seconds = bounded.totalBilledSeconds;
    }
    const estCost = bounded.estimatedCostUsd ?? bounded.totalCostUsd;
    if (typeof estCost === 'number') {
      item.estimated_cost_usd = estCost;
      item.total_cost_usd = estCost;
    }

    // Defensive DynamoDB size guard: drop logs (and trim secondary arrays if ever needed)
    // so persisted items can mathematically never exceed DynamoDB's 400 KB limit.
    if (
      Buffer.byteLength(JSON.stringify(item), 'utf8') > MAX_DYNAMODB_ITEM_BYTES
    ) {
      delete item.logs;
    }
    if (
      Buffer.byteLength(JSON.stringify(item), 'utf8') > MAX_DYNAMODB_ITEM_BYTES
    ) {
      item.completed_steps = [];
      item.artifact_urls = [];
    }

    await this.doc.send(
      new PutCommand({
        TableName: this.tableName,
        Item: item,
      }),
    );
  }

  async getWorker(
    tenantId: string,
    workerId: string,
  ): Promise<PersistedWorkerState | undefined> {
    const res = await this.doc.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { tenant_id: tenantId, worker_id: workerId },
      }),
    );
    if (!res.Item) return undefined;
    return this.fromItem(res.Item);
  }

  async listWorkersByTenant(tenantId: string): Promise<PersistedWorkerState[]> {
    const items: PersistedWorkerState[] = [];
    let exclusiveStartKey: Record<string, unknown> | undefined;

    do {
      const res = await this.doc.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: 'tenant_id = :tid',
          ExpressionAttributeValues: { ':tid': tenantId },
          ExclusiveStartKey: exclusiveStartKey,
        }),
      );
      for (const raw of res.Items ?? []) {
        const parsed = this.fromItem(raw);
        if (parsed) items.push(parsed);
      }
      exclusiveStartKey = res.LastEvaluatedKey as
        | Record<string, unknown>
        | undefined;
    } while (exclusiveStartKey);

    return items;
  }

  async listAllWorkers(): Promise<PersistedWorkerState[]> {
    const items: PersistedWorkerState[] = [];
    let exclusiveStartKey: Record<string, unknown> | undefined;

    do {
      const res = await this.doc.send(
        new ScanCommand({
          TableName: this.tableName,
          ExclusiveStartKey: exclusiveStartKey,
        }),
      );
      for (const raw of res.Items ?? []) {
        const parsed = this.fromItem(raw);
        if (parsed) items.push(parsed);
      }
      exclusiveStartKey = res.LastEvaluatedKey as
        | Record<string, unknown>
        | undefined;
    } while (exclusiveStartKey);

    return items;
  }

  async deleteWorker(tenantId: string, workerId: string): Promise<void> {
    await this.doc.send(
      new DeleteCommand({
        TableName: this.tableName,
        Key: { tenant_id: tenantId, worker_id: workerId },
      }),
    );
  }

  private fromItem(
    raw: Record<string, unknown>,
  ): PersistedWorkerState | undefined {
    const rec = raw.record as WorkerRecord | undefined;
    if (!rec || !rec.workerId || !rec.tenantId) {
      return undefined;
    }
    const pubRecord = toPublicWorkerRecord(rec);
    if (
      typeof raw.latest_snapshot_seq === 'number' &&
      Number.isFinite(raw.latest_snapshot_seq) &&
      raw.latest_snapshot_seq > pubRecord.latestSnapshotSeq
    ) {
      pubRecord.latestSnapshotSeq = raw.latest_snapshot_seq;
      pubRecord.snapshotSeq = raw.latest_snapshot_seq;
      pubRecord.snapshot_seq = raw.latest_snapshot_seq;
    }
    if (!pubRecord.acpSessionId && typeof raw.acp_session_id === 'string') {
      pubRecord.acpSessionId = raw.acp_session_id;
    }
    const estCost =
      typeof raw.estimated_cost_usd === 'number'
        ? raw.estimated_cost_usd
        : typeof raw.total_cost_usd === 'number'
          ? raw.total_cost_usd
          : undefined;
    const billedSec =
      typeof raw.total_billed_seconds === 'number'
        ? raw.total_billed_seconds
        : undefined;
    if (billedSec !== undefined && pubRecord.totalBilledSeconds === undefined) {
      pubRecord.totalBilledSeconds = billedSec;
      pubRecord.total_billed_seconds = billedSec;
    }
    if (estCost !== undefined && pubRecord.estimatedCostUsd === undefined) {
      pubRecord.estimatedCostUsd = estCost;
      pubRecord.estimated_cost_usd = estCost;
    }
    return {
      record: pubRecord,
      cwd: typeof raw.cwd === 'string' ? raw.cwd : '/workspace',
      explicitCwd: Boolean(raw.explicit_cwd),
      vcsRevision:
        typeof raw.vcs_revision === 'string' ? raw.vcs_revision : 'rev-initial',
      activeLeases: Array.isArray(raw.active_leases)
        ? (raw.active_leases as string[])
        : [],
      completedSteps: Array.isArray(raw.completed_steps)
        ? (raw.completed_steps as string[])
        : [],
      artifactUrls: Array.isArray(raw.artifact_urls)
        ? (raw.artifact_urls as string[])
        : [],
      sidecarHttpUrl:
        typeof raw.sidecar_http_url === 'string'
          ? raw.sidecar_http_url
          : undefined,
      sidecarWsUrl:
        typeof raw.sidecar_ws_url === 'string'
          ? raw.sidecar_ws_url
          : undefined,
      sidecarAuthToken:
        typeof raw.sidecar_auth_token === 'string'
          ? raw.sidecar_auth_token
          : undefined,
      privateIp:
        typeof raw.private_ip === 'string' ? raw.private_ip : undefined,
      desktopUser:
        typeof raw.desktop_user === 'string' ? raw.desktop_user : undefined,
      desktopPassword:
        typeof raw.desktop_password === 'string'
          ? raw.desktop_password
          : undefined,
      boardToken:
        typeof raw.board_token === 'string' ? raw.board_token : undefined,
      lastMeteredAt:
        typeof raw.last_metered_at === 'string'
          ? raw.last_metered_at
          : undefined,
      totalBilledSeconds:
        typeof raw.total_billed_seconds === 'number'
          ? raw.total_billed_seconds
          : undefined,
      estimatedCostUsd: estCost,
      totalCostUsd: estCost,
      logs: Array.isArray(raw.logs) ? (raw.logs as WorkerLogEntry[]) : undefined,
    };
  }
}
