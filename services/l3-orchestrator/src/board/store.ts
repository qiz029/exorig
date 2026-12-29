import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  BoardError,
  type BoardEvent,
  type BoardIdempotencyRecord,
  type BoardMeta,
  type BoardPathLock,
  type BoardRoundState,
  type BoardTask,
} from './types.js';

export interface AppendAtomicOptions {
  idempotencyKey?: string;
  taskUpsert?: BoardTask;
  /** When set, asserts existing task has exact lease_version (or does not exist when -1). */
  expectedTaskVersion?: number;
  leaseTokenForIdempotency?: string;
  roundUpsert?: BoardRoundState;
  setCurrentRound?: number;
  lockUpserts?: Array<{ lock: BoardPathLock; expectedLockVersion?: number }>;
  lockDeletes?: string[];
}

export interface AppendAtomicResult {
  event: BoardEvent;
  deduplicated: boolean;
  task?: BoardTask;
  roundState?: BoardRoundState;
  leaseToken?: string;
}

export interface BoardStore {
  getMeta(tenantId: string, projectId: string): Promise<BoardMeta>;
  listEvents(
    tenantId: string,
    projectId: string,
    opts?: { since?: number; round?: number; limit?: number },
  ): Promise<{ events: BoardEvent[]; head_seq: number; has_more: boolean }>;
  getTask(
    tenantId: string,
    projectId: string,
    taskId: string,
  ): Promise<BoardTask | undefined>;
  listTasks(
    tenantId: string,
    projectId: string,
    round?: number,
  ): Promise<BoardTask[]>;
  getRound(
    tenantId: string,
    projectId: string,
    round: number,
  ): Promise<BoardRoundState | undefined>;
  listRounds(tenantId: string, projectId: string): Promise<BoardRoundState[]>;
  getLock(
    tenantId: string,
    projectId: string,
    path: string,
  ): Promise<BoardPathLock | undefined>;
  listLocks(tenantId: string, projectId: string): Promise<BoardPathLock[]>;
  deleteLock(tenantId: string, projectId: string, path: string): Promise<void>;
  findIdempotency(
    tenantId: string,
    projectId: string,
    key: string,
  ): Promise<BoardIdempotencyRecord | undefined>;
  appendEventAtomic(
    tenantId: string,
    projectId: string,
    buildEvent: (seq: number, currentRound: number) => BoardEvent,
    opts?: AppendAtomicOptions,
  ): Promise<AppendAtomicResult>;
  addRoundSpend(
    tenantId: string,
    projectId: string,
    round: number,
    deltaUsd: number,
    category?: 'machine' | 'tool',
  ): Promise<BoardRoundState>;
  addTaskToolSpend(
    tenantId: string,
    projectId: string,
    taskId: string,
    deltaUsd: number,
  ): Promise<BoardTask | undefined>;
  listKnownBoards(): Promise<Array<{ tenantId: string; projectId: string }>>;
}

export function normalizeRoundState(raw: Partial<BoardRoundState> & { round: number }): BoardRoundState {
  const now = new Date().toISOString();
  const hasExplicitMachine =
    typeof raw.machine_spent_usd === 'number' &&
    Number.isFinite(raw.machine_spent_usd);
  const toolSpent =
    typeof raw.tool_spent_usd === 'number' && Number.isFinite(raw.tool_spent_usd)
      ? Math.max(0, raw.tool_spent_usd)
      : 0;
  const legacySpent =
    typeof raw.spent_usd === 'number' && Number.isFinite(raw.spent_usd)
      ? Math.max(0, raw.spent_usd)
      : 0;
  const machineSpent = hasExplicitMachine
    ? Math.max(0, raw.machine_spent_usd!)
    : legacySpent;
  const totalSpent = Number((machineSpent + toolSpent).toFixed(6));
  return {
    round: raw.round,
    paused: Boolean(raw.paused),
    ...(typeof raw.budget_usd === 'number' && Number.isFinite(raw.budget_usd)
      ? { budget_usd: raw.budget_usd }
      : {}),
    spent_usd: totalSpent,
    machine_spent_usd: Number(machineSpent.toFixed(6)),
    tool_spent_usd: Number(toolSpent.toFixed(6)),
    total_spent_usd: totalSpent,
    ...(raw.budget_warning_emitted ? { budget_warning_emitted: true } : {}),
    ...(raw.budget_exceeded_emitted ? { budget_exceeded_emitted: true } : {}),
    started_at: raw.started_at ?? now,
    updated_at: raw.updated_at ?? now,
    ...(raw.note ? { note: raw.note } : {}),
  };
}

function boardPk(tenantId: string, projectId: string): string {
  return `BOARD#${tenantId}#${projectId}`;
}

function eventSk(seq: number): string {
  return `EVENT#${String(seq).padStart(12, '0')}`;
}

function taskSk(taskId: string): string {
  return `TASK#${taskId}`;
}

function roundSk(round: number): string {
  return `ROUND#${String(round).padStart(6, '0')}`;
}

function idempSk(key: string): string {
  return `IDEMP#${key}`;
}

function lockSk(normalizedPath: string): string {
  return `LOCK#${normalizedPath}`;
}

interface InMemoryProjectBoard {
  tenantId: string;
  projectId: string;
  meta: BoardMeta;
  events: BoardEvent[];
  tasks: Map<string, BoardTask>;
  rounds: Map<number, BoardRoundState>;
  locks: Map<string, BoardPathLock>;
  idempotency: Map<string, BoardIdempotencyRecord>;
}

export class InMemoryBoardStore implements BoardStore {
  private readonly boards = new Map<string, InMemoryProjectBoard>();

  private getOrCreate(tenantId: string, projectId: string): InMemoryProjectBoard {
    const pk = boardPk(tenantId, projectId);
    let b = this.boards.get(pk);
    if (!b) {
      const now = new Date().toISOString();
      b = {
        tenantId,
        projectId,
        meta: { head_seq: 0, current_round: 1, updated_at: now },
        events: [],
        tasks: new Map(),
        rounds: new Map([
          [
            1,
            {
              round: 1,
              paused: false,
              spent_usd: 0,
              machine_spent_usd: 0,
              tool_spent_usd: 0,
              total_spent_usd: 0,
              started_at: now,
              updated_at: now,
            },
          ],
        ]),
        locks: new Map(),
        idempotency: new Map(),
      };
      this.boards.set(pk, b);
    }
    return b;
  }

  async getMeta(tenantId: string, projectId: string): Promise<BoardMeta> {
    const b = this.boards.get(boardPk(tenantId, projectId));
    if (!b) {
      return {
        head_seq: 0,
        current_round: 1,
        updated_at: new Date().toISOString(),
      };
    }
    return structuredClone(b.meta);
  }

  async listEvents(
    tenantId: string,
    projectId: string,
    opts?: { since?: number; round?: number; limit?: number },
  ): Promise<{ events: BoardEvent[]; head_seq: number; has_more: boolean }> {
    const b = this.boards.get(boardPk(tenantId, projectId));
    if (!b) {
      return { events: [], head_seq: 0, has_more: false };
    }
    const since = Math.max(0, Math.floor(opts?.since ?? 0));
    const limit = Math.min(500, Math.max(1, Math.floor(opts?.limit ?? 100)));
    const filtered = b.events.filter((ev) => {
      if (ev.seq <= since) return false;
      if (opts?.round !== undefined && ev.round !== opts.round) return false;
      return true;
    });
    const hasMore = filtered.length > limit;
    return {
      events: structuredClone(filtered.slice(0, limit)),
      head_seq: b.meta.head_seq,
      has_more: hasMore,
    };
  }

  async getTask(
    tenantId: string,
    projectId: string,
    taskId: string,
  ): Promise<BoardTask | undefined> {
    const b = this.boards.get(boardPk(tenantId, projectId));
    const task = b?.tasks.get(taskId);
    return task ? structuredClone(task) : undefined;
  }

  async listTasks(
    tenantId: string,
    projectId: string,
    round?: number,
  ): Promise<BoardTask[]> {
    const b = this.boards.get(boardPk(tenantId, projectId));
    if (!b) return [];
    const list = Array.from(b.tasks.values()).filter(
      (t) => round === undefined || t.round === round,
    );
    list.sort((a, z) => a.created_at.localeCompare(z.created_at));
    return structuredClone(list);
  }

  async getRound(
    tenantId: string,
    projectId: string,
    round: number,
  ): Promise<BoardRoundState | undefined> {
    const b = this.boards.get(boardPk(tenantId, projectId));
    const r = b?.rounds.get(round);
    return r ? normalizeRoundState(structuredClone(r)) : undefined;
  }

  async listRounds(
    tenantId: string,
    projectId: string,
  ): Promise<BoardRoundState[]> {
    const b = this.boards.get(boardPk(tenantId, projectId));
    if (!b) return [];
    return Array.from(b.rounds.values())
      .sort((a, z) => a.round - z.round)
      .map((r) => normalizeRoundState(structuredClone(r)));
  }

  async getLock(
    tenantId: string,
    projectId: string,
    path: string,
  ): Promise<BoardPathLock | undefined> {
    const b = this.boards.get(boardPk(tenantId, projectId));
    const lock = b?.locks.get(path);
    return lock ? structuredClone(lock) : undefined;
  }

  async listLocks(
    tenantId: string,
    projectId: string,
  ): Promise<BoardPathLock[]> {
    const b = this.boards.get(boardPk(tenantId, projectId));
    if (!b) return [];
    return structuredClone(
      Array.from(b.locks.values()).sort((a, z) => a.path.localeCompare(z.path)),
    );
  }

  async deleteLock(
    tenantId: string,
    projectId: string,
    path: string,
  ): Promise<void> {
    const b = this.boards.get(boardPk(tenantId, projectId));
    b?.locks.delete(path);
  }

  async findIdempotency(
    tenantId: string,
    projectId: string,
    key: string,
  ): Promise<BoardIdempotencyRecord | undefined> {
    const b = this.boards.get(boardPk(tenantId, projectId));
    const found = b?.idempotency.get(key);
    return found ? structuredClone(found) : undefined;
  }

  async appendEventAtomic(
    tenantId: string,
    projectId: string,
    buildEvent: (seq: number, currentRound: number) => BoardEvent,
    opts?: AppendAtomicOptions,
  ): Promise<AppendAtomicResult> {
    const b = this.getOrCreate(tenantId, projectId);

    if (opts?.idempotencyKey) {
      const existing = b.idempotency.get(opts.idempotencyKey);
      if (existing) {
        const existingTask = existing.task_id
          ? b.tasks.get(existing.task_id)
          : undefined;
        return {
          event: structuredClone(existing.event),
          deduplicated: true,
          ...(existingTask ? { task: structuredClone(existingTask) } : {}),
          ...(existing.lease_token ? { leaseToken: existing.lease_token } : {}),
        };
      }
    }

    if (opts?.taskUpsert && opts.expectedTaskVersion !== undefined) {
      const current = b.tasks.get(opts.taskUpsert.task_id);
      if (opts.expectedTaskVersion === -1) {
        if (current) {
          throw new BoardError(
            `Task "${opts.taskUpsert.task_id}" already exists`,
            409,
            'task_conflict',
          );
        }
      } else if (!current || current.lease_version !== opts.expectedTaskVersion) {
        throw new BoardError(
          `Concurrent modification on task "${opts.taskUpsert.task_id}"`,
          409,
          'task_conflict',
        );
      }
    }

    if (opts?.lockUpserts && opts.lockUpserts.length > 0) {
      for (const entry of opts.lockUpserts) {
        if (entry.expectedLockVersion !== undefined) {
          const current = b.locks.get(entry.lock.path);
          if (entry.expectedLockVersion === -1) {
            if (current) {
              throw new BoardError(
                `Lock already held on "${entry.lock.path}"`,
                409,
                'lock_conflict',
              );
            }
          } else if (
            !current ||
            current.lock_version !== entry.expectedLockVersion
          ) {
            throw new BoardError(
              `Concurrent lock modification on "${entry.lock.path}"`,
              409,
              'lock_conflict',
            );
          }
        }
      }
    }

    const nextSeq = b.meta.head_seq + 1;
    const targetRound = opts?.setCurrentRound ?? b.meta.current_round;
    const event = buildEvent(nextSeq, targetRound);
    const now = event.timestamp;

    b.meta.head_seq = nextSeq;
    b.meta.current_round = targetRound;
    b.meta.updated_at = now;
    b.events.push(structuredClone(event));

    let savedTask: BoardTask | undefined;
    if (opts?.taskUpsert) {
      savedTask = structuredClone(opts.taskUpsert);
      b.tasks.set(savedTask.task_id, savedTask);
    }

    let savedRound: BoardRoundState | undefined;
    if (opts?.roundUpsert) {
      savedRound = structuredClone(opts.roundUpsert);
      b.rounds.set(savedRound.round, savedRound);
    }

    if (opts?.lockUpserts) {
      for (const entry of opts.lockUpserts) {
        b.locks.set(entry.lock.path, structuredClone(entry.lock));
      }
    }

    if (opts?.lockDeletes) {
      for (const p of opts.lockDeletes) {
        b.locks.delete(p);
      }
    }

    if (opts?.idempotencyKey) {
      b.idempotency.set(opts.idempotencyKey, {
        idempotency_key: opts.idempotencyKey,
        seq: nextSeq,
        event: structuredClone(event),
        ...(savedTask ? { task_id: savedTask.task_id } : {}),
        ...(opts.leaseTokenForIdempotency
          ? { lease_token: opts.leaseTokenForIdempotency }
          : {}),
        created_at: now,
      });
    }

    return {
      event: structuredClone(event),
      deduplicated: false,
      ...(savedTask ? { task: structuredClone(savedTask) } : {}),
      ...(savedRound ? { roundState: structuredClone(savedRound) } : {}),
      ...(opts?.leaseTokenForIdempotency
        ? { leaseToken: opts.leaseTokenForIdempotency }
        : {}),
    };
  }

  async addRoundSpend(
    tenantId: string,
    projectId: string,
    round: number,
    deltaUsd: number,
    category: 'machine' | 'tool' = 'machine',
  ): Promise<BoardRoundState> {
    const b = this.getOrCreate(tenantId, projectId);
    const now = new Date().toISOString();
    const existing = normalizeRoundState(
      b.rounds.get(round) ?? {
        round,
        paused: false,
        spent_usd: 0,
        machine_spent_usd: 0,
        tool_spent_usd: 0,
        total_spent_usd: 0,
        started_at: now,
        updated_at: now,
      },
    );
    const inc = Math.max(0, deltaUsd);
    const nextMachine =
      category === 'machine'
        ? Number((existing.machine_spent_usd + inc).toFixed(6))
        : existing.machine_spent_usd;
    const nextTool =
      category === 'tool'
        ? Number((existing.tool_spent_usd + inc).toFixed(6))
        : existing.tool_spent_usd;
    const nextTotal = Number((nextMachine + nextTool).toFixed(6));
    const updated: BoardRoundState = {
      ...existing,
      machine_spent_usd: nextMachine,
      tool_spent_usd: nextTool,
      total_spent_usd: nextTotal,
      spent_usd: nextTotal,
      updated_at: now,
    };
    b.rounds.set(round, updated);
    return structuredClone(updated);
  }

  async addTaskToolSpend(
    tenantId: string,
    projectId: string,
    taskId: string,
    deltaUsd: number,
  ): Promise<BoardTask | undefined> {
    const b = this.boards.get(boardPk(tenantId, projectId));
    const existing = b?.tasks.get(taskId);
    if (!existing) return undefined;
    const updated: BoardTask = {
      ...existing,
      tool_spent_usd: Number(
        ((existing.tool_spent_usd ?? 0) + Math.max(0, deltaUsd)).toFixed(6),
      ),
      updated_at: new Date().toISOString(),
    };
    b!.tasks.set(taskId, updated);
    return structuredClone(updated);
  }

  async listKnownBoards(): Promise<
    Array<{ tenantId: string; projectId: string }>
  > {
    return Array.from(this.boards.values()).map((b) => ({
      tenantId: b.tenantId,
      projectId: b.projectId,
    }));
  }
}

export interface DynamoDbBoardStoreConfig {
  tableName: string;
  region: string;
  docClient?: Pick<DynamoDBDocumentClient, 'send'>;
}

/**
 * Production DynamoDB board store backed by `exorig-board` (PK `board_pk`, SK `sk`),
 * using `TransactWriteCommand` with `attribute_not_exists` / `lease_version` conditions
 * for strictly monotonic sequence numbers, atomic idempotency, and race-free task leases.
 */
export class DynamoDbBoardStore implements BoardStore {
  private readonly tableName: string;
  private readonly doc: Pick<DynamoDBDocumentClient, 'send'>;
  private readonly knownBoards = new Map<
    string,
    { tenantId: string; projectId: string }
  >();

  constructor(config: DynamoDbBoardStoreConfig) {
    this.tableName = config.tableName;
    this.doc =
      config.docClient ??
      DynamoDBDocumentClient.from(
        new DynamoDBClient({ region: config.region }),
        { marshallOptions: { removeUndefinedValues: true } },
      );
  }

  private trackBoard(tenantId: string, projectId: string): void {
    this.knownBoards.set(boardPk(tenantId, projectId), { tenantId, projectId });
  }

  async getMeta(tenantId: string, projectId: string): Promise<BoardMeta> {
    this.trackBoard(tenantId, projectId);
    const out = await this.doc.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { board_pk: boardPk(tenantId, projectId), sk: 'META' },
      }),
    );
    const item = out.Item as Record<string, unknown> | undefined;
    if (!item) {
      return {
        head_seq: 0,
        current_round: 1,
        updated_at: new Date().toISOString(),
      };
    }
    return {
      head_seq: Number(item.head_seq ?? 0),
      current_round: Number(item.current_round ?? 1),
      updated_at: String(item.updated_at ?? new Date().toISOString()),
    };
  }

  async listEvents(
    tenantId: string,
    projectId: string,
    opts?: { since?: number; round?: number; limit?: number },
  ): Promise<{ events: BoardEvent[]; head_seq: number; has_more: boolean }> {
    this.trackBoard(tenantId, projectId);
    const meta = await this.getMeta(tenantId, projectId);
    const since = Math.max(0, Math.floor(opts?.since ?? 0));
    const limit = Math.min(500, Math.max(1, Math.floor(opts?.limit ?? 100)));

    const events: BoardEvent[] = [];
    let lastKey: Record<string, unknown> | undefined;
    let hasMore = false;

    do {
      const res = await this.doc.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression:
            'board_pk = :pk AND sk BETWEEN :startSk AND :endSk',
          ExpressionAttributeValues: {
            ':pk': boardPk(tenantId, projectId),
            ':startSk': eventSk(since + 1),
            ':endSk': 'EVENT#999999999999',
          },
          ExclusiveStartKey: lastKey,
          Limit: limit + 1,
        }),
      );
      for (const raw of res.Items ?? []) {
        const ev = (raw as { event?: BoardEvent }).event;
        if (!ev) continue;
        if (opts?.round !== undefined && ev.round !== opts.round) continue;
        if (events.length < limit) {
          events.push(ev);
        } else {
          hasMore = true;
          break;
        }
      }
      if (hasMore) break;
      lastKey = res.LastEvaluatedKey as Record<string, unknown> | undefined;
    } while (lastKey);

    return { events, head_seq: meta.head_seq, has_more: hasMore };
  }

  async getTask(
    tenantId: string,
    projectId: string,
    taskId: string,
  ): Promise<BoardTask | undefined> {
    this.trackBoard(tenantId, projectId);
    const out = await this.doc.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { board_pk: boardPk(tenantId, projectId), sk: taskSk(taskId) },
      }),
    );
    const item = out.Item as { task?: BoardTask } | undefined;
    return item?.task ? structuredClone(item.task) : undefined;
  }

  async listTasks(
    tenantId: string,
    projectId: string,
    round?: number,
  ): Promise<BoardTask[]> {
    this.trackBoard(tenantId, projectId);
    const tasks: BoardTask[] = [];
    let lastKey: Record<string, unknown> | undefined;
    do {
      const res = await this.doc.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: 'board_pk = :pk AND begins_with(sk, :prefix)',
          ExpressionAttributeValues: {
            ':pk': boardPk(tenantId, projectId),
            ':prefix': 'TASK#',
          },
          ExclusiveStartKey: lastKey,
        }),
      );
      for (const raw of res.Items ?? []) {
        const task = (raw as { task?: BoardTask }).task;
        if (task && (round === undefined || task.round === round)) {
          tasks.push(task);
        }
      }
      lastKey = res.LastEvaluatedKey as Record<string, unknown> | undefined;
    } while (lastKey);
    tasks.sort((a, z) => a.created_at.localeCompare(z.created_at));
    return tasks;
  }

  async getRound(
    tenantId: string,
    projectId: string,
    round: number,
  ): Promise<BoardRoundState | undefined> {
    this.trackBoard(tenantId, projectId);
    const out = await this.doc.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { board_pk: boardPk(tenantId, projectId), sk: roundSk(round) },
      }),
    );
    const item = out.Item as { round_state?: BoardRoundState } | undefined;
    return item?.round_state
      ? normalizeRoundState(structuredClone(item.round_state))
      : undefined;
  }

  async listRounds(
    tenantId: string,
    projectId: string,
  ): Promise<BoardRoundState[]> {
    this.trackBoard(tenantId, projectId);
    const rounds: BoardRoundState[] = [];
    let lastKey: Record<string, unknown> | undefined;
    do {
      const res = await this.doc.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: 'board_pk = :pk AND begins_with(sk, :prefix)',
          ExpressionAttributeValues: {
            ':pk': boardPk(tenantId, projectId),
            ':prefix': 'ROUND#',
          },
          ExclusiveStartKey: lastKey,
        }),
      );
      for (const raw of res.Items ?? []) {
        const rs = (raw as { round_state?: BoardRoundState }).round_state;
        if (rs) rounds.push(normalizeRoundState(rs));
      }
      lastKey = res.LastEvaluatedKey as Record<string, unknown> | undefined;
    } while (lastKey);
    rounds.sort((a, z) => a.round - z.round);
    return rounds;
  }

  async getLock(
    tenantId: string,
    projectId: string,
    path: string,
  ): Promise<BoardPathLock | undefined> {
    this.trackBoard(tenantId, projectId);
    const out = await this.doc.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { board_pk: boardPk(tenantId, projectId), sk: lockSk(path) },
      }),
    );
    const item = out.Item as { lock?: BoardPathLock } | undefined;
    return item?.lock ? structuredClone(item.lock) : undefined;
  }

  async listLocks(
    tenantId: string,
    projectId: string,
  ): Promise<BoardPathLock[]> {
    this.trackBoard(tenantId, projectId);
    const locks: BoardPathLock[] = [];
    let lastKey: Record<string, unknown> | undefined;
    do {
      const res = await this.doc.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: 'board_pk = :pk AND begins_with(sk, :prefix)',
          ExpressionAttributeValues: {
            ':pk': boardPk(tenantId, projectId),
            ':prefix': 'LOCK#',
          },
          ExclusiveStartKey: lastKey,
        }),
      );
      for (const raw of res.Items ?? []) {
        const lk = (raw as { lock?: BoardPathLock }).lock;
        if (lk) locks.push(lk);
      }
      lastKey = res.LastEvaluatedKey as Record<string, unknown> | undefined;
    } while (lastKey);
    locks.sort((a, z) => a.path.localeCompare(z.path));
    return locks;
  }

  async deleteLock(
    tenantId: string,
    projectId: string,
    path: string,
  ): Promise<void> {
    this.trackBoard(tenantId, projectId);
    await this.doc.send(
      new DeleteCommand({
        TableName: this.tableName,
        Key: { board_pk: boardPk(tenantId, projectId), sk: lockSk(path) },
      }),
    );
  }

  async findIdempotency(
    tenantId: string,
    projectId: string,
    key: string,
  ): Promise<BoardIdempotencyRecord | undefined> {
    this.trackBoard(tenantId, projectId);
    const out = await this.doc.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { board_pk: boardPk(tenantId, projectId), sk: idempSk(key) },
      }),
    );
    const item = out.Item as { record?: BoardIdempotencyRecord } | undefined;
    return item?.record ? structuredClone(item.record) : undefined;
  }

  async appendEventAtomic(
    tenantId: string,
    projectId: string,
    buildEvent: (seq: number, currentRound: number) => BoardEvent,
    opts?: AppendAtomicOptions,
  ): Promise<AppendAtomicResult> {
    this.trackBoard(tenantId, projectId);
    const pk = boardPk(tenantId, projectId);
    const MAX_RETRIES = 6;

    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
      if (opts?.idempotencyKey) {
        const existing = await this.findIdempotency(
          tenantId,
          projectId,
          opts.idempotencyKey,
        );
        if (existing) {
          const existingTask = existing.task_id
            ? await this.getTask(tenantId, projectId, existing.task_id)
            : undefined;
          return {
            event: existing.event,
            deduplicated: true,
            ...(existingTask ? { task: existingTask } : {}),
            ...(existing.lease_token ? { leaseToken: existing.lease_token } : {}),
          };
        }
      }

      const meta = await this.getMeta(tenantId, projectId);
      const nextSeq = meta.head_seq + 1;
      const targetRound = opts?.setCurrentRound ?? meta.current_round;
      const event = buildEvent(nextSeq, targetRound);
      const now = event.timestamp;

      const transactItems: Array<Record<string, unknown>> = [
        // 1. Advance META atomically conditioned on exact previous head_seq
        {
          Put: {
            TableName: this.tableName,
            Item: {
              board_pk: pk,
              sk: 'META',
              head_seq: nextSeq,
              current_round: targetRound,
              updated_at: now,
            },
            ...(meta.head_seq === 0
              ? { ConditionExpression: 'attribute_not_exists(sk)' }
              : {
                  ConditionExpression: 'head_seq = :expectedSeq',
                  ExpressionAttributeValues: { ':expectedSeq': meta.head_seq },
                }),
          },
        },
        // 2. Append strictly immutable event item
        {
          Put: {
            TableName: this.tableName,
            Item: {
              board_pk: pk,
              sk: eventSk(nextSeq),
              seq: nextSeq,
              round: event.round,
              event,
            },
            ConditionExpression: 'attribute_not_exists(sk)',
          },
        },
      ];

      // 3. Optional atomic idempotency key record
      if (opts?.idempotencyKey) {
        const idempRec: BoardIdempotencyRecord = {
          idempotency_key: opts.idempotencyKey,
          seq: nextSeq,
          event,
          ...(opts.taskUpsert ? { task_id: opts.taskUpsert.task_id } : {}),
          ...(opts.leaseTokenForIdempotency
            ? { lease_token: opts.leaseTokenForIdempotency }
            : {}),
          created_at: now,
        };
        transactItems.push({
          Put: {
            TableName: this.tableName,
            Item: {
              board_pk: pk,
              sk: idempSk(opts.idempotencyKey),
              record: idempRec,
            },
            ConditionExpression: 'attribute_not_exists(sk)',
          },
        });
      }

      // 4. Optional conditional task upsert (for race-free claim/renew/submit/review)
      if (opts?.taskUpsert) {
        const taskPut: Record<string, unknown> = {
          TableName: this.tableName,
          Item: {
            board_pk: pk,
            sk: taskSk(opts.taskUpsert.task_id),
            lease_version: opts.taskUpsert.lease_version,
            task: opts.taskUpsert,
          },
        };
        if (opts.expectedTaskVersion === -1) {
          taskPut.ConditionExpression = 'attribute_not_exists(sk)';
        } else if (opts.expectedTaskVersion !== undefined) {
          taskPut.ConditionExpression = 'lease_version = :expectedVer';
          taskPut.ExpressionAttributeValues = {
            ':expectedVer': opts.expectedTaskVersion,
          };
        }
        transactItems.push({ Put: taskPut });
      }

      // 5. Optional round state upsert
      if (opts?.roundUpsert) {
        transactItems.push({
          Put: {
            TableName: this.tableName,
            Item: {
              board_pk: pk,
              sk: roundSk(opts.roundUpsert.round),
              round_state: opts.roundUpsert,
            },
          },
        });
      }

      // 6. Optional atomic path lock upserts / deletes
      const lockStartIdx = transactItems.length;
      if (opts?.lockUpserts) {
        for (const entry of opts.lockUpserts) {
          const lockPut: Record<string, unknown> = {
            TableName: this.tableName,
            Item: {
              board_pk: pk,
              sk: lockSk(entry.lock.path),
              lock_version: entry.lock.lock_version,
              lock: entry.lock,
            },
          };
          if (entry.expectedLockVersion === -1) {
            lockPut.ConditionExpression = 'attribute_not_exists(sk)';
          } else if (entry.expectedLockVersion !== undefined) {
            lockPut.ConditionExpression = 'lock_version = :expectedLockVer';
            lockPut.ExpressionAttributeValues = {
              ':expectedLockVer': entry.expectedLockVersion,
            };
          }
          transactItems.push({ Put: lockPut });
        }
      }
      if (opts?.lockDeletes) {
        for (const p of opts.lockDeletes) {
          transactItems.push({
            Delete: {
              TableName: this.tableName,
              Key: { board_pk: pk, sk: lockSk(p) },
            },
          });
        }
      }

      try {
        await this.doc.send(
          new TransactWriteCommand({
            TransactItems: transactItems as never,
          }),
        );
        return {
          event,
          deduplicated: false,
          ...(opts?.taskUpsert ? { task: structuredClone(opts.taskUpsert) } : {}),
          ...(opts?.roundUpsert
            ? { roundState: structuredClone(opts.roundUpsert) }
            : {}),
          ...(opts?.leaseTokenForIdempotency
            ? { leaseToken: opts.leaseTokenForIdempotency }
            : {}),
        };
      } catch (err) {
        const e = err as {
          name?: string;
          CancellationReasons?: Array<{ Code?: string }>;
        };
        if (e.name !== 'TransactionCanceledException') {
          throw err;
        }
        // If idempotency key already existed, return deduplicated on next loop check
        if (opts?.idempotencyKey) {
          const dup = await this.findIdempotency(
            tenantId,
            projectId,
            opts.idempotencyKey,
          );
          if (dup) {
            const existingTask = dup.task_id
              ? await this.getTask(tenantId, projectId, dup.task_id)
              : undefined;
            return {
              event: dup.event,
              deduplicated: true,
              ...(existingTask ? { task: existingTask } : {}),
              ...(dup.lease_token ? { leaseToken: dup.lease_token } : {}),
            };
          }
        }
        // If task conditional failed (index 2 or 3), surface 409 immediately instead of retrying stale task version
        const taskIdx = opts?.idempotencyKey ? 3 : 2;
        if (
          opts?.taskUpsert &&
          e.CancellationReasons?.[taskIdx]?.Code === 'ConditionalCheckFailed'
        ) {
          throw new BoardError(
            `Concurrent modification on task "${opts.taskUpsert.task_id}"`,
            409,
            'task_conflict',
          );
        }
        if (opts?.lockUpserts && opts.lockUpserts.length > 0) {
          for (let i = 0; i < opts.lockUpserts.length; i++) {
            if (
              e.CancellationReasons?.[lockStartIdx + i]?.Code ===
              'ConditionalCheckFailed'
            ) {
              throw new BoardError(
                `Lock conflict on "${opts.lockUpserts[i].lock.path}"`,
                409,
                'lock_conflict',
              );
            }
          }
        }
        // Otherwise META seq raced with another writer: retry cleanly!
      }
    }

    throw new BoardError(
      'Board contention exceeded retry budget; please retry',
      409,
      'board_contention',
    );
  }

  async addRoundSpend(
    tenantId: string,
    projectId: string,
    round: number,
    deltaUsd: number,
    category: 'machine' | 'tool' = 'machine',
  ): Promise<BoardRoundState> {
    this.trackBoard(tenantId, projectId);
    const pk = boardPk(tenantId, projectId);
    const now = new Date().toISOString();
    const existing = normalizeRoundState(
      (await this.getRound(tenantId, projectId, round)) ?? {
        round,
        paused: false,
        spent_usd: 0,
        machine_spent_usd: 0,
        tool_spent_usd: 0,
        total_spent_usd: 0,
        started_at: now,
        updated_at: now,
      },
    );
    const inc = Math.max(0, deltaUsd);
    const nextMachine =
      category === 'machine'
        ? Number((existing.machine_spent_usd + inc).toFixed(6))
        : existing.machine_spent_usd;
    const nextTool =
      category === 'tool'
        ? Number((existing.tool_spent_usd + inc).toFixed(6))
        : existing.tool_spent_usd;
    const nextTotal = Number((nextMachine + nextTool).toFixed(6));
    const updated: BoardRoundState = {
      ...existing,
      machine_spent_usd: nextMachine,
      tool_spent_usd: nextTool,
      total_spent_usd: nextTotal,
      spent_usd: nextTotal,
      updated_at: now,
    };
    await this.doc.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { board_pk: pk, sk: roundSk(round) },
        UpdateExpression: 'SET round_state = :rs',
        ExpressionAttributeValues: { ':rs': updated },
      }),
    );
    return updated;
  }

  async addTaskToolSpend(
    tenantId: string,
    projectId: string,
    taskId: string,
    deltaUsd: number,
  ): Promise<BoardTask | undefined> {
    this.trackBoard(tenantId, projectId);
    const existing = await this.getTask(tenantId, projectId, taskId);
    if (!existing) return undefined;
    const updated: BoardTask = {
      ...existing,
      tool_spent_usd: Number(
        ((existing.tool_spent_usd ?? 0) + Math.max(0, deltaUsd)).toFixed(6),
      ),
      updated_at: new Date().toISOString(),
    };
    await this.doc.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { board_pk: boardPk(tenantId, projectId), sk: taskSk(taskId) },
        UpdateExpression: 'SET task = :t',
        ExpressionAttributeValues: { ':t': updated },
      }),
    );
    return updated;
  }

  async listKnownBoards(): Promise<
    Array<{ tenantId: string; projectId: string }>
  > {
    return Array.from(this.knownBoards.values());
  }
}
