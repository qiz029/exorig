import crypto from 'node:crypto';
import path from 'node:path';
import {
  ArtifactError,
  ArtifactService,
  assertTenantScopedKey,
  inferArtifactContentType,
  sanitizeArtifactFilename,
} from '../artifacts/service.js';
import type { ShowcaseService } from '../showcase/service.js';
import {
  deriveDefaultSlug,
  type ShowcaseMediaKind,
} from '../showcase/types.js';
import { InMemoryCheckpointStore, type CheckpointStore } from './store.js';
import {
  CheckpointError,
  DEFAULT_CHECKPOINT_MIN_INTERVAL_HOURS,
  DEFAULT_CHECKPOINT_TARGET_INTERVAL_HOURS,
  MAX_CHECKPOINT_INTERVAL_HOURS,
  MIN_CHECKPOINT_INTERVAL_HOURS,
  type CheckpointActor,
  type CheckpointArtifactBinding,
  type CheckpointArtifactInput,
  type CheckpointArtifactKind,
  type CheckpointCadencePolicy,
  type CheckpointListResponse,
  type CheckpointPresignResult,
  type CreateCheckpointInput,
  type ProjectCheckpointRecord,
  type PromoteCheckpointShowcaseResult,
  type UpdateCheckpointPolicyInput,
} from './types.js';

const MAX_EXPLANATION_BYTES = 32 * 1024; // 32 KB
const VALID_ARTIFACT_KINDS: ReadonlySet<CheckpointArtifactKind> = new Set([
  'image',
  'video',
  'model3d',
  'report',
  'file',
]);

export function inferCheckpointArtifactKind(
  filename: string,
  contentType?: string,
): CheckpointArtifactKind {
  const ct = (contentType ?? '').trim().toLowerCase();
  const ext = path.posix.extname(filename).toLowerCase();

  if (
    ct.startsWith('image/') ||
    ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg'].includes(ext)
  ) {
    return 'image';
  }
  if (
    ct.startsWith('video/') ||
    ['.mp4', '.webm', '.mov', '.mkv', '.avi'].includes(ext)
  ) {
    return 'video';
  }
  if (
    ct.startsWith('model/') ||
    ['.glb', '.gltf', '.obj', '.fbx', '.usd', '.usdz', '.stl'].includes(ext)
  ) {
    return 'model3d';
  }
  if (
    ct.startsWith('text/') ||
    ct === 'application/pdf' ||
    ct === 'application/json' ||
    ['.md', '.txt', '.log', '.csv', '.html', '.htm', '.pdf', '.json'].includes(
      ext,
    )
  ) {
    return 'report';
  }
  return 'file';
}

function clampIntervalHours(raw: unknown, field: string): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    throw new CheckpointError(
      `${field} must be a finite number`,
      400,
      'invalid_cadence_policy',
    );
  }
  const clamped = Math.min(
    MAX_CHECKPOINT_INTERVAL_HOURS,
    Math.max(MIN_CHECKPOINT_INTERVAL_HOURS, raw),
  );
  return Number(clamped.toFixed(2));
}

function assertTenantArtifactKey(tenantId: string, rawKey: string): string {
  try {
    return assertTenantScopedKey(tenantId, rawKey);
  } catch (err) {
    throw new CheckpointError(
      err instanceof Error
        ? err.message
        : `Artifact key must strictly start with "tenants/${tenantId}/"`,
      403,
      'invalid_artifact_key',
    );
  }
}

export interface CheckpointAutoEnrichContext {
  tenantId: string;
  projectId: string;
  previousCheckpointAt?: string;
}

export interface CheckpointAutoEnrichResult {
  round?: number;
  approved_task_ids?: string[];
  earliest_approved_task_at?: string;
  project_created_at?: string;
  spend_usd?: number;
}

export interface CheckpointServiceConfig {
  store?: CheckpointStore;
  artifactService?: ArtifactService;
  enrichContext?: (
    ctx: CheckpointAutoEnrichContext,
  ) =>
    | Promise<CheckpointAutoEnrichResult | undefined>
    | CheckpointAutoEnrichResult
    | undefined;
  nowMs?: () => number;
}

export class CheckpointService {
  private readonly store: CheckpointStore;
  private readonly artifactService: ArtifactService;
  private enrichContext?: CheckpointServiceConfig['enrichContext'];
  private readonly nowMsFn: () => number;
  /** Per-window reminder dedup map (`${tenantId}#${projectId}` -> last checkpoint_id or `'__initial__'`). */
  private readonly lastRemindedAfterCheckpointId = new Map<string, string>();

  constructor(config: CheckpointServiceConfig = {}) {
    this.store = config.store ?? new InMemoryCheckpointStore();
    this.artifactService = config.artifactService ?? new ArtifactService();
    this.enrichContext = config.enrichContext;
    this.nowMsFn = config.nowMs ?? (() => Date.now());
  }

  setEnrichContext(fn: CheckpointServiceConfig['enrichContext']): void {
    this.enrichContext = fn;
  }

  hasEnrichContext(): boolean {
    return typeof this.enrichContext === 'function';
  }

  private assertOwnerOrForeman(
    actor: CheckpointActor,
    tenantId: string,
    projectId: string,
  ): void {
    if (actor.tenant_id !== tenantId) {
      throw new CheckpointError(
        'Tenant scope mismatch',
        403,
        'tenant_scope_mismatch',
      );
    }
    if (actor.role !== 'owner' && actor.role !== 'foreman') {
      throw new CheckpointError(
        `Role "${actor.role}" is not permitted to access milestone checkpoints (requires owner or foreman)`,
        403,
        'forbidden',
      );
    }
    if (
      actor.role === 'foreman' &&
      (!actor.project_id || actor.project_id !== projectId)
    ) {
      throw new CheckpointError(
        `Foreman bound to project "${actor.project_id ?? 'none'}" cannot access checkpoints for project "${projectId}"`,
        403,
        'project_scope_mismatch',
      );
    }
  }

  private assertOwnerOnly(actor: CheckpointActor, tenantId: string): void {
    if (actor.tenant_id !== tenantId) {
      throw new CheckpointError(
        'Tenant scope mismatch',
        403,
        'tenant_scope_mismatch',
      );
    }
    if (actor.role !== 'owner') {
      throw new CheckpointError(
        'This checkpoint operation requires workspace owner permissions',
        403,
        'owner_required',
      );
    }
  }

  private async hydrateCheckpoint(
    record: ProjectCheckpointRecord,
  ): Promise<ProjectCheckpointRecord> {
    const copy = structuredClone(record);
    copy.artifacts = await Promise.all(
      (copy.artifacts ?? []).map(async (art) => {
        const previewUrl = await this.artifactService.presignGetKey(
          record.tenant_id,
          art.key,
        );
        return {
          ...art,
          preview_url: previewUrl,
        };
      }),
    );
    return copy;
  }

  private normalizeAndValidateArtifacts(
    tenantId: string,
    rawArtifacts: CheckpointArtifactInput[] | undefined,
    nowIso: string,
  ): CheckpointArtifactBinding[] {
    if (!Array.isArray(rawArtifacts) || rawArtifacts.length === 0) {
      return [];
    }
    const out: CheckpointArtifactBinding[] = [];
    for (const item of rawArtifacts) {
      if (!item || typeof item !== 'object') {
        throw new CheckpointError(
          'Each artifact binding must be an object with a tenant-scoped key',
          400,
          'invalid_artifact',
        );
      }
      const key = assertTenantArtifactKey(tenantId, item.key);
      const rawFilename = item.filename?.trim() || path.posix.basename(key);
      const filename = rawFilename || 'artifact';
      const contentType =
        item.content_type?.trim() || inferArtifactContentType(filename);
      const kind: CheckpointArtifactKind =
        item.kind && VALID_ARTIFACT_KINDS.has(item.kind)
          ? item.kind
          : inferCheckpointArtifactKind(filename, contentType);
      const artifactId =
        item.artifact_id?.trim() || `art_${crypto.randomBytes(6).toString('hex')}`;
      const sizeBytes =
        typeof item.size_bytes === 'number' &&
        Number.isFinite(item.size_bytes) &&
        item.size_bytes >= 0
          ? Math.floor(item.size_bytes)
          : undefined;
      out.push({
        artifact_id: artifactId,
        key,
        filename,
        kind,
        content_type: contentType,
        ...(sizeBytes !== undefined ? { size_bytes: sizeBytes } : {}),
        ...(item.caption?.trim()
          ? { caption: item.caption.trim().slice(0, 400) }
          : {}),
        ...(item.worker_id?.trim()
          ? { worker_id: item.worker_id.trim() }
          : {}),
        attached_at: nowIso,
      });
    }
    return out;
  }

  async getPolicy(
    tenantId: string,
    projectId: string,
  ): Promise<CheckpointCadencePolicy> {
    const existing = await this.store.getPolicy(tenantId, projectId);
    if (existing) {
      return existing;
    }
    return {
      tenant_id: tenantId,
      project_id: projectId,
      min_interval_hours: DEFAULT_CHECKPOINT_MIN_INTERVAL_HOURS,
      target_interval_hours: DEFAULT_CHECKPOINT_TARGET_INTERVAL_HOURS,
      updated_at: new Date(0).toISOString(),
    };
  }

  async updatePolicy(
    tenantId: string,
    projectId: string,
    input: UpdateCheckpointPolicyInput,
    actor?: CheckpointActor,
  ): Promise<CheckpointCadencePolicy> {
    if (actor) {
      this.assertOwnerOnly(actor, tenantId);
    }
    const current = await this.getPolicy(tenantId, projectId);
    const nextMin =
      input.min_interval_hours !== undefined
        ? clampIntervalHours(input.min_interval_hours, 'min_interval_hours')
        : current.min_interval_hours;
    const nextTarget =
      input.target_interval_hours !== undefined
        ? clampIntervalHours(
            input.target_interval_hours,
            'target_interval_hours',
          )
        : current.target_interval_hours;

    if (nextMin > nextTarget) {
      throw new CheckpointError(
        `min_interval_hours (${nextMin}) must be less than or equal to target_interval_hours (${nextTarget})`,
        400,
        'invalid_cadence_policy',
        {
          min_interval_hours: nextMin,
          target_interval_hours: nextTarget,
        },
      );
    }

    const updated: CheckpointCadencePolicy = {
      tenant_id: tenantId,
      project_id: projectId,
      min_interval_hours: nextMin,
      target_interval_hours: nextTarget,
      updated_at: new Date(this.nowMsFn()).toISOString(),
      ...(actor?.actor_id ? { updated_by: actor.actor_id } : {}),
    };
    await this.store.putPolicy(updated);
    return updated;
  }

  async listCheckpoints(
    tenantId: string,
    projectId: string,
    nowMsOverride?: number,
  ): Promise<CheckpointListResponse> {
    const policy = await this.getPolicy(tenantId, projectId);
    const raw = await this.store.listCheckpoints(tenantId, projectId);
    raw.sort((a, b) => b.created_at.localeCompare(a.created_at));

    const hydrated = await Promise.all(
      raw.map((rec) => this.hydrateCheckpoint(rec)),
    );

    const nowMs = nowMsOverride ?? this.nowMsFn();
    let hoursSinceLast: number | null = null;
    let nextAllowedAt: string | null = null;
    let milestoneDue = false;

    if (hydrated.length > 0) {
      const lastMs = Date.parse(hydrated[0].created_at);
      if (Number.isFinite(lastMs)) {
        const elapsedHours = Math.max(0, (nowMs - lastMs) / 3_600_000);
        hoursSinceLast = Number(elapsedHours.toFixed(2));
        nextAllowedAt = new Date(
          lastMs + policy.min_interval_hours * 3_600_000,
        ).toISOString();
        milestoneDue = elapsedHours >= policy.target_interval_hours;
      }
    }

    return {
      project_id: projectId,
      policy,
      checkpoints: hydrated,
      hours_since_last: hoursSinceLast,
      next_allowed_at: nextAllowedAt,
      milestone_due: milestoneDue,
    };
  }

  async getCheckpoint(
    tenantId: string,
    projectId: string,
    checkpointId: string,
  ): Promise<ProjectCheckpointRecord | undefined> {
    const rec = await this.store.getCheckpoint(
      tenantId,
      projectId,
      checkpointId,
    );
    return rec ? this.hydrateCheckpoint(rec) : undefined;
  }

  async createCheckpoint(
    tenantId: string,
    projectId: string,
    actor: CheckpointActor,
    input: CreateCheckpointInput,
    nowMsOverride?: number,
  ): Promise<ProjectCheckpointRecord> {
    this.assertOwnerOrForeman(actor, tenantId, projectId);

    const title = (input.title ?? '').trim();
    if (!title) {
      throw new CheckpointError('title is required', 400, 'invalid_input');
    }
    const explanationMd = (input.explanation_md ?? '').trim();
    if (!explanationMd) {
      throw new CheckpointError(
        'explanation_md is required',
        400,
        'invalid_input',
      );
    }
    if (Buffer.byteLength(explanationMd, 'utf8') > MAX_EXPLANATION_BYTES) {
      throw new CheckpointError(
        `explanation_md exceeds maximum size of ${MAX_EXPLANATION_BYTES} bytes (32 KB)`,
        400,
        'explanation_too_large',
      );
    }

    const nowMs = nowMsOverride ?? this.nowMsFn();
    const nowIso = new Date(nowMs).toISOString();

    const policy = await this.getPolicy(tenantId, projectId);
    const existing = await this.store.listCheckpoints(tenantId, projectId);
    existing.sort((a, b) => b.created_at.localeCompare(a.created_at));
    const latest = existing[0];

    let forced = false;
    if (latest) {
      const lastMs = Date.parse(latest.created_at);
      if (Number.isFinite(lastMs)) {
        const elapsedHours = Math.max(0, (nowMs - lastMs) / 3_600_000);
        if (elapsedHours < policy.min_interval_hours) {
          if (actor.role === 'owner' && input.force === true) {
            forced = true;
          } else {
            const remainingHours = Number(
              Math.max(0, policy.min_interval_hours - elapsedHours).toFixed(2),
            );
            const nextAllowedAt = new Date(
              lastMs + policy.min_interval_hours * 3_600_000,
            ).toISOString();
            throw new CheckpointError(
              `Milestone cadence cooldown active: ${remainingHours}h remaining before next milestone (min interval ${policy.min_interval_hours}h)`,
              409,
              'milestone_too_soon',
              {
                min_interval_hours: policy.min_interval_hours,
                remaining_hours: remainingHours,
                next_allowed_at: nextAllowedAt,
              },
            );
          }
        }
      }
    }

    const artifacts = this.normalizeAndValidateArtifacts(
      tenantId,
      input.artifacts,
      nowIso,
    );

    const enriched = this.enrichContext
      ? await Promise.resolve(
          this.enrichContext({
            tenantId,
            projectId,
            previousCheckpointAt: latest?.created_at,
          }),
        ).catch(() => undefined)
      : undefined;

    const parsedRoundId =
      typeof input.round_id === 'number' &&
      Number.isInteger(input.round_id) &&
      input.round_id > 0
        ? input.round_id
        : typeof input.round_id === 'string' && /^\d+$/.test(input.round_id.trim())
          ? Number(input.round_id.trim())
          : undefined;

    const round =
      typeof input.round === 'number' &&
      Number.isInteger(input.round) &&
      input.round > 0
        ? input.round
        : parsedRoundId ?? enriched?.round;

    const roundId: number | string | undefined =
      input.round_id !== undefined && String(input.round_id).trim() !== ''
        ? input.round_id
        : round;

    const branch = input.branch?.trim() || undefined;
    const commitShas = Array.isArray(input.commit_shas)
      ? Array.from(
          new Set(
            input.commit_shas
              .map((s) => (typeof s === 'string' ? s.trim() : ''))
              .filter((s) => s.length > 0),
          ),
        )
      : undefined;

    const taskIds = Array.isArray(input.task_ids)
      ? Array.from(
          new Set(
            input.task_ids
              .map((t) => (typeof t === 'string' ? t.trim() : ''))
              .filter((t) => t.length > 0),
          ),
        )
      : Array.from(new Set(enriched?.approved_task_ids ?? []));

    const spendUsd =
      typeof input.spend_usd === 'number' &&
      Number.isFinite(input.spend_usd) &&
      input.spend_usd >= 0
        ? Number(input.spend_usd.toFixed(4))
        : typeof enriched?.spend_usd === 'number' &&
            Number.isFinite(enriched.spend_usd) &&
            enriched.spend_usd >= 0
          ? Number(enriched.spend_usd.toFixed(4))
          : undefined;

    const windowStartIso =
      latest?.created_at ??
      enriched?.earliest_approved_task_at ??
      enriched?.project_created_at ??
      nowIso;
    const windowStartMs = Date.parse(windowStartIso);
    const windowHours = Number.isFinite(windowStartMs)
      ? Number(Math.max(0, (nowMs - windowStartMs) / 3_600_000).toFixed(2))
      : 0;

    const checkpointId = `cp_${crypto.randomBytes(6).toString('hex')}`;
    const summary = input.summary?.trim()
      ? input.summary.trim().slice(0, 500)
      : undefined;

    const authorRole: 'owner' | 'foreman' =
      actor.role === 'foreman' ? 'foreman' : 'owner';

    const record: ProjectCheckpointRecord = {
      checkpoint_id: checkpointId,
      tenant_id: tenantId,
      project_id: projectId,
      title: title.slice(0, 160),
      ...(summary ? { summary } : {}),
      explanation_md: explanationMd,
      ...(round !== undefined ? { round } : {}),
      ...(roundId !== undefined ? { round_id: roundId } : {}),
      ...(branch ? { branch } : {}),
      ...(commitShas && commitShas.length > 0 ? { commit_shas: commitShas } : {}),
      task_ids: taskIds,
      artifacts,
      ...(spendUsd !== undefined ? { spend_usd: spendUsd } : {}),
      window_start_at: windowStartIso,
      window_end_at: nowIso,
      window_hours: windowHours,
      created_by: actor.actor_id,
      created_by_role: authorRole,
      author_id: actor.actor_id,
      author_role: authorRole,
      ...(forced ? { forced: true } : {}),
      created_at: nowIso,
      updated_at: nowIso,
    };

    await this.store.putCheckpoint(record);
    return this.hydrateCheckpoint(record);
  }

  async presignUpload(
    tenantId: string,
    projectId: string,
    actor: CheckpointActor,
    rawFilename: string,
    contentType?: string,
  ): Promise<CheckpointPresignResult> {
    this.assertOwnerOrForeman(actor, tenantId, projectId);

    let safeName: string;
    try {
      safeName = sanitizeArtifactFilename(rawFilename);
    } catch (err) {
      throw new CheckpointError(
        err instanceof Error ? err.message : 'Invalid filename',
        err instanceof ArtifactError ? err.statusCode : 400,
        'invalid_filename',
      );
    }

    const key = `tenants/${tenantId}/projects/${projectId}/checkpoints/${this.nowMsFn()}-${safeName}`;
    const presigned = await this.artifactService.presignProjectKey(
      tenantId,
      key,
      contentType,
    );
    const kind = inferCheckpointArtifactKind(safeName, presigned.content_type);

    return {
      project_id: projectId,
      key: presigned.key,
      filename: safeName,
      kind,
      content_type: presigned.content_type,
      upload_url: presigned.upload_url,
      expires_in_seconds: presigned.expires_in_seconds,
    };
  }

  async attachArtifacts(
    tenantId: string,
    projectId: string,
    checkpointId: string,
    actor: CheckpointActor,
    rawArtifacts: CheckpointArtifactInput[],
  ): Promise<ProjectCheckpointRecord> {
    this.assertOwnerOrForeman(actor, tenantId, projectId);

    if (!Array.isArray(rawArtifacts) || rawArtifacts.length === 0) {
      throw new CheckpointError(
        'artifacts must be a non-empty array',
        400,
        'invalid_input',
      );
    }

    const existing = await this.store.getCheckpoint(
      tenantId,
      projectId,
      checkpointId,
    );
    if (!existing) {
      throw new CheckpointError(
        `Checkpoint "${checkpointId}" not found`,
        404,
        'checkpoint_not_found',
      );
    }

    const nowIso = new Date(this.nowMsFn()).toISOString();
    const validated = this.normalizeAndValidateArtifacts(
      tenantId,
      rawArtifacts,
      nowIso,
    );

    const updated: ProjectCheckpointRecord = {
      ...existing,
      artifacts: [...existing.artifacts, ...validated],
      updated_at: nowIso,
    };
    await this.store.putCheckpoint(updated);
    return this.hydrateCheckpoint(updated);
  }

  async deleteCheckpoint(
    tenantId: string,
    projectId: string,
    checkpointId: string,
    actor: CheckpointActor,
  ): Promise<{ deleted: true; checkpoint_id: string }> {
    this.assertOwnerOnly(actor, tenantId);
    const existed = await this.store.deleteCheckpoint(
      tenantId,
      projectId,
      checkpointId,
    );
    if (!existed) {
      throw new CheckpointError(
        `Checkpoint "${checkpointId}" not found`,
        404,
        'checkpoint_not_found',
      );
    }
    return { deleted: true, checkpoint_id: checkpointId };
  }

  async promoteToShowcaseDraft(
    tenantId: string,
    projectId: string,
    checkpointId: string,
    actor: CheckpointActor,
    showcaseService: ShowcaseService,
    projectDefaultName?: string,
  ): Promise<PromoteCheckpointShowcaseResult> {
    this.assertOwnerOrForeman(actor, tenantId, projectId);

    const existing = await this.store.getCheckpoint(
      tenantId,
      projectId,
      checkpointId,
    );
    if (!existing) {
      throw new CheckpointError(
        `Checkpoint "${checkpointId}" not found`,
        404,
        'checkpoint_not_found',
      );
    }

    let stagedMediaCount = 0;
    let firstImageMediaId: string | undefined;

    for (const art of existing.artifacts) {
      let showcaseKind: ShowcaseMediaKind | undefined;
      if (art.kind === 'image') showcaseKind = 'image';
      else if (art.kind === 'video') showcaseKind = 'video';
      else if (art.kind === 'model3d') showcaseKind = 'model';
      if (!showcaseKind) continue;

      const staged = await showcaseService.stageMediaFromTenantArtifact(
        tenantId,
        projectId,
        {
          source_s3_key: art.key,
          filename: art.filename,
          kind: showcaseKind,
          content_type: art.content_type,
          size_bytes: art.size_bytes,
          title: art.filename,
          caption: art.caption,
          uploaded_by: actor.actor_id,
        },
        projectDefaultName,
      );
      stagedMediaCount++;
      if (!firstImageMediaId && showcaseKind === 'image') {
        firstImageMediaId = staged.media.media_id;
      }
    }

    const existingPosts = await showcaseService.listPosts(tenantId, projectId);
    const takenSlugs = new Set(existingPosts.map((p) => p.slug));
    const cpSuffix = existing.checkpoint_id
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '')
      .slice(-6);
    const baseSlug = deriveDefaultSlug(existing.title, existing.checkpoint_id);
    let postSlug = `${baseSlug.slice(0, 40)}-${cpSuffix}`.replace(/-+/g, '-');
    while (takenSlugs.has(postSlug)) {
      postSlug = `${baseSlug.slice(0, 38)}-${crypto.randomBytes(3).toString('hex')}`;
    }

    const tags = ['milestone'];
    if (typeof existing.round === 'number' && existing.round > 0) {
      tags.push(`round-${existing.round}`);
    }

    const { post } = await showcaseService.createPost(
      tenantId,
      projectId,
      {
        slug: postSlug,
        title: existing.title,
        body_markdown: existing.explanation_md,
        status: 'draft',
        ...(firstImageMediaId ? { cover_media_id: firstImageMediaId } : {}),
        tags,
        author_label:
          existing.created_by_role === 'foreman' ? 'Cloud Foreman' : 'Owner',
      },
      projectDefaultName,
    );

    const nowIso = new Date(this.nowMsFn()).toISOString();
    const updated: ProjectCheckpointRecord = {
      ...existing,
      promoted_showcase_post_id: post.post_id,
      showcase_post_id: post.post_id,
      promoted_at: nowIso,
      updated_at: nowIso,
    };
    await this.store.putCheckpoint(updated);
    const hydrated = await this.hydrateCheckpoint(updated);

    return {
      checkpoint: hydrated,
      post,
      staged_media_count: stagedMediaCount,
    };
  }

  /**
   * Returns true at most once per milestone window when `hasApprovedTasksSinceLast` is true
   * and elapsed time since the previous checkpoint (or `projectStartAt`) >= `policy.target_interval_hours`.
   */
  async isMilestoneDueForReminder(
    tenantId: string,
    projectId: string,
    hasApprovedTasksSinceLast: boolean,
    opts?: {
      nowMs?: number;
      projectStartAt?: string;
    },
  ): Promise<boolean> {
    if (!hasApprovedTasksSinceLast) {
      return false;
    }

    const policy = await this.getPolicy(tenantId, projectId);
    const checkpoints = await this.store.listCheckpoints(tenantId, projectId);
    checkpoints.sort((a, b) => b.created_at.localeCompare(a.created_at));
    const latest = checkpoints[0];

    const windowKey = latest ? latest.checkpoint_id : '__initial__';
    const anchorIso = latest?.created_at ?? opts?.projectStartAt;
    if (!anchorIso) {
      return false;
    }

    const anchorMs = Date.parse(anchorIso);
    if (!Number.isFinite(anchorMs)) {
      return false;
    }

    const nowMs = opts?.nowMs ?? this.nowMsFn();
    const elapsedHours = Math.max(0, (nowMs - anchorMs) / 3_600_000);
    if (elapsedHours < policy.target_interval_hours) {
      return false;
    }

    const dedupKey = `${tenantId}#${projectId}`;
    if (this.lastRemindedAfterCheckpointId.get(dedupKey) === windowKey) {
      return false;
    }

    this.lastRemindedAfterCheckpointId.set(dedupKey, windowKey);
    return true;
  }
}
