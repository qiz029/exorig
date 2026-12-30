import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { assertBoardPayloadSafe } from './secret-guard.js';
import {
  InMemoryBoardStore,
  normalizeRoundState,
  type BoardStore,
} from './store.js';
import {
  BoardError,
  type BoardActiveWorkerSummary,
  type BoardActor,
  type BoardEvent,
  type BoardEventType,
  type BoardPathLock,
  type BoardRoundState,
  type BoardStateProjection,
  type BoardTask,
  type BoardTaskSubmission,
  type PublicBoardPathLock,
  type PublicBoardTask,
} from './types.js';

const SYSTEM_ACTOR_ID = 'system:exorig';
const DEFAULT_LEASE_TTL_SEC = 600;
const MIN_LEASE_TTL_SEC = 60;
const MAX_LEASE_TTL_SEC = 3600;

export function toPublicBoardTask(task: BoardTask): PublicBoardTask {
  const { lease_token: _ignored, ...pub } = task;
  const copy = structuredClone(pub);
  if (copy.submission_summary) {
    copy.summary = copy.submission_summary;
  }
  return copy;
}

export function toPublicBoardPathLock(lock: BoardPathLock): PublicBoardPathLock {
  const { lease_token: _ignored, ...pub } = lock;
  return structuredClone(pub);
}

export function normalizeLockPaths(paths?: string[]): string[] {
  if (!Array.isArray(paths) || paths.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of paths) {
    if (typeof raw !== 'string') continue;
    const cleaned = raw
      .trim()
      .replaceAll('\\', '/')
      .replace(/^(\.\/)+/, '')
      .replace(/^\/+/, '')
      .replace(/\/+/g, '/')
      .replace(/\/+$/, '');
    if (!cleaned) continue;
    if (cleaned.includes('\0') || cleaned.split('/').includes('..')) {
      throw new BoardError(
        `Invalid lock path "${raw}": path traversal is forbidden`,
        400,
        'invalid_lock_path',
      );
    }
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  return out;
}

export interface BoardServiceConfig {
  store?: BoardStore;
  /** Optional provider returning active workers for a project (for GET /board/state). */
  listActiveWorkers?: (
    tenantId: string,
    projectId: string,
  ) => BoardActiveWorkerSummary[];
  /** Optional check returning true if tenant monthly budget hard-stop is triggered. */
  isTenantBudgetExceeded?: (tenantId: string) => Promise<boolean>;
  /** Optional callback invoked when a project round reaches 100% of its budget cap. */
  onRoundBudgetExceeded?: (info: {
    tenantId: string;
    projectId: string;
    round: number;
    roundState: BoardRoundState;
  }) => Promise<void> | void;
}

export interface PostBoardEventInput {
  type?: 'note' | 'event.corrected';
  message: string;
  corrects_seq?: number;
  task_id?: string;
  round?: number;
  artifact_urls?: string[];
  idempotency_key?: string;
}

export interface CreateBoardTaskInput {
  title: string;
  description?: string;
  round?: number;
  base_revision?: string;
  lock_paths?: string[];
  artifact_urls?: string[];
  idempotency_key?: string;
}

export interface ClaimBoardTaskInput {
  lease_ttl_sec?: number;
  lock_paths?: string[];
  idempotency_key?: string;
}

export interface RenewBoardTaskInput {
  lease_token: string;
  lease_ttl_sec?: number;
}

export interface ReleaseBoardTaskInput {
  lease_token?: string;
  reason?: string;
  idempotency_key?: string;
}

export interface SubmitBoardTaskInput {
  lease_token?: string;
  summary: string;
  branch?: string;
  commit?: string;
  submitted_revision?: string;
  artifact_urls?: string[];
  idempotency_key?: string;
}

export interface AcquireBoardLocksInput {
  paths: string[];
  task_id?: string;
  lease_ttl_sec?: number;
  idempotency_key?: string;
}

export interface ReleaseBoardLocksInput {
  paths?: string[];
  lease_token?: string;
  task_id?: string;
}

export interface ReviewBoardTaskInput {
  decision: 'approved' | 'rejected' | 'cancelled';
  note?: string;
  reopen?: boolean;
  revision?: number;
  expected_revision?: number;
  commit?: string;
  expected_commit?: string;
  idempotency_key?: string;
}

export interface ManageBoardRoundInput {
  action: 'start' | 'pause' | 'resume' | 'set_budget';
  round?: number;
  budget_usd?: number;
  note?: string;
  idempotency_key?: string;
}

function clampLeaseTtl(raw: number | undefined): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return DEFAULT_LEASE_TTL_SEC;
  }
  return Math.min(
    MAX_LEASE_TTL_SEC,
    Math.max(MIN_LEASE_TTL_SEC, Math.floor(raw)),
  );
}

function normalizeArtifactUrls(urls?: string[]): string[] | undefined {
  if (!Array.isArray(urls)) return undefined;
  const clean = urls
    .map((u) => (typeof u === 'string' ? u.trim() : ''))
    .filter((u) => u.length > 0);
  return clean.length > 0 ? clean : undefined;
}

export class BoardService extends EventEmitter {
  private readonly store: BoardStore;
  private listActiveWorkers?: BoardServiceConfig['listActiveWorkers'];
  private isTenantBudgetExceeded?: BoardServiceConfig['isTenantBudgetExceeded'];
  private onRoundBudgetExceeded?: BoardServiceConfig['onRoundBudgetExceeded'];

  constructor(config: BoardServiceConfig = {}) {
    super();
    this.store = config.store ?? new InMemoryBoardStore();
    this.listActiveWorkers = config.listActiveWorkers;
    this.isTenantBudgetExceeded = config.isTenantBudgetExceeded;
    this.onRoundBudgetExceeded = config.onRoundBudgetExceeded;
  }

  setHooks(hooks: {
    listActiveWorkers?: BoardServiceConfig['listActiveWorkers'];
    isTenantBudgetExceeded?: BoardServiceConfig['isTenantBudgetExceeded'];
    onRoundBudgetExceeded?: BoardServiceConfig['onRoundBudgetExceeded'];
  }): void {
    if (hooks.listActiveWorkers) {
      this.listActiveWorkers = hooks.listActiveWorkers;
    }
    if (hooks.isTenantBudgetExceeded) {
      this.isTenantBudgetExceeded = hooks.isTenantBudgetExceeded;
    }
    if (hooks.onRoundBudgetExceeded) {
      this.onRoundBudgetExceeded = hooks.onRoundBudgetExceeded;
    }
  }

  private assertProjectAccess(actor: BoardActor, projectId: string): void {
    if (!projectId || !projectId.trim()) {
      throw new BoardError('project_id is required', 400, 'invalid_project');
    }
    if (actor.boundProjectId && actor.boundProjectId !== projectId) {
      throw new BoardError(
        `Worker token is bound to project "${actor.boundProjectId}" and cannot access project "${projectId}"`,
        403,
        'cross_project_forbidden',
      );
    }
  }

  private assertOwnerOrForeman(actor: BoardActor, action: string): void {
    if (actor.actorRole !== 'owner' && actor.actorRole !== 'foreman') {
      throw new BoardError(
        `Role "${actor.actorRole}" is not authorized to ${action} (requires owner or foreman)`,
        403,
        'forbidden',
      );
    }
  }

  private async ensureRoundState(
    tenantId: string,
    projectId: string,
    round: number,
  ): Promise<BoardRoundState> {
    const existing = await this.store.getRound(tenantId, projectId, round);
    if (existing) return normalizeRoundState(existing);
    const now = new Date().toISOString();
    return normalizeRoundState({
      round,
      paused: false,
      spent_usd: 0,
      machine_spent_usd: 0,
      tool_spent_usd: 0,
      total_spent_usd: 0,
      started_at: now,
      updated_at: now,
    });
  }

  async getCurrentRound(tenantId: string, projectId: string): Promise<number> {
    const meta = await this.store.getMeta(tenantId, projectId);
    return meta.current_round;
  }

  async findActiveClaimedTaskIdForWorker(
    tenantId: string,
    projectId: string,
    workerId: string,
    round?: number,
  ): Promise<string | undefined> {
    if (!projectId || !workerId) return undefined;
    const tasks = await this.store.listTasks(tenantId, projectId);
    const matches = tasks.filter(
      (t) =>
        t.status === 'claimed' &&
        (t.owner_worker_id === workerId ||
          t.owner_worker_id === `worker:${workerId}`),
    );
    if (matches.length === 0) return undefined;
    if (round !== undefined) {
      const sameRound = matches.find((t) => t.round === round);
      if (sameRound) return sameRound.task_id;
    }
    return matches[matches.length - 1]?.task_id;
  }

  async assertRoundCanSpend(
    tenantId: string,
    projectId: string,
    round?: number,
    additionalUsd = 0,
  ): Promise<{ round: number; roundState: BoardRoundState }> {
    const meta = await this.store.getMeta(tenantId, projectId);
    const targetRound =
      typeof round === 'number' && Number.isInteger(round) && round > 0
        ? round
        : meta.current_round;
    const roundState = await this.ensureRoundState(
      tenantId,
      projectId,
      targetRound,
    );
    const extra =
      typeof additionalUsd === 'number' &&
      Number.isFinite(additionalUsd) &&
      additionalUsd > 0
        ? additionalUsd
        : 0;
    if (
      typeof roundState.budget_usd === 'number' &&
      roundState.budget_usd > 0 &&
      (roundState.total_spent_usd >= roundState.budget_usd ||
        (extra > 0 && roundState.total_spent_usd + extra > roundState.budget_usd))
    ) {
      throw new BoardError(
        `Round ${targetRound} budget exceeded ($${roundState.total_spent_usd.toFixed(2)} / $${roundState.budget_usd.toFixed(2)}${extra > 0 ? `, requested +$${extra.toFixed(4)}` : ''})`,
        402,
        'round_budget_exceeded',
        {
          round: targetRound,
          budget_usd: roundState.budget_usd,
          spent_usd: roundState.total_spent_usd,
          total_spent_usd: roundState.total_spent_usd,
          machine_spent_usd: roundState.machine_spent_usd,
          tool_spent_usd: roundState.tool_spent_usd,
          ...(extra > 0 ? { additional_usd: extra } : {}),
        },
      );
    }
    return { round: targetRound, roundState };
  }

  private emitIfNew(event: BoardEvent, deduplicated: boolean): void {
    if (!deduplicated) {
      this.emit('board_event', event);
    }
  }

  async postEvent(
    actor: BoardActor,
    projectId: string,
    input: PostBoardEventInput,
  ): Promise<{ event: BoardEvent; deduplicated: boolean }> {
    this.assertProjectAccess(actor, projectId);
    assertBoardPayloadSafe(input);

    const type: 'note' | 'event.corrected' =
      input.type === 'event.corrected' || input.corrects_seq !== undefined
        ? 'event.corrected'
        : 'note';
    const message = (input.message ?? '').trim();
    if (!message) {
      throw new BoardError('message is required', 400, 'invalid_input');
    }

    const meta = await this.store.getMeta(actor.tenantId, projectId);
    let correctsSeq: number | undefined;
    if (type === 'event.corrected') {
      const c = Number(input.corrects_seq);
      if (!Number.isInteger(c) || c < 1 || c > meta.head_seq) {
        throw new BoardError(
          `corrects_seq must reference an existing sequence number (1..${meta.head_seq})`,
          400,
          'invalid_corrects_seq',
        );
      }
      correctsSeq = c;
    }

    const artifactUrls = normalizeArtifactUrls(input.artifact_urls);
    const idempKey = input.idempotency_key?.trim() || undefined;
    const taskId = input.task_id?.trim() || undefined;
    const targetRound =
      typeof input.round === 'number' && Number.isInteger(input.round) && input.round > 0
        ? input.round
        : meta.current_round;

    const result = await this.store.appendEventAtomic(
      actor.tenantId,
      projectId,
      (seq, currentRound) => ({
        seq,
        tenant_id: actor.tenantId,
        project_id: projectId,
        type,
        timestamp: new Date().toISOString(),
        actor_id: actor.actorId,
        actor_role: actor.actorRole,
        round: targetRound || currentRound,
        ...(taskId ? { task_id: taskId } : {}),
        message,
        ...(correctsSeq !== undefined ? { corrects_seq: correctsSeq } : {}),
        ...(artifactUrls ? { artifact_urls: artifactUrls } : {}),
        ...(idempKey ? { idempotency_key: idempKey } : {}),
      }),
      { idempotencyKey: idempKey },
    );

    this.emitIfNew(result.event, result.deduplicated);
    return { event: result.event, deduplicated: result.deduplicated };
  }

  async createTask(
    actor: BoardActor,
    projectId: string,
    input: CreateBoardTaskInput,
  ): Promise<{ task: PublicBoardTask; event: BoardEvent; deduplicated: boolean }> {
    this.assertProjectAccess(actor, projectId);
    this.assertOwnerOrForeman(actor, 'create board tasks');
    assertBoardPayloadSafe(input);

    const title = (input.title ?? '').trim();
    if (!title) {
      throw new BoardError('title is required', 400, 'invalid_input');
    }
    const description = input.description?.trim() || undefined;
    const baseRevision = input.base_revision?.trim() || undefined;
    const lockPaths = normalizeLockPaths(input.lock_paths);
    const artifactUrls = normalizeArtifactUrls(input.artifact_urls);
    const idempKey = input.idempotency_key?.trim() || undefined;

    const meta = await this.store.getMeta(actor.tenantId, projectId);
    const round =
      typeof input.round === 'number' && Number.isInteger(input.round) && input.round > 0
        ? input.round
        : meta.current_round;
    const now = new Date().toISOString();
    const taskId = `tsk-${crypto.randomBytes(5).toString('hex')}`;

    const newTask: BoardTask = {
      task_id: taskId,
      tenant_id: actor.tenantId,
      project_id: projectId,
      title,
      ...(description ? { description } : {}),
      ...(baseRevision ? { base_revision: baseRevision } : {}),
      ...(lockPaths.length > 0 ? { lock_paths: lockPaths } : {}),
      status: 'open',
      round,
      created_by: actor.actorId,
      created_at: now,
      updated_at: now,
      lease_version: 1,
      ...(artifactUrls ? { artifact_urls: artifactUrls } : {}),
    };

    const res = await this.store.appendEventAtomic(
      actor.tenantId,
      projectId,
      (seq) => ({
        seq,
        tenant_id: actor.tenantId,
        project_id: projectId,
        type: 'task.created',
        timestamp: now,
        actor_id: actor.actorId,
        actor_role: actor.actorRole,
        round,
        task_id: taskId,
        message: `Task created: ${title}`,
        ...(artifactUrls ? { artifact_urls: artifactUrls } : {}),
        ...(idempKey ? { idempotency_key: idempKey } : {}),
        data: {
          title,
          ...(description ? { description } : {}),
          ...(baseRevision ? { base_revision: baseRevision } : {}),
          ...(lockPaths.length > 0 ? { lock_paths: lockPaths } : {}),
        },
      }),
      {
        idempotencyKey: idempKey,
        taskUpsert: newTask,
        expectedTaskVersion: -1,
      },
    );

    this.emitIfNew(res.event, res.deduplicated);
    const task = res.task ?? newTask;
    return {
      task: toPublicBoardTask(task),
      event: res.event,
      deduplicated: res.deduplicated,
    };
  }

  async claimTask(
    actor: BoardActor,
    projectId: string,
    taskId: string,
    input: ClaimBoardTaskInput = {},
    nowMs = Date.now(),
  ): Promise<{
    task: PublicBoardTask;
    lease_token: string;
    lease_expires_at: string;
    acquired_locks?: PublicBoardPathLock[];
    event: BoardEvent;
    deduplicated: boolean;
  }> {
    this.assertProjectAccess(actor, projectId);
    assertBoardPayloadSafe(input);

    const idempKey = input.idempotency_key?.trim() || undefined;
    if (idempKey) {
      const existing = await this.store.findIdempotency(
        actor.tenantId,
        projectId,
        idempKey,
      );
      if (existing && existing.task_id) {
        const t = await this.store.getTask(
          actor.tenantId,
          projectId,
          existing.task_id,
        );
        if (t) {
          return {
            task: toPublicBoardTask(t),
            lease_token: existing.lease_token ?? t.lease_token ?? '',
            lease_expires_at: t.lease_expires_at ?? '',
            event: existing.event,
            deduplicated: true,
          };
        }
      }
    }

    // Lazily reclaim any expired lease on this task before attempting claim
    await this.reclaimTaskIfExpired(actor.tenantId, projectId, taskId, nowMs);

    const task = await this.store.getTask(actor.tenantId, projectId, taskId);
    if (!task) {
      throw new BoardError(`Task "${taskId}" not found`, 404, 'not_found');
    }

    // Enforce round pause and round/tenant budget gates
    const roundState = await this.ensureRoundState(
      actor.tenantId,
      projectId,
      task.round,
    );
    if (roundState.paused) {
      throw new BoardError(
        `Round ${task.round} is paused; new task claims are blocked`,
        409,
        'round_paused',
      );
    }
    if (
      typeof roundState.budget_usd === 'number' &&
      roundState.budget_usd > 0 &&
      roundState.spent_usd >= roundState.budget_usd
    ) {
      await this.emitBudgetExceededOnce(actor.tenantId, projectId, roundState);
      throw new BoardError(
        `Round ${task.round} budget exceeded ($${roundState.spent_usd.toFixed(2)} / $${roundState.budget_usd.toFixed(2)})`,
        409,
        'round_budget_exceeded',
      );
    }
    if (
      this.isTenantBudgetExceeded &&
      (await this.isTenantBudgetExceeded(actor.tenantId))
    ) {
      throw new BoardError(
        'Tenant monthly budget cap exceeded; new task claims are blocked',
        409,
        'round_budget_exceeded',
      );
    }

    const ownerId = actor.workerId ?? actor.actorId;
    const canClaimRejected =
      task.status === 'rejected' &&
      (actor.actorRole === 'owner' ||
        actor.actorRole === 'foreman' ||
        (Boolean(task.submitted_by) && task.submitted_by === ownerId) ||
        (Boolean(task.owner_worker_id) && task.owner_worker_id === ownerId));

    if (task.status !== 'open' && !canClaimRejected) {
      if (task.status === 'rejected') {
        throw new BoardError(
          `Only the original submitter or owner/foreman can re-claim rejected task "${taskId}"`,
          403,
          'not_original_submitter',
        );
      }
      throw new BoardError(
        `Task "${taskId}" cannot be claimed (current status: ${task.status}${task.owner_worker_id ? `, owner: ${task.owner_worker_id}` : ''})`,
        409,
        'task_already_claimed',
      );
    }

    const ttlSec = clampLeaseTtl(input.lease_ttl_sec);
    const nowIso = new Date(nowMs).toISOString();
    const expiresIso = new Date(nowMs + ttlSec * 1_000).toISOString();
    const leaseToken = `lse_${crypto.randomBytes(16).toString('hex')}`;

    // Atomically acquire all lock_paths declared on task or claim request
    const requestedLockPaths = normalizeLockPaths([
      ...(task.lock_paths ?? []),
      ...(input.lock_paths ?? []),
    ]);
    const lockUpserts = await this.prepareLockAcquisitions(
      actor.tenantId,
      projectId,
      requestedLockPaths,
      ownerId,
      leaseToken,
      expiresIso,
      nowMs,
      taskId,
    );

    const updatedTask: BoardTask = {
      ...task,
      ...(requestedLockPaths.length > 0 ? { lock_paths: requestedLockPaths } : {}),
      status: 'claimed',
      owner_worker_id: ownerId,
      lease_token: leaseToken,
      lease_expires_at: expiresIso,
      lease_version: task.lease_version + 1,
      updated_at: nowIso,
    };

    const res = await this.store.appendEventAtomic(
      actor.tenantId,
      projectId,
      (seq) => ({
        seq,
        tenant_id: actor.tenantId,
        project_id: projectId,
        type: 'task.claimed',
        timestamp: nowIso,
        actor_id: actor.actorId,
        actor_role: actor.actorRole,
        round: task.round,
        task_id: taskId,
        message: `Task claimed by ${ownerId} (lease ${ttlSec}s)`,
        ...(idempKey ? { idempotency_key: idempKey } : {}),
        data: {
          owner_worker_id: ownerId,
          lease_expires_at: expiresIso,
          lease_ttl_sec: ttlSec,
          ...(requestedLockPaths.length > 0
            ? { lock_paths: requestedLockPaths }
            : {}),
        },
      }),
      {
        idempotencyKey: idempKey,
        taskUpsert: updatedTask,
        expectedTaskVersion: task.lease_version,
        leaseTokenForIdempotency: leaseToken,
        ...(lockUpserts.length > 0 ? { lockUpserts } : {}),
      },
    );

    this.emitIfNew(res.event, res.deduplicated);
    const finalTask = res.task ?? updatedTask;
    return {
      task: toPublicBoardTask(finalTask),
      lease_token: res.leaseToken ?? leaseToken,
      lease_expires_at: finalTask.lease_expires_at ?? expiresIso,
      ...(lockUpserts.length > 0
        ? { acquired_locks: lockUpserts.map((u) => toPublicBoardPathLock(u.lock)) }
        : {}),
      event: res.event,
      deduplicated: res.deduplicated,
    };
  }

  async renewLease(
    actor: BoardActor,
    projectId: string,
    taskId: string,
    input: RenewBoardTaskInput,
    nowMs = Date.now(),
  ): Promise<{
    task: PublicBoardTask;
    lease_token: string;
    lease_expires_at: string;
    event: BoardEvent;
  }> {
    this.assertProjectAccess(actor, projectId);
    assertBoardPayloadSafe(input);

    const task = await this.store.getTask(actor.tenantId, projectId, taskId);
    if (!task) {
      throw new BoardError(`Task "${taskId}" not found`, 404, 'not_found');
    }
    if (task.status !== 'claimed' || !task.lease_token || !task.lease_expires_at) {
      throw new BoardError(
        `Task "${taskId}" does not hold an active lease`,
        409,
        'lease_mismatch',
      );
    }

    const expiresMs = Date.parse(task.lease_expires_at);
    if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
      await this.reclaimTaskIfExpired(actor.tenantId, projectId, taskId, nowMs);
      throw new BoardError(
        `Lease for task "${taskId}" has expired`,
        409,
        'lease_expired',
      );
    }

    const callerId = actor.workerId ?? actor.actorId;
    if (task.lease_token !== input.lease_token || task.owner_worker_id !== callerId) {
      throw new BoardError(
        `Lease token or owner mismatch for task "${taskId}"`,
        409,
        'lease_mismatch',
      );
    }

    const ttlSec = clampLeaseTtl(input.lease_ttl_sec);
    const nowIso = new Date(nowMs).toISOString();
    const newExpiresIso = new Date(nowMs + ttlSec * 1_000).toISOString();

    const updatedTask: BoardTask = {
      ...task,
      lease_expires_at: newExpiresIso,
      lease_version: task.lease_version + 1,
      updated_at: nowIso,
    };

    const existingTaskLocks = (
      await this.store.listLocks(actor.tenantId, projectId)
    ).filter((l) => l.task_id === taskId);
    const renewedLockUpserts = existingTaskLocks.map((l) => ({
      lock: {
        ...l,
        lease_expires_at: newExpiresIso,
        lock_version: l.lock_version + 1,
      },
      expectedLockVersion: l.lock_version,
    }));

    const res = await this.store.appendEventAtomic(
      actor.tenantId,
      projectId,
      (seq) => ({
        seq,
        tenant_id: actor.tenantId,
        project_id: projectId,
        type: 'task.lease_renewed',
        timestamp: nowIso,
        actor_id: actor.actorId,
        actor_role: actor.actorRole,
        round: task.round,
        task_id: taskId,
        message: `Lease renewed for ${ttlSec}s`,
        data: { lease_expires_at: newExpiresIso, lease_ttl_sec: ttlSec },
      }),
      {
        taskUpsert: updatedTask,
        expectedTaskVersion: task.lease_version,
        ...(renewedLockUpserts.length > 0
          ? { lockUpserts: renewedLockUpserts }
          : {}),
      },
    );

    this.emitIfNew(res.event, res.deduplicated);
    return {
      task: toPublicBoardTask(res.task ?? updatedTask),
      lease_token: task.lease_token,
      lease_expires_at: newExpiresIso,
      event: res.event,
    };
  }

  async releaseTask(
    actor: BoardActor,
    projectId: string,
    taskId: string,
    input: ReleaseBoardTaskInput = {},
    nowMs = Date.now(),
  ): Promise<{ task: PublicBoardTask; event: BoardEvent; deduplicated: boolean }> {
    this.assertProjectAccess(actor, projectId);
    assertBoardPayloadSafe(input);

    const idempKey = input.idempotency_key?.trim() || undefined;
    if (idempKey) {
      const dup = await this.store.findIdempotency(
        actor.tenantId,
        projectId,
        idempKey,
      );
      if (dup && dup.task_id) {
        const t = await this.store.getTask(
          actor.tenantId,
          projectId,
          dup.task_id,
        );
        if (t) {
          return {
            task: toPublicBoardTask(t),
            event: dup.event,
            deduplicated: true,
          };
        }
      }
    }

    const task = await this.store.getTask(actor.tenantId, projectId, taskId);
    if (!task) {
      throw new BoardError(`Task "${taskId}" not found`, 404, 'not_found');
    }
    if (task.status !== 'claimed') {
      throw new BoardError(
        `Task "${taskId}" is not currently claimed (status: ${task.status})`,
        409,
        'lease_mismatch',
      );
    }

    const isPrivileged =
      actor.actorRole === 'owner' || actor.actorRole === 'foreman';
    if (!isPrivileged) {
      const callerId = actor.workerId ?? actor.actorId;
      if (!input.lease_token || task.lease_token !== input.lease_token || task.owner_worker_id !== callerId) {
        throw new BoardError(
          `Worker must supply matching lease_token to release task "${taskId}"`,
          409,
          'lease_mismatch',
        );
      }
    }

    const nowIso = new Date(nowMs).toISOString();
    const reason = input.reason?.trim() || 'released';
    const updatedTask: BoardTask = {
      ...task,
      status: 'open',
      owner_worker_id: undefined,
      lease_token: undefined,
      lease_expires_at: undefined,
      lease_version: task.lease_version + 1,
      updated_at: nowIso,
    };

    const locksToRelease = (
      await this.store.listLocks(actor.tenantId, projectId)
    )
      .filter((l) => l.task_id === taskId)
      .map((l) => l.path);

    const res = await this.store.appendEventAtomic(
      actor.tenantId,
      projectId,
      (seq) => ({
        seq,
        tenant_id: actor.tenantId,
        project_id: projectId,
        type: 'task.released',
        timestamp: nowIso,
        actor_id: actor.actorId,
        actor_role: actor.actorRole,
        round: task.round,
        task_id: taskId,
        message: `Task released back to open: ${reason}`,
        ...(idempKey ? { idempotency_key: idempKey } : {}),
        data: { reason, previous_owner: task.owner_worker_id },
      }),
      {
        idempotencyKey: idempKey,
        taskUpsert: updatedTask,
        expectedTaskVersion: task.lease_version,
        ...(locksToRelease.length > 0 ? { lockDeletes: locksToRelease } : {}),
      },
    );

    this.emitIfNew(res.event, res.deduplicated);
    return {
      task: toPublicBoardTask(res.task ?? updatedTask),
      event: res.event,
      deduplicated: res.deduplicated,
    };
  }

  async submitTask(
    actor: BoardActor,
    projectId: string,
    taskId: string,
    input: SubmitBoardTaskInput,
    nowMs = Date.now(),
  ): Promise<{ task: PublicBoardTask; event: BoardEvent; deduplicated: boolean }> {
    this.assertProjectAccess(actor, projectId);
    assertBoardPayloadSafe(input);

    const idempKey = input.idempotency_key?.trim() || undefined;
    if (idempKey) {
      const dup = await this.store.findIdempotency(
        actor.tenantId,
        projectId,
        idempKey,
      );
      if (dup && dup.task_id) {
        const t = await this.store.getTask(
          actor.tenantId,
          projectId,
          dup.task_id,
        );
        if (t) {
          return {
            task: toPublicBoardTask(t),
            event: dup.event,
            deduplicated: true,
          };
        }
      }
    }

    const summary = (input.summary ?? '').trim();
    if (!summary) {
      throw new BoardError('summary is required', 400, 'invalid_input');
    }

    const task = await this.store.getTask(actor.tenantId, projectId, taskId);
    if (!task) {
      throw new BoardError(`Task "${taskId}" not found`, 404, 'not_found');
    }

    if (task.status === 'approved' || task.status === 'cancelled') {
      throw new BoardError(
        `Task "${taskId}" is already finalized (status: ${task.status})`,
        409,
        'task_already_finalized',
      );
    }

    const callerId = actor.workerId ?? actor.actorId;
    const isOwnerOrForeman =
      actor.actorRole === 'owner' || actor.actorRole === 'foreman';
    const isOriginalSubmitter =
      (Boolean(task.submitted_by) && task.submitted_by === callerId) ||
      (Boolean(task.owner_worker_id) && task.owner_worker_id === callerId);

    if (task.status === 'claimed') {
      // Case A: strict fencing check — require unexpired matching lease_token and matching owner
      if (!task.lease_token || !task.lease_expires_at) {
        throw new BoardError(
          `Task "${taskId}" cannot be submitted (missing active lease)`,
          409,
          'lease_mismatch',
        );
      }

      const expiresMs = Date.parse(task.lease_expires_at);
      if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
        await this.reclaimTaskIfExpired(actor.tenantId, projectId, taskId, nowMs);
        throw new BoardError(
          `Submission fenced: lease for task "${taskId}" has expired`,
          409,
          'lease_expired',
        );
      }

      if (
        !input.lease_token ||
        task.lease_token !== input.lease_token ||
        (actor.actorRole === 'worker' && task.owner_worker_id !== callerId)
      ) {
        throw new BoardError(
          `Submission fenced: lease_token mismatch for task "${taskId}"`,
          409,
          'lease_mismatch',
        );
      }
    } else if (task.status === 'submitted') {
      // Case B: resubmission before review — original submitter or owner/foreman, no lease_token required
      if (!isOriginalSubmitter && !isOwnerOrForeman) {
        throw new BoardError(
          `Only the original submitter or owner/foreman may resubmit task "${taskId}"`,
          403,
          'not_original_submitter',
        );
      }
    } else if (
      task.status === 'rejected' ||
      (task.status === 'open' && task.review_decision === 'rejected')
    ) {
      // Case C: direct resubmission after rejection — original submitter or owner/foreman, no re-claim required
      if (!isOriginalSubmitter && !isOwnerOrForeman) {
        throw new BoardError(
          `Only the original submitter or owner/foreman may directly resubmit rejected task "${taskId}"`,
          403,
          'not_original_submitter',
        );
      }
    } else {
      throw new BoardError(
        `Task "${taskId}" cannot be submitted (status: ${task.status})`,
        409,
        'lease_mismatch',
      );
    }

    const nowIso = new Date(nowMs).toISOString();
    const artifactUrls = normalizeArtifactUrls(input.artifact_urls);
    const branch = input.branch?.trim() || undefined;
    const commit = input.commit?.trim() || undefined;
    const submittedRevision = input.submitted_revision?.trim() || undefined;
    const nextRev = (task.latest_revision ?? 0) + 1;
    const effectiveBranch = branch ?? task.branch;

    const submissionEntry: BoardTaskSubmission = {
      revision: nextRev,
      submitted_by: callerId,
      submitted_at: nowIso,
      summary,
      ...(effectiveBranch ? { branch: effectiveBranch } : {}),
      ...(commit ? { commit } : {}),
      ...(submittedRevision ? { submitted_revision: submittedRevision } : {}),
      ...(artifactUrls ? { artifact_urls: artifactUrls } : {}),
    };
    const nextHistory = [...(task.submission_history ?? []), submissionEntry];

    const locksToRelease = (
      await this.store.listLocks(actor.tenantId, projectId)
    )
      .filter((l) => l.task_id === taskId)
      .map((l) => l.path);

    const updatedTask: BoardTask = {
      ...task,
      status: 'submitted',
      owner_worker_id: task.owner_worker_id ?? callerId,
      lease_token: undefined,
      lease_expires_at: undefined,
      lease_version: task.lease_version + 1,
      latest_revision: nextRev,
      submitted_by: callerId,
      submission_history: nextHistory,
      submission_summary: summary,
      summary,
      branch: effectiveBranch,
      commit,
      submitted_revision: submittedRevision,
      ...(artifactUrls ? { artifact_urls: artifactUrls } : {}),
      review_decision: undefined,
      updated_at: nowIso,
    };

    const res = await this.store.appendEventAtomic(
      actor.tenantId,
      projectId,
      (seq) => ({
        seq,
        tenant_id: actor.tenantId,
        project_id: projectId,
        type: 'task.submitted',
        timestamp: nowIso,
        actor_id: actor.actorId,
        actor_role: actor.actorRole,
        round: task.round,
        task_id: taskId,
        message: summary,
        ...(artifactUrls ? { artifact_urls: artifactUrls } : {}),
        ...(idempKey ? { idempotency_key: idempKey } : {}),
        data: {
          revision: nextRev,
          resubmission: nextRev > 1,
          summary,
          ...(effectiveBranch ? { branch: effectiveBranch } : {}),
          ...(commit ? { commit } : {}),
          ...(submittedRevision
            ? { submitted_revision: submittedRevision }
            : {}),
        },
      }),
      {
        idempotencyKey: idempKey,
        taskUpsert: updatedTask,
        expectedTaskVersion: task.lease_version,
        ...(locksToRelease.length > 0 ? { lockDeletes: locksToRelease } : {}),
      },
    );

    this.emitIfNew(res.event, res.deduplicated);
    return {
      task: toPublicBoardTask(res.task ?? updatedTask),
      event: res.event,
      deduplicated: res.deduplicated,
    };
  }

  async reviewTask(
    actor: BoardActor,
    projectId: string,
    taskId: string,
    input: ReviewBoardTaskInput,
    nowMs = Date.now(),
  ): Promise<{ task: PublicBoardTask; event: BoardEvent; deduplicated: boolean }> {
    this.assertProjectAccess(actor, projectId);
    this.assertOwnerOrForeman(actor, 'review board tasks');
    assertBoardPayloadSafe(input);

    const decision = input.decision;
    if (
      decision !== 'approved' &&
      decision !== 'rejected' &&
      decision !== 'cancelled'
    ) {
      throw new BoardError(
        `Invalid review decision "${String(decision)}" (expected approved, rejected, or cancelled)`,
        400,
        'invalid_input',
      );
    }

    const idempKey = input.idempotency_key?.trim() || undefined;
    if (idempKey) {
      const dup = await this.store.findIdempotency(
        actor.tenantId,
        projectId,
        idempKey,
      );
      if (dup && dup.task_id) {
        const t = await this.store.getTask(
          actor.tenantId,
          projectId,
          dup.task_id,
        );
        if (t) {
          return {
            task: toPublicBoardTask(t),
            event: dup.event,
            deduplicated: true,
          };
        }
      }
    }

    const task = await this.store.getTask(actor.tenantId, projectId, taskId);
    if (!task) {
      throw new BoardError(`Task "${taskId}" not found`, 404, 'not_found');
    }

    if (decision === 'approved') {
      const pinnedRev = input.revision ?? input.expected_revision;
      if (pinnedRev !== undefined) {
        if (
          typeof pinnedRev !== 'number' ||
          !Number.isFinite(pinnedRev) ||
          !Number.isInteger(pinnedRev) ||
          pinnedRev <= 0
        ) {
          throw new BoardError(
            'revision must be a positive integer',
            400,
            'invalid_input',
          );
        }
        if (
          task.status !== 'submitted' ||
          task.latest_revision !== pinnedRev
        ) {
          throw new BoardError(
            `Approval rejected: expected revision #${pinnedRev}, but task "${taskId}" is at status="${task.status}" revision #${task.latest_revision ?? 0}`,
            409,
            'revision_mismatch',
            {
              expected_revision: pinnedRev,
              latest_revision: task.latest_revision ?? 0,
              status: task.status,
            },
          );
        }
      }

      const pinnedCommit = (input.commit ?? input.expected_commit)?.trim();
      if (pinnedCommit) {
        const matchesCommit =
          task.commit === pinnedCommit ||
          task.submitted_revision === pinnedCommit;
        if (task.status !== 'submitted' || !matchesCommit) {
          throw new BoardError(
            `Approval rejected: expected commit "${pinnedCommit}", but latest submission on task "${taskId}" has commit "${task.commit ?? task.submitted_revision ?? 'none'}"`,
            409,
            'revision_mismatch',
            {
              expected_commit: pinnedCommit,
              latest_commit: task.commit ?? task.submitted_revision ?? null,
              latest_revision: task.latest_revision ?? 0,
            },
          );
        }
      }
    }

    const nowIso = new Date(nowMs).toISOString();
    const note = input.note?.trim() || undefined;
    const reopen = decision === 'rejected' && input.reopen !== false;
    const nextStatus = reopen ? 'open' : decision;
    const approvedCommit =
      decision === 'approved'
        ? (task.commit ?? task.submitted_revision)
        : undefined;

    const eventType: BoardEventType =
      decision === 'approved'
        ? 'task.approved'
        : decision === 'rejected'
          ? 'task.rejected'
          : 'task.cancelled';

    const updatedTask: BoardTask = {
      ...task,
      status: nextStatus,
      ...(reopen
        ? {
            owner_worker_id: undefined,
            lease_token: undefined,
            lease_expires_at: undefined,
          }
        : {
            lease_token: undefined,
            lease_expires_at: undefined,
          }),
      lease_version: task.lease_version + 1,
      review_decision: decision,
      ...(note ? { review_note: note } : {}),
      reviewed_by: actor.actorId,
      reviewed_at: nowIso,
      ...(decision === 'approved'
        ? {
            ...(task.latest_revision !== undefined
              ? { approved_revision: task.latest_revision }
              : {}),
            ...(approvedCommit ? { approved_commit: approvedCommit } : {}),
          }
        : {}),
      updated_at: nowIso,
    };

    const locksToRelease = (
      await this.store.listLocks(actor.tenantId, projectId)
    )
      .filter((l) => l.task_id === taskId)
      .map((l) => l.path);

    const res = await this.store.appendEventAtomic(
      actor.tenantId,
      projectId,
      (seq) => ({
        seq,
        tenant_id: actor.tenantId,
        project_id: projectId,
        type: eventType,
        timestamp: nowIso,
        actor_id: actor.actorId,
        actor_role: actor.actorRole,
        round: task.round,
        task_id: taskId,
        message:
          note ??
          `Task ${decision}${reopen ? ' (reopened for claim)' : ''}`,
        ...(idempKey ? { idempotency_key: idempKey } : {}),
        data: {
          decision,
          reopen,
          ...(note ? { note } : {}),
          ...(decision === 'approved' && task.latest_revision !== undefined
            ? { approved_revision: task.latest_revision }
            : {}),
          ...(decision === 'approved' && approvedCommit
            ? { approved_commit: approvedCommit }
            : {}),
          ...(decision === 'rejected' && task.latest_revision !== undefined
            ? { rejected_revision: task.latest_revision }
            : {}),
        },
      }),
      {
        idempotencyKey: idempKey,
        taskUpsert: updatedTask,
        expectedTaskVersion: task.lease_version,
        ...(locksToRelease.length > 0 ? { lockDeletes: locksToRelease } : {}),
      },
    );

    this.emitIfNew(res.event, res.deduplicated);
    return {
      task: toPublicBoardTask(res.task ?? updatedTask),
      event: res.event,
      deduplicated: res.deduplicated,
    };
  }

  async manageRound(
    actor: BoardActor,
    projectId: string,
    input: ManageBoardRoundInput,
    nowMs = Date.now(),
  ): Promise<{
    round_state: BoardRoundState;
    current_round: number;
    event: BoardEvent;
    deduplicated: boolean;
  }> {
    this.assertProjectAccess(actor, projectId);
    this.assertOwnerOrForeman(actor, 'manage board rounds');
    assertBoardPayloadSafe(input);

    const action = input.action;
    if (
      action !== 'start' &&
      action !== 'pause' &&
      action !== 'resume' &&
      action !== 'set_budget'
    ) {
      throw new BoardError(
        `Invalid round action "${String(action)}"`,
        400,
        'invalid_input',
      );
    }

    const idempKey = input.idempotency_key?.trim() || undefined;
    const meta = await this.store.getMeta(actor.tenantId, projectId);
    const nowIso = new Date(nowMs).toISOString();
    const note = input.note?.trim() || undefined;

    let targetRound =
      typeof input.round === 'number' && Number.isInteger(input.round) && input.round > 0
        ? input.round
        : action === 'start'
          ? meta.current_round + 1
          : meta.current_round;

    const existing = await this.ensureRoundState(
      actor.tenantId,
      projectId,
      targetRound,
    );

    let nextState: BoardRoundState = { ...existing, updated_at: nowIso };
    let eventType: BoardEventType;
    let message: string;
    let setCurrentRound: number | undefined;

    switch (action) {
      case 'start':
        setCurrentRound = targetRound;
        nextState = normalizeRoundState({
          round: targetRound,
          paused: false,
          ...(typeof input.budget_usd === 'number' &&
          Number.isFinite(input.budget_usd) &&
          input.budget_usd >= 0
            ? { budget_usd: Number(input.budget_usd.toFixed(2)) }
            : existing.budget_usd !== undefined
              ? { budget_usd: existing.budget_usd }
              : {}),
          spent_usd: existing.total_spent_usd,
          machine_spent_usd: existing.machine_spent_usd,
          tool_spent_usd: existing.tool_spent_usd,
          total_spent_usd: existing.total_spent_usd,
          started_at: nowIso,
          updated_at: nowIso,
          ...(note ? { note } : {}),
        });
        eventType = 'round.started';
        message = note ?? `Round ${targetRound} started`;
        break;
      case 'pause':
        nextState.paused = true;
        if (note) nextState.note = note;
        eventType = 'round.paused';
        message = note ?? `Round ${targetRound} paused`;
        break;
      case 'resume':
        nextState.paused = false;
        if (note) nextState.note = note;
        eventType = 'round.resumed';
        message = note ?? `Round ${targetRound} resumed`;
        break;
      case 'set_budget': {
        if (
          typeof input.budget_usd !== 'number' ||
          !Number.isFinite(input.budget_usd) ||
          input.budget_usd < 0
        ) {
          throw new BoardError(
            'budget_usd must be a non-negative number',
            400,
            'invalid_input',
          );
        }
        const newBudget = Number(input.budget_usd.toFixed(2));
        nextState.budget_usd = newBudget;
        if (newBudget === 0 || nextState.total_spent_usd < newBudget * 0.8) {
          nextState.budget_warning_emitted = false;
        }
        if (newBudget === 0 || nextState.total_spent_usd < newBudget) {
          nextState.budget_exceeded_emitted = false;
        }
        if (note) nextState.note = note;
        eventType = 'round.budget_set';
        message =
          note ??
          `Round ${targetRound} budget set to $${nextState.budget_usd.toFixed(2)}`;
        break;
      }
    }

    const res = await this.store.appendEventAtomic(
      actor.tenantId,
      projectId,
      (seq) => ({
        seq,
        tenant_id: actor.tenantId,
        project_id: projectId,
        type: eventType,
        timestamp: nowIso,
        actor_id: actor.actorId,
        actor_role: actor.actorRole,
        round: targetRound,
        message,
        ...(idempKey ? { idempotency_key: idempKey } : {}),
        data: {
          action,
          round: targetRound,
          paused: nextState.paused,
          ...(nextState.budget_usd !== undefined
            ? { budget_usd: nextState.budget_usd }
            : {}),
        },
      }),
      {
        idempotencyKey: idempKey,
        roundUpsert: nextState,
        setCurrentRound,
      },
    );

    this.emitIfNew(res.event, res.deduplicated);
    return {
      round_state: res.roundState ?? nextState,
      current_round: setCurrentRound ?? meta.current_round,
      event: res.event,
      deduplicated: res.deduplicated,
    };
  }

  async recordRoundSpend(
    tenantId: string,
    projectId: string,
    round: number | undefined,
    deltaUsd: number,
  ): Promise<BoardRoundState | undefined> {
    if (!projectId || deltaUsd <= 0) return undefined;
    const meta = await this.store.getMeta(tenantId, projectId);
    const targetRound =
      typeof round === 'number' && Number.isInteger(round) && round > 0
        ? round
        : meta.current_round;
    const updated = await this.store.addRoundSpend(
      tenantId,
      projectId,
      targetRound,
      deltaUsd,
      'machine',
    );
    await this.evaluateRoundBudgetThresholds(tenantId, projectId, updated);
    return updated;
  }

  async recordRoundToolSpend(
    tenantId: string,
    projectId: string,
    round: number | undefined,
    deltaUsd: number,
    meta?: { workerId?: string; taskId?: string; connectorName?: string },
  ): Promise<{ roundState?: BoardRoundState; taskId?: string }> {
    if (!projectId || deltaUsd <= 0) return {};
    const boardMeta = await this.store.getMeta(tenantId, projectId);
    const targetRound =
      typeof round === 'number' && Number.isInteger(round) && round > 0
        ? round
        : boardMeta.current_round;
    const updated = await this.store.addRoundSpend(
      tenantId,
      projectId,
      targetRound,
      deltaUsd,
      'tool',
    );
    const resolvedTaskId =
      meta?.taskId ||
      (meta?.workerId
        ? await this.findActiveClaimedTaskIdForWorker(
            tenantId,
            projectId,
            meta.workerId,
            targetRound,
          )
        : undefined);
    if (resolvedTaskId) {
      await this.store.addTaskToolSpend(
        tenantId,
        projectId,
        resolvedTaskId,
        deltaUsd,
      );
    }
    await this.evaluateRoundBudgetThresholds(tenantId, projectId, updated);
    return { roundState: updated, taskId: resolvedTaskId };
  }

  private async evaluateRoundBudgetThresholds(
    tenantId: string,
    projectId: string,
    roundState: BoardRoundState,
  ): Promise<void> {
    if (typeof roundState.budget_usd !== 'number' || roundState.budget_usd <= 0) {
      return;
    }
    const total = roundState.total_spent_usd;
    const cap = roundState.budget_usd;
    if (total >= cap) {
      const newlyExceeded = !roundState.budget_exceeded_emitted;
      await this.emitBudgetExceededOnce(tenantId, projectId, roundState);
      if (newlyExceeded && this.onRoundBudgetExceeded) {
        await this.onRoundBudgetExceeded({
          tenantId,
          projectId,
          round: roundState.round,
          roundState,
        });
      }
      return;
    }
    if (total >= cap * 0.8 && !roundState.budget_warning_emitted) {
      await this.emitBudgetWarningOnce(tenantId, projectId, roundState);
    }
  }

  private async emitBudgetWarningOnce(
    tenantId: string,
    projectId: string,
    roundState: BoardRoundState,
  ): Promise<void> {
    if (roundState.budget_warning_emitted) return;
    const nextState: BoardRoundState = {
      ...roundState,
      budget_warning_emitted: true,
      updated_at: new Date().toISOString(),
    };
    const cap = roundState.budget_usd ?? 0;
    const pct = cap > 0 ? Math.round((roundState.total_spent_usd / cap) * 100) : 0;
    const res = await this.store.appendEventAtomic(
      tenantId,
      projectId,
      (seq) => ({
        seq,
        tenant_id: tenantId,
        project_id: projectId,
        type: 'system.budget_warning',
        timestamp: nextState.updated_at,
        actor_id: SYSTEM_ACTOR_ID,
        actor_role: 'system',
        round: roundState.round,
        message: `Round ${roundState.round} budget warning (${pct}%): $${roundState.total_spent_usd.toFixed(2)} / $${cap.toFixed(2)} (machine: $${roundState.machine_spent_usd.toFixed(2)}, tools: $${roundState.tool_spent_usd.toFixed(2)})`,
        data: {
          scope: 'round',
          round: roundState.round,
          percent_used: pct,
          spent_usd: roundState.total_spent_usd,
          total_spent_usd: roundState.total_spent_usd,
          machine_spent_usd: roundState.machine_spent_usd,
          tool_spent_usd: roundState.tool_spent_usd,
          budget_usd: roundState.budget_usd,
        },
      }),
      { roundUpsert: nextState },
    );
    this.emitIfNew(res.event, res.deduplicated);
  }

  private async emitBudgetExceededOnce(
    tenantId: string,
    projectId: string,
    roundState: BoardRoundState,
  ): Promise<void> {
    if (roundState.budget_exceeded_emitted) return;
    const nextState: BoardRoundState = {
      ...roundState,
      budget_exceeded_emitted: true,
      updated_at: new Date().toISOString(),
    };
    const res = await this.store.appendEventAtomic(
      tenantId,
      projectId,
      (seq) => ({
        seq,
        tenant_id: tenantId,
        project_id: projectId,
        type: 'system.budget_exceeded',
        timestamp: nextState.updated_at,
        actor_id: SYSTEM_ACTOR_ID,
        actor_role: 'system',
        round: roundState.round,
        message: `Round ${roundState.round} budget exceeded ($${roundState.total_spent_usd.toFixed(2)} / $${(roundState.budget_usd ?? 0).toFixed(2)}; machine: $${roundState.machine_spent_usd.toFixed(2)}, tools: $${roundState.tool_spent_usd.toFixed(2)})`,
        data: {
          scope: 'round',
          round: roundState.round,
          spent_usd: roundState.total_spent_usd,
          total_spent_usd: roundState.total_spent_usd,
          machine_spent_usd: roundState.machine_spent_usd,
          tool_spent_usd: roundState.tool_spent_usd,
          budget_usd: roundState.budget_usd,
        },
      }),
      { roundUpsert: nextState },
    );
    this.emitIfNew(res.event, res.deduplicated);
  }

  async emitSystemEvent(
    tenantId: string,
    projectId: string,
    type:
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
      | 'system.worker_spot_recovered',
    message: string,
    opts?: {
      round?: number;
      taskId?: string;
      data?: Record<string, unknown>;
    },
  ): Promise<BoardEvent> {
    const meta = await this.store.getMeta(tenantId, projectId);
    const targetRound =
      typeof opts?.round === 'number' && opts.round > 0
        ? opts.round
        : meta.current_round;
    const res = await this.store.appendEventAtomic(
      tenantId,
      projectId,
      (seq) => ({
        seq,
        tenant_id: tenantId,
        project_id: projectId,
        type,
        timestamp: new Date().toISOString(),
        actor_id: SYSTEM_ACTOR_ID,
        actor_role: 'system',
        round: targetRound,
        ...(opts?.taskId ? { task_id: opts.taskId } : {}),
        message,
        ...(opts?.data ? { data: opts.data } : {}),
      }),
    );
    this.emitIfNew(res.event, res.deduplicated);
    return res.event;
  }

  async reclaimTaskIfExpired(
    tenantId: string,
    projectId: string,
    taskId: string,
    nowMs = Date.now(),
  ): Promise<boolean> {
    const task = await this.store.getTask(tenantId, projectId, taskId);
    if (!task || task.status !== 'claimed' || !task.lease_expires_at) {
      return false;
    }
    const expiresMs = Date.parse(task.lease_expires_at);
    if (Number.isFinite(expiresMs) && expiresMs > nowMs) {
      return false;
    }

    const nowIso = new Date(nowMs).toISOString();
    const updatedTask: BoardTask = {
      ...task,
      status: 'open',
      owner_worker_id: undefined,
      lease_token: undefined,
      lease_expires_at: undefined,
      lease_version: task.lease_version + 1,
      updated_at: nowIso,
    };

    const locksToRelease = (
      await this.store.listLocks(tenantId, projectId)
    )
      .filter((l) => l.task_id === task.task_id)
      .map((l) => l.path);

    try {
      const res = await this.store.appendEventAtomic(
        tenantId,
        projectId,
        (seq) => ({
          seq,
          tenant_id: tenantId,
          project_id: projectId,
          type: 'task.lease_expired',
          timestamp: nowIso,
          actor_id: SYSTEM_ACTOR_ID,
          actor_role: 'system',
          round: task.round,
          task_id: task.task_id,
          message: `Lease expired for task "${task.title}" (previous owner: ${task.owner_worker_id ?? 'unknown'}); returned to open`,
          data: {
            previous_owner: task.owner_worker_id,
            expired_at: task.lease_expires_at,
          },
        }),
        {
          taskUpsert: updatedTask,
          expectedTaskVersion: task.lease_version,
          ...(locksToRelease.length > 0 ? { lockDeletes: locksToRelease } : {}),
        },
      );
      this.emitIfNew(res.event, res.deduplicated);
      return true;
    } catch (err) {
      if (err instanceof BoardError && err.code === 'task_conflict') {
        return false;
      }
      throw err;
    }
  }

  async reclaimExpiredLeases(
    tenantId: string,
    projectId: string,
    nowMs = Date.now(),
  ): Promise<number> {
    const tasks = await this.store.listTasks(tenantId, projectId);
    let reclaimed = 0;
    for (const task of tasks) {
      if (task.status !== 'claimed' || !task.lease_expires_at) continue;
      const expiresMs = Date.parse(task.lease_expires_at);
      if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
        const ok = await this.reclaimTaskIfExpired(
          tenantId,
          projectId,
          task.task_id,
          nowMs,
        );
        if (ok) reclaimed++;
      }
    }
    return reclaimed;
  }

  async reclaimAllExpiredLeases(nowMs = Date.now()): Promise<number> {
    const boards = await this.store.listKnownBoards();
    let total = 0;
    for (const b of boards) {
      total += await this.reclaimExpiredLeases(b.tenantId, b.projectId, nowMs);
    }
    return total;
  }

  async releaseLeasesForWorker(
    tenantId: string,
    projectId: string,
    workerId: string,
    reason: string,
    nowMs = Date.now(),
  ): Promise<number> {
    const tasks = await this.store.listTasks(tenantId, projectId);
    let released = 0;
    const nowIso = new Date(nowMs).toISOString();

    for (const task of tasks) {
      if (
        task.status !== 'claimed' ||
        (task.owner_worker_id !== workerId &&
          task.owner_worker_id !== `worker:${workerId}`)
      ) {
        continue;
      }
      const taskLocks = (await this.store.listLocks(tenantId, projectId))
        .filter((l) => l.task_id === task.task_id)
        .map((l) => l.path);
      const updatedTask: BoardTask = {
        ...task,
        status: 'open',
        owner_worker_id: undefined,
        lease_token: undefined,
        lease_expires_at: undefined,
        lease_version: task.lease_version + 1,
        updated_at: nowIso,
      };
      try {
        const res = await this.store.appendEventAtomic(
          tenantId,
          projectId,
          (seq) => ({
            seq,
            tenant_id: tenantId,
            project_id: projectId,
            type: 'task.lease_expired',
            timestamp: nowIso,
            actor_id: SYSTEM_ACTOR_ID,
            actor_role: 'system',
            round: task.round,
            task_id: task.task_id,
            message: `Auto-released lease held by ${workerId} (${reason})`,
            data: { previous_owner: workerId, reason },
          }),
          {
            taskUpsert: updatedTask,
            expectedTaskVersion: task.lease_version,
            ...(taskLocks.length > 0 ? { lockDeletes: taskLocks } : {}),
          },
        );
        this.emitIfNew(res.event, res.deduplicated);
        released++;
      } catch {
        // Ignore concurrent task updates
      }
    }

    // Also auto-release any standalone path locks held directly by this worker
    const remainingLocks = (await this.store.listLocks(tenantId, projectId))
      .filter(
        (l) =>
          l.owner_worker_id === workerId ||
          l.owner_worker_id === `worker:${workerId}`,
      )
      .map((l) => l.path);
    if (remainingLocks.length > 0) {
      const meta = await this.store.getMeta(tenantId, projectId);
      const res = await this.store.appendEventAtomic(
        tenantId,
        projectId,
        (seq) => ({
          seq,
          tenant_id: tenantId,
          project_id: projectId,
          type: 'lock.released',
          timestamp: nowIso,
          actor_id: SYSTEM_ACTOR_ID,
          actor_role: 'system',
          round: meta.current_round,
          message: `Auto-released ${remainingLocks.length} path lock(s) held by ${workerId} (${reason})`,
          data: { paths: remainingLocks, previous_owner: workerId, reason },
        }),
        { lockDeletes: remainingLocks },
      );
      this.emitIfNew(res.event, res.deduplicated);
    }

    return released;
  }

  private async prepareLockAcquisitions(
    tenantId: string,
    projectId: string,
    paths: string[],
    ownerId: string,
    leaseToken: string,
    expiresIso: string,
    nowMs: number,
    taskId?: string,
  ): Promise<Array<{ lock: BoardPathLock; expectedLockVersion?: number }>> {
    if (paths.length === 0) return [];
    const nowIso = new Date(nowMs).toISOString();
    const conflicts: Array<{
      path: string;
      owner_worker_id: string;
      task_id?: string;
      lease_expires_at: string;
    }> = [];
    const upserts: Array<{ lock: BoardPathLock; expectedLockVersion?: number }> =
      [];

    for (const p of paths) {
      const existing = await this.store.getLock(tenantId, projectId, p);
      if (existing) {
        const expMs = Date.parse(existing.lease_expires_at);
        const isLive = Number.isFinite(expMs) && expMs > nowMs;
        if (isLive && existing.owner_worker_id !== ownerId) {
          conflicts.push({
            path: existing.path,
            owner_worker_id: existing.owner_worker_id,
            ...(existing.task_id ? { task_id: existing.task_id } : {}),
            lease_expires_at: existing.lease_expires_at,
          });
          continue;
        }
        upserts.push({
          lock: {
            path: p,
            tenant_id: tenantId,
            project_id: projectId,
            owner_worker_id: ownerId,
            ...(taskId ? { task_id: taskId } : {}),
            lease_token: leaseToken,
            lease_expires_at: expiresIso,
            acquired_at: nowIso,
            lock_version: existing.lock_version + 1,
          },
          expectedLockVersion: existing.lock_version,
        });
      } else {
        upserts.push({
          lock: {
            path: p,
            tenant_id: tenantId,
            project_id: projectId,
            owner_worker_id: ownerId,
            ...(taskId ? { task_id: taskId } : {}),
            lease_token: leaseToken,
            lease_expires_at: expiresIso,
            acquired_at: nowIso,
            lock_version: 1,
          },
          expectedLockVersion: -1,
        });
      }
    }

    if (conflicts.length > 0) {
      throw new BoardError(
        `Exclusive lock conflict on ${conflicts.map((c) => c.path).join(', ')}`,
        409,
        'lock_conflict',
        { conflicting_locks: conflicts },
      );
    }
    return upserts;
  }

  async acquireLocks(
    actor: BoardActor,
    projectId: string,
    input: AcquireBoardLocksInput,
    nowMs = Date.now(),
  ): Promise<{
    locks: PublicBoardPathLock[];
    lease_token: string;
    lease_expires_at: string;
    event: BoardEvent;
    deduplicated: boolean;
  }> {
    this.assertProjectAccess(actor, projectId);
    assertBoardPayloadSafe(input);

    const paths = normalizeLockPaths(input.paths);
    if (paths.length === 0) {
      throw new BoardError('At least one lock path is required', 400, 'invalid_input');
    }

    const idempKey = input.idempotency_key?.trim() || undefined;
    if (idempKey) {
      const dup = await this.store.findIdempotency(
        actor.tenantId,
        projectId,
        idempKey,
      );
      if (dup) {
        const currentLocks = (
          await this.store.listLocks(actor.tenantId, projectId)
        )
          .filter((l) => paths.includes(l.path))
          .map(toPublicBoardPathLock);
        return {
          locks: currentLocks,
          lease_token: dup.lease_token ?? '',
          lease_expires_at: currentLocks[0]?.lease_expires_at ?? '',
          event: dup.event,
          deduplicated: true,
        };
      }
    }

    const ttlSec = clampLeaseTtl(input.lease_ttl_sec);
    const nowIso = new Date(nowMs).toISOString();
    const expiresIso = new Date(nowMs + ttlSec * 1_000).toISOString();
    const leaseToken = `lse_${crypto.randomBytes(16).toString('hex')}`;
    const ownerId = actor.workerId ?? actor.actorId;
    const taskId = input.task_id?.trim() || undefined;

    const upserts = await this.prepareLockAcquisitions(
      actor.tenantId,
      projectId,
      paths,
      ownerId,
      leaseToken,
      expiresIso,
      nowMs,
      taskId,
    );

    const meta = await this.store.getMeta(actor.tenantId, projectId);
    const res = await this.store.appendEventAtomic(
      actor.tenantId,
      projectId,
      (seq) => ({
        seq,
        tenant_id: actor.tenantId,
        project_id: projectId,
        type: 'lock.acquired',
        timestamp: nowIso,
        actor_id: actor.actorId,
        actor_role: actor.actorRole,
        round: meta.current_round,
        ...(taskId ? { task_id: taskId } : {}),
        message: `Acquired exclusive lock(s) on ${paths.join(', ')}`,
        ...(idempKey ? { idempotency_key: idempKey } : {}),
        data: {
          paths,
          owner_worker_id: ownerId,
          lease_expires_at: expiresIso,
          lease_ttl_sec: ttlSec,
        },
      }),
      {
        idempotencyKey: idempKey,
        lockUpserts: upserts,
        leaseTokenForIdempotency: leaseToken,
      },
    );

    this.emitIfNew(res.event, res.deduplicated);
    return {
      locks: upserts.map((u) => toPublicBoardPathLock(u.lock)),
      lease_token: res.leaseToken ?? leaseToken,
      lease_expires_at: expiresIso,
      event: res.event,
      deduplicated: res.deduplicated,
    };
  }

  async releaseLocks(
    actor: BoardActor,
    projectId: string,
    input: ReleaseBoardLocksInput = {},
    nowMs = Date.now(),
  ): Promise<{
    released_paths: string[];
    released_count: number;
    event?: BoardEvent;
  }> {
    this.assertProjectAccess(actor, projectId);
    assertBoardPayloadSafe(input);

    const requestedPaths = normalizeLockPaths(input.paths);
    const taskId = input.task_id?.trim() || undefined;
    const allLocks = await this.store.listLocks(actor.tenantId, projectId);
    const isPrivileged =
      actor.actorRole === 'owner' || actor.actorRole === 'foreman';
    const callerId = actor.workerId ?? actor.actorId;

    const toDelete: string[] = [];
    for (const lock of allLocks) {
      const pathMatches =
        requestedPaths.length === 0 || requestedPaths.includes(lock.path);
      const taskMatches = !taskId || lock.task_id === taskId;
      if (!pathMatches || !taskMatches) continue;
      if (requestedPaths.length === 0 && !taskId && !input.lease_token) {
        if (lock.owner_worker_id !== callerId) continue;
      }
      if (!isPrivileged) {
        const ownsLock = lock.owner_worker_id === callerId;
        const tokenMatches =
          !input.lease_token || lock.lease_token === input.lease_token;
        if (!ownsLock || !tokenMatches) {
          throw new BoardError(
            `Not authorized to release lock on "${lock.path}"`,
            409,
            'lease_mismatch',
          );
        }
      }
      toDelete.push(lock.path);
    }

    if (toDelete.length === 0) {
      return { released_paths: [], released_count: 0 };
    }

    const nowIso = new Date(nowMs).toISOString();
    const meta = await this.store.getMeta(actor.tenantId, projectId);
    const res = await this.store.appendEventAtomic(
      actor.tenantId,
      projectId,
      (seq) => ({
        seq,
        tenant_id: actor.tenantId,
        project_id: projectId,
        type: 'lock.released',
        timestamp: nowIso,
        actor_id: actor.actorId,
        actor_role: actor.actorRole,
        round: meta.current_round,
        ...(taskId ? { task_id: taskId } : {}),
        message: `Released lock(s) on ${toDelete.join(', ')}`,
        data: { paths: toDelete },
      }),
      { lockDeletes: toDelete },
    );

    this.emitIfNew(res.event, res.deduplicated);
    return {
      released_paths: toDelete,
      released_count: toDelete.length,
      event: res.event,
    };
  }

  private async listActiveLocksAndPruneExpired(
    tenantId: string,
    projectId: string,
    nowMs = Date.now(),
  ): Promise<PublicBoardPathLock[]> {
    const all = await this.store.listLocks(tenantId, projectId);
    const active: PublicBoardPathLock[] = [];
    for (const lk of all) {
      const expMs = Date.parse(lk.lease_expires_at);
      if (!Number.isFinite(expMs) || expMs <= nowMs) {
        await this.store.deleteLock(tenantId, projectId, lk.path).catch(() => undefined);
      } else {
        active.push(toPublicBoardPathLock(lk));
      }
    }
    return active;
  }

  async getState(
    actor: BoardActor,
    projectId: string,
    opts?: { round?: number; nowMs?: number },
  ): Promise<BoardStateProjection> {
    this.assertProjectAccess(actor, projectId);
    await this.reclaimExpiredLeases(actor.tenantId, projectId, opts?.nowMs);

    const meta = await this.store.getMeta(actor.tenantId, projectId);
    const roundFilter =
      typeof opts?.round === 'number' &&
      Number.isInteger(opts.round) &&
      opts.round > 0
        ? opts.round
        : undefined;
    const displayRound = roundFilter ?? meta.current_round;
    const roundState = await this.ensureRoundState(
      actor.tenantId,
      projectId,
      displayRound,
    );
    const tasks = await this.store.listTasks(
      actor.tenantId,
      projectId,
      roundFilter,
    );

    const openTasks: PublicBoardTask[] = [];
    const inProgressTasks: PublicBoardTask[] = [];
    const pendingReviewTasks: PublicBoardTask[] = [];
    const completedTasks: PublicBoardTask[] = [];

    const counts = {
      open: 0,
      in_progress: 0,
      pending_review: 0,
      approved: 0,
      rejected: 0,
      cancelled: 0,
    };

    for (const t of tasks) {
      const pub = toPublicBoardTask(t);
      switch (t.status) {
        case 'open':
          counts.open++;
          openTasks.push(pub);
          break;
        case 'claimed':
          counts.in_progress++;
          inProgressTasks.push(pub);
          break;
        case 'submitted':
          counts.pending_review++;
          pendingReviewTasks.push(pub);
          break;
        case 'approved':
          counts.approved++;
          completedTasks.push(pub);
          break;
        case 'rejected':
          counts.rejected++;
          completedTasks.push(pub);
          break;
        case 'cancelled':
          counts.cancelled++;
          completedTasks.push(pub);
          break;
      }
    }

    const activeWorkers = this.listActiveWorkers
      ? this.listActiveWorkers(actor.tenantId, projectId)
      : [];
    const activeLocks = await this.listActiveLocksAndPruneExpired(
      actor.tenantId,
      projectId,
      opts?.nowMs,
    );

    return {
      project_id: projectId,
      head_seq: meta.head_seq,
      current_round: meta.current_round,
      round_state: roundState,
      counts,
      open_tasks: openTasks,
      in_progress_tasks: inProgressTasks,
      pending_review_tasks: pendingReviewTasks,
      completed_tasks: completedTasks,
      active_workers: activeWorkers,
      active_locks: activeLocks,
    };
  }

  async readEvents(
    actor: BoardActor,
    projectId: string,
    opts?: { since?: number; round?: number; limit?: number },
  ): Promise<{ events: BoardEvent[]; head_seq: number; has_more: boolean }> {
    this.assertProjectAccess(actor, projectId);
    return this.store.listEvents(actor.tenantId, projectId, opts);
  }

  async waitForEvents(
    actor: BoardActor,
    projectId: string,
    opts?: { since?: number; round?: number; timeoutSec?: number },
  ): Promise<{ events: BoardEvent[]; head_seq: number; timed_out: boolean }> {
    this.assertProjectAccess(actor, projectId);
    const since = Math.max(0, Math.floor(opts?.since ?? 0));
    const round =
      typeof opts?.round === 'number' && Number.isInteger(opts.round) && opts.round > 0
        ? opts.round
        : undefined;
    const rawSec = opts?.timeoutSec ?? 45;
    const timeoutSec = Math.min(
      55,
      Math.max(1, Number.isFinite(rawSec) ? rawSec : 45),
    );

    const immediate = await this.store.listEvents(actor.tenantId, projectId, {
      since,
      round,
      limit: 100,
    });
    if (immediate.events.length > 0) {
      return {
        events: immediate.events,
        head_seq: immediate.head_seq,
        timed_out: false,
      };
    }

    return new Promise((resolve) => {
      let settled = false;
      const finish = async (timedOut: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.off('board_event', onEvent);
        const latest = await this.store.listEvents(actor.tenantId, projectId, {
          since,
          round,
          limit: 100,
        });
        resolve({
          events: latest.events,
          head_seq: latest.head_seq,
          timed_out: timedOut && latest.events.length === 0,
        });
      };

      const onEvent = (ev: BoardEvent) => {
        if (ev.tenant_id !== actor.tenantId || ev.project_id !== projectId) {
          return;
        }
        if (ev.seq <= since) return;
        if (round !== undefined && ev.round !== round) return;
        void finish(false);
      };

      const timer = setTimeout(() => void finish(true), timeoutSec * 1_000);
      timer.unref?.();
      this.on('board_event', onEvent);
    });
  }
}
