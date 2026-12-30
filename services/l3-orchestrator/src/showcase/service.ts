import crypto from 'node:crypto';
import path from 'node:path';
import { changeDesign, publicDesign } from './design.js';
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  inferArtifactContentType,
  sanitizeArtifactFilename,
} from '../artifacts/service.js';
import type { TenantRecord } from '../tenants/types.js';
import {
  InMemoryShowcaseStore,
  type ShowcaseStore,
} from './store.js';
import {
  ShowcaseError,
  deriveDefaultHandle,
  deriveDefaultSlug,
  isReservedHandle,
  validateShowcaseHandle,
  validateShowcaseSlug,
  type AgentPublishMode,
  type CreateShowcasePostInput,
  type PresignProfileAssetInput,
  type PresignShowcaseMediaInput,
  type PresignShowcaseReleaseInput,
  type ProjectShowcaseRecord,
  type PublicMediaItem,
  type PublicPostItem,
  type PublicPostResponse,
  type PublicProjectCard,
  type PublicProjectDetail,
  type PublicProjectResponse,
  type PublicReleaseItem,
  type PublicShowcaseProfile,
  type PublicSiteResponse,
  type ShowcaseUpdate,
  type ShowcaseArtwork,
  type ShowcaseImageRef,
  type RegisterProfileAssetInput,
  type RegisterShowcaseMediaInput,
  type RegisterShowcaseReleaseInput,
  type ShowcaseCallerContext,
  type ShowcaseItemStatus,
  type ShowcaseMediaItem,
  type ShowcaseMediaKind,
  type ShowcasePost,
  type ShowcaseProfileAssetSlot,
  type ShowcaseReleaseItem,
  type ShowcaseReleasePlatform,
  type TenantShowcaseProfile,
  type UpdateShowcaseMediaInput,
  type UpdateShowcasePostInput,
  type UpdateShowcaseProfileInput,
  type UpdateShowcaseReleaseInput,
  type UpsertProjectShowcaseInput,
} from './types.js';

const PRESIGN_UPLOAD_TTL_SECONDS = 900; // 15m
const PRESIGN_GET_TTL_SECONDS = 3600; // 1h
const PRESIGN_DOWNLOAD_TTL_SECONDS = 600; // 10m
const MAX_PROFILE_ASSET_BYTES = 20 * 1024 * 1024; // 20 MB
const MAX_POST_BODY_BYTES = 32 * 1024; // 32 KB

const VALID_MEDIA_KINDS: ReadonlySet<ShowcaseMediaKind> = new Set([
  'image',
  'video',
  'model',
]);

const VALID_PLATFORMS: ReadonlySet<ShowcaseReleasePlatform> = new Set([
  'macos',
  'windows',
  'linux',
  'web',
  'other',
]);

const VALID_AGENT_PUBLISH_MODES: ReadonlySet<AgentPublishMode> = new Set([
  'disabled',
  'draft_only',
  'publish',
]);

const VALID_ITEM_STATUSES: ReadonlySet<ShowcaseItemStatus> = new Set([
  'draft',
  'published',
]);

const VALID_PROFILE_SLOTS: ReadonlySet<ShowcaseProfileAssetSlot> = new Set([
  'avatar',
  'banner',
]);

function inferMediaKind(filename: string, contentType?: string): ShowcaseMediaKind {
  const ct = (contentType ?? '').toLowerCase();
  const ext = path.posix.extname(filename).toLowerCase();
  if (ct.startsWith('video/') || ['.mp4', '.webm', '.mov'].includes(ext)) {
    return 'video';
  }
  if (ct.startsWith('model/') || ['.glb', '.gltf'].includes(ext)) {
    return 'model';
  }
  return 'image';
}

// Conditional profile writes use this timestamp as a compare-and-swap token.
function nextProfileTime(current: TenantShowcaseProfile): string {
  return new Date(
    Math.max(Date.now(), (Date.parse(current.updated_at) || 0) + 1),
  ).toISOString();
}

function isPublishedItem(item: { status?: ShowcaseItemStatus }): boolean {
  return item.status !== 'draft';
}

function normalizeOptionalUrl(
  raw: string | undefined,
  field: string,
): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ShowcaseError(
      `${field} must be a valid http(s) URL`,
      400,
      'invalid_url',
    );
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new ShowcaseError(
      `${field} must use http or https`,
      400,
      'invalid_url',
    );
  }
  return parsed.toString();
}

function normalizeTags(raw: string[] | undefined): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const clean = item.trim().slice(0, 32);
    if (clean && !seen.has(clean.toLowerCase())) {
      seen.add(clean.toLowerCase());
      out.push(clean);
      if (out.length >= 16) break;
    }
  }
  return out;
}

function sanitizeStorageKeySegment(raw: string, label: string): string {
  try {
    return sanitizeArtifactFilename(raw);
  } catch (err) {
    throw new ShowcaseError(
      err instanceof Error ? err.message : `Invalid ${label}`,
      400,
      'invalid_filename',
    );
  }
}

export function buildShowcaseProfileAssetPrefix(tenantId: string): string {
  return `showcase/${tenantId}/profile/`;
}

export function buildShowcaseMediaPrefix(
  tenantId: string,
  projectId: string,
): string {
  return `showcase/${tenantId}/${projectId}/media/`;
}

export function buildShowcaseReleasePrefix(
  tenantId: string,
  projectId: string,
): string {
  return `showcase/${tenantId}/${projectId}/releases/`;
}

function assertValidStorageKey(s3Key: string, expectedPrefix: string): string {
  if (typeof s3Key !== 'string') {
    throw new ShowcaseError('s3_key is required', 403, 'invalid_storage_key');
  }
  const trimmed = s3Key.trim();
  if (
    !trimmed ||
    trimmed.includes('\0') ||
    trimmed.includes('..') ||
    trimmed.includes('\\') ||
    !trimmed.startsWith(expectedPrefix) ||
    trimmed.length <= expectedPrefix.length
  ) {
    throw new ShowcaseError(
      'Storage key does not belong to this tenant/project showcase namespace',
      403,
      'invalid_storage_key',
    );
  }
  return trimmed;
}

function validatePostBody(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new ShowcaseError(
      'body_markdown is required',
      400,
      'invalid_input',
    );
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new ShowcaseError(
      'body_markdown cannot be empty',
      400,
      'invalid_input',
    );
  }
  if (Buffer.byteLength(trimmed, 'utf8') > MAX_POST_BODY_BYTES) {
    throw new ShowcaseError(
      `body_markdown exceeds maximum size of ${MAX_POST_BODY_BYTES} bytes (32 KB)`,
      400,
      'post_too_large',
    );
  }
  return trimmed;
}

export interface ShowcaseServiceConfig {
  store?: ShowcaseStore;
  /** S3 bucket for showcase media & release binaries (EXORIG_ARTIFACTS_BUCKET). Omit for in-memory mock URLs. */
  bucket?: string;
  region?: string;
  s3Client?: S3Client;
  presignUrlFn?: (
    client: S3Client,
    command: PutObjectCommand | GetObjectCommand,
    options: { expiresIn: number },
  ) => Promise<string>;
  /** Public apex domain for tenant subdomains (default "exorig.dev"). */
  publicDomain?: string;
  /** Public API base URL for release download redirect links (default "https://api.exorig.dev"). */
  publicApiBaseUrl?: string;
  /** Optional tenant listing hook for lazy handle resolution on GET /api/v1/public/sites/:handle. */
  listTenants?: () => Promise<TenantRecord[]>;
  /** Optional single-tenant lookup hook. */
  getTenant?: (tenantId: string) => Promise<TenantRecord | undefined>;
}

export class ShowcaseService {
  private readonly store: ShowcaseStore;
  private readonly bucket?: string;
  private readonly s3?: S3Client;
  private readonly presignUrlFn: (
    client: S3Client,
    command: PutObjectCommand | GetObjectCommand,
    options: { expiresIn: number },
  ) => Promise<string>;
  private readonly publicDomain: string;
  private readonly publicApiBaseUrl: string;
  private readonly listTenants?: () => Promise<TenantRecord[]>;
  private readonly getTenant?: (
    tenantId: string,
  ) => Promise<TenantRecord | undefined>;

  constructor(config: ShowcaseServiceConfig = {}) {
    this.store = config.store ?? new InMemoryShowcaseStore();
    this.bucket = config.bucket?.trim() || undefined;
    if (this.bucket) {
      this.s3 =
        config.s3Client ??
        new S3Client({ region: config.region ?? 'us-east-2' });
    }
    this.presignUrlFn =
      config.presignUrlFn ??
      ((client, cmd, options) => getSignedUrl(client, cmd, options));
    this.publicDomain = (config.publicDomain ?? 'exorig.dev')
      .trim()
      .replace(/^https?:\/\//, '')
      .replace(/\/+$/, '');
    this.publicApiBaseUrl = (
      config.publicApiBaseUrl ?? 'https://api.exorig.dev'
    )
      .trim()
      .replace(/\/+$/, '');
    this.listTenants = config.listTenants;
    this.getTenant = config.getTenant;
  }

  buildPublicUrl(handle: string): string {
    return `https://${handle}.${this.publicDomain}`;
  }

  private async presignPut(key: string, contentType: string): Promise<string> {
    if (this.bucket && this.s3) {
      const cmd = new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ContentType: contentType,
      });
      return this.presignUrlFn(this.s3, cmd, {
        expiresIn: PRESIGN_UPLOAD_TTL_SECONDS,
      });
    }
    return `https://mock-showcase-s3.local/upload/${encodeURIComponent(key)}?contentType=${encodeURIComponent(contentType)}`;
  }

  private async presignGet(
    key: string,
    opts?: { expiresIn?: number; contentDisposition?: string },
  ): Promise<string> {
    const expiresIn = opts?.expiresIn ?? PRESIGN_GET_TTL_SECONDS;
    if (this.bucket && this.s3) {
      const cmd = new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ...(opts?.contentDisposition
          ? { ResponseContentDisposition: opts.contentDisposition }
          : {}),
      });
      return this.presignUrlFn(this.s3, cmd, { expiresIn });
    }
    const disp = opts?.contentDisposition
      ? `?disposition=${encodeURIComponent(opts.contentDisposition)}`
      : '';
    return `https://mock-showcase-s3.local/object/${encodeURIComponent(key)}${disp}`;
  }

  private async deleteS3ObjectBestEffort(key: string | undefined): Promise<void> {
    if (!key || !this.bucket || !this.s3) return;
    await this.s3
      .send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }))
      .catch(() => undefined);
  }

  private async resolveProfileAssetUrls(
    profile: TenantShowcaseProfile,
  ): Promise<{ avatar_url?: string; banner_url?: string }> {
    const avatarUrl = profile.avatar_s3_key
      ? await this.presignGet(profile.avatar_s3_key)
      : profile.avatar_url;
    const bannerUrl = profile.banner_s3_key
      ? await this.presignGet(profile.banner_s3_key)
      : profile.banner_url;
    return {
      ...(avatarUrl ? { avatar_url: avatarUrl } : {}),
      ...(bannerUrl ? { banner_url: bannerUrl } : {}),
    };
  }

  async hydrateOwnerProfile(
    profile: TenantShowcaseProfile,
  ): Promise<TenantShowcaseProfile> {
    const urls = await this.resolveProfileAssetUrls(profile);
    return {
      ...profile,
      ...(urls.avatar_url ? { avatar_url: urls.avatar_url } : {}),
      ...(urls.banner_url ? { banner_url: urls.banner_url } : {}),
    };
  }

  async hydrateOwnerProjectShowcase(
    record: ProjectShowcaseRecord,
  ): Promise<ProjectShowcaseRecord> {
    const sortedMedia = [...(record.media ?? [])].sort(
      (a, b) => a.order - b.order,
    );
    const hydratedMedia: ShowcaseMediaItem[] = [];
    for (const m of sortedMedia) {
      const url = await this.presignGet(m.s3_key);
      hydratedMedia.push({
        ...m,
        status: m.status ?? 'published',
        url,
      });
    }
    const hydratedReleases: ShowcaseReleaseItem[] = (record.releases ?? []).map(
      (r) => ({
        ...r,
        status: r.status ?? 'published',
      }),
    );
    const posts = [...(record.posts ?? [])].sort((a, b) =>
      (b.published_at ?? b.created_at).localeCompare(
        a.published_at ?? a.created_at,
      ),
    );
    return {
      ...record,
      agent_publish_mode: record.agent_publish_mode ?? 'disabled',
      media: hydratedMedia,
      releases: hydratedReleases,
      posts,
    };
  }

  private async assertAgentCanStage(
    tenantId: string,
    projectId: string,
    caller: ShowcaseCallerContext,
  ): Promise<{
    mode: AgentPublishMode;
    canPublishDirectly: boolean;
    uploadedBy: string;
  }> {
    if (caller.role === 'owner') {
      return {
        mode: 'publish',
        canPublishDirectly: true,
        uploadedBy: caller.actorId,
      };
    }
    if (!caller.projectId || caller.projectId !== projectId) {
      throw new ShowcaseError(
        `Agent bound to project "${caller.projectId ?? 'none'}" cannot access showcase for project "${projectId}"`,
        403,
        'project_scope_mismatch',
      );
    }
    const existing = await this.store.getProjectShowcase(tenantId, projectId);
    const mode: AgentPublishMode = existing?.agent_publish_mode ?? 'disabled';
    if (mode === 'disabled') {
      throw new ShowcaseError(
        `Agent showcase publishing is disabled for project "${projectId}" (enable draft_only or publish in Showcase settings)`,
        403,
        'agent_showcase_disabled',
      );
    }
    // Only foreman in 'publish' mode may publish directly; regular workers ALWAYS stage as 'draft'!
    const canPublishDirectly = mode === 'publish' && caller.role === 'foreman';
    const uploadedBy = caller.workerId
      ? `worker:${caller.workerId}`
      : caller.actorId;
    return { mode, canPublishDirectly, uploadedBy };
  }

  async ensureTenantProfile(
    tenant: Pick<TenantRecord, 'tenant_id' | 'name'> & { owner_email?: string },
  ): Promise<TenantShowcaseProfile> {
    const existing = await this.store.getProfile(tenant.tenant_id);
    if (existing) {
      return this.hydrateOwnerProfile(existing);
    }

    const baseHandle = deriveDefaultHandle(
      tenant.owner_email || tenant.name,
      tenant.tenant_id,
    );
    for (let attempt = 0; ; attempt++) {
      const handle =
        attempt === 0
          ? baseHandle
          : `${baseHandle.slice(0, 27)}-${crypto.randomBytes(2).toString('hex')}`;
      const now = new Date().toISOString();
      const profile: TenantShowcaseProfile = {
        tenant_id: tenant.tenant_id,
        handle,
        display_name: (tenant.name || handle).trim(),
        created_at: now,
        updated_at: now,
      };
      try {
        await this.store.putProfile(profile, null);
        return this.hydrateOwnerProfile(profile);
      } catch (err) {
        if (
          err instanceof ShowcaseError &&
          err.code === 'handle_taken' &&
          attempt < 7
        )
          continue;
        if (err instanceof ShowcaseError && err.code === 'design_conflict') {
          const created = await this.store.getProfile(tenant.tenant_id);
          if (created) return this.hydrateOwnerProfile(created);
        }
        throw err;
      }
    }
  }

  async getOrCreateProfileForTenant(
    tenantId: string,
    fallbackNameOrEmail?: string,
  ): Promise<TenantShowcaseProfile> {
    const existing = await this.store.getProfile(tenantId);
    if (existing) return this.hydrateOwnerProfile(existing);
    const tenant = this.getTenant
      ? await this.getTenant(tenantId).catch(() => undefined)
      : undefined;
    return this.ensureTenantProfile({
      tenant_id: tenantId,
      name: tenant?.name || fallbackNameOrEmail || tenantId,
      owner_email:
        fallbackNameOrEmail && fallbackNameOrEmail.includes('@')
          ? fallbackNameOrEmail
          : undefined,
    });
  }

  private async profileForWrite(
    tenantId: string,
    email?: string,
  ): Promise<TenantShowcaseProfile> {
    const existing = await this.store.getProfile(tenantId);
    if (existing) return existing;
    // The owner view includes expiring signed image URLs. Only persist the raw record.
    await this.getOrCreateProfileForTenant(tenantId, email);
    return (await this.store.getProfile(tenantId))!;
  }

  async updateDesign(tenantId: string, input: unknown, email?: string) {
    const current = await this.profileForWrite(tenantId, email);
    const state = changeDesign(current.design_state, input);
    await this.store.putProfile(
      {
        ...current,
        design_state: state,
        updated_at: nextProfileTime(current),
      },
      current,
    );
    return state;
  }

  async updateProfile(
    tenantId: string,
    patch: UpdateShowcaseProfileInput,
    fallbackNameOrEmail?: string,
  ): Promise<TenantShowcaseProfile> {
    const current = await this.profileForWrite(tenantId, fallbackNameOrEmail);
    const nextHandle =
      patch.handle !== undefined
        ? validateShowcaseHandle(patch.handle)
        : current.handle;
    const nextDisplayName =
      patch.display_name !== undefined
        ? patch.display_name.trim()
        : current.display_name;
    if (!nextDisplayName) {
      throw new ShowcaseError(
        'display_name cannot be empty',
        400,
        'invalid_input',
      );
    }

    const nextBio =
      patch.bio !== undefined ? patch.bio.trim() || undefined : current.bio;
    const nextAvatarUrl =
      patch.avatar_url !== undefined
        ? normalizeOptionalUrl(patch.avatar_url, 'avatar_url')
        : current.avatar_url;
    const nextBannerUrl =
      patch.banner_url !== undefined
        ? normalizeOptionalUrl(patch.banner_url, 'banner_url')
        : current.banner_url;
    const nextWebsiteUrl =
      patch.website_url !== undefined
        ? normalizeOptionalUrl(patch.website_url, 'website_url')
        : current.website_url;
    const nextAccentColor =
      patch.accent_color !== undefined
        ? patch.accent_color.trim() || undefined
        : current.accent_color;

    const updated: TenantShowcaseProfile = {
      ...current,
      handle: nextHandle,
      display_name: nextDisplayName.slice(0, 80),
      bio: nextBio ? nextBio.slice(0, 500) : undefined,
      avatar_url: nextAvatarUrl,
      ...(patch.avatar_url !== undefined ? { avatar_s3_key: undefined } : {}),
      banner_url: nextBannerUrl,
      ...(patch.banner_url !== undefined ? { banner_s3_key: undefined } : {}),
      website_url: nextWebsiteUrl,
      accent_color: nextAccentColor ? nextAccentColor.slice(0, 32) : undefined,
      updated_at: nextProfileTime(current),
    };
    await this.store.putProfile(updated, current);
    return this.hydrateOwnerProfile(updated);
  }

  async presignProfileAsset(
    tenantId: string,
    input: PresignProfileAssetInput,
  ): Promise<{
    slot: ShowcaseProfileAssetSlot;
    s3_key: string;
    filename: string;
    content_type: string;
    upload_url: string;
    expires_in_seconds: number;
  }> {
    const slot = (input.slot ?? '').trim().toLowerCase() as ShowcaseProfileAssetSlot;
    if (!VALID_PROFILE_SLOTS.has(slot)) {
      throw new ShowcaseError(
        'slot must be "avatar" or "banner"',
        400,
        'invalid_slot',
      );
    }
    const safeFilename = sanitizeStorageKeySegment(input.filename, 'filename');
    const contentType =
      input.content_type?.trim() || inferArtifactContentType(safeFilename);
    if (!contentType.toLowerCase().startsWith('image/')) {
      throw new ShowcaseError(
        `Profile ${slot} must be an image content type (got "${contentType}")`,
        400,
        'invalid_content_type',
      );
    }
    if (
      typeof input.size_bytes === 'number' &&
      Number.isFinite(input.size_bytes) &&
      input.size_bytes > MAX_PROFILE_ASSET_BYTES
    ) {
      throw new ShowcaseError(
        `Profile ${slot} exceeds 20 MB limit`,
        400,
        'file_too_large',
      );
    }
    const assetId = crypto.randomBytes(6).toString('hex');
    const s3Key = `${buildShowcaseProfileAssetPrefix(tenantId)}${slot}-${assetId}-${safeFilename}`;
    const uploadUrl = await this.presignPut(s3Key, contentType);
    return {
      slot,
      s3_key: s3Key,
      filename: safeFilename,
      content_type: contentType,
      upload_url: uploadUrl,
      expires_in_seconds: PRESIGN_UPLOAD_TTL_SECONDS,
    };
  }

  async registerProfileAsset(
    tenantId: string,
    input: RegisterProfileAssetInput,
    fallbackNameOrEmail?: string,
  ): Promise<TenantShowcaseProfile> {
    const slot = (input.slot ?? '').trim().toLowerCase() as ShowcaseProfileAssetSlot;
    if (!VALID_PROFILE_SLOTS.has(slot)) {
      throw new ShowcaseError(
        'slot must be "avatar" or "banner"',
        400,
        'invalid_slot',
      );
    }
    const prefix = buildShowcaseProfileAssetPrefix(tenantId);
    const s3Key = assertValidStorageKey(input.s3_key, prefix);
    if (
      input.content_type &&
      !input.content_type.trim().toLowerCase().startsWith('image/')
    ) {
      throw new ShowcaseError(
        `Profile ${slot} must be an image content type`,
        400,
        'invalid_content_type',
      );
    }
    if (
      typeof input.size_bytes === 'number' &&
      Number.isFinite(input.size_bytes) &&
      input.size_bytes > MAX_PROFILE_ASSET_BYTES
    ) {
      throw new ShowcaseError(
        `Profile ${slot} exceeds 20 MB limit`,
        400,
        'file_too_large',
      );
    }

    const current = await this.profileForWrite(tenantId, fallbackNameOrEmail);
    const oldKey =
      slot === 'avatar' ? current.avatar_s3_key : current.banner_s3_key;
    const updated: TenantShowcaseProfile = {
      ...current,
      ...(slot === 'avatar'
        ? { avatar_s3_key: s3Key, avatar_url: undefined }
        : { banner_s3_key: s3Key, banner_url: undefined }),
      updated_at: nextProfileTime(current),
    };
    await this.store.putProfile(updated, current);
    if (oldKey && oldKey !== s3Key) {
      await this.deleteS3ObjectBestEffort(oldKey);
    }
    return this.hydrateOwnerProfile(updated);
  }

  async deleteProfileAsset(
    tenantId: string,
    rawSlot: string,
    fallbackNameOrEmail?: string,
  ): Promise<TenantShowcaseProfile> {
    const slot = rawSlot.trim().toLowerCase() as ShowcaseProfileAssetSlot;
    if (!VALID_PROFILE_SLOTS.has(slot)) {
      throw new ShowcaseError(
        'slot must be "avatar" or "banner"',
        400,
        'invalid_slot',
      );
    }
    const current = await this.profileForWrite(tenantId, fallbackNameOrEmail);
    const oldKey =
      slot === 'avatar' ? current.avatar_s3_key : current.banner_s3_key;
    const updated: TenantShowcaseProfile = {
      ...current,
      ...(slot === 'avatar'
        ? { avatar_s3_key: undefined, avatar_url: undefined }
        : { banner_s3_key: undefined, banner_url: undefined }),
      updated_at: nextProfileTime(current),
    };
    await this.store.putProfile(updated, current);
    if (oldKey) {
      await this.deleteS3ObjectBestEffort(oldKey);
    }
    return this.hydrateOwnerProfile(updated);
  }

  async getProjectShowcase(
    tenantId: string,
    projectId: string,
  ): Promise<ProjectShowcaseRecord | undefined> {
    const rec = await this.store.getProjectShowcase(tenantId, projectId);
    return rec ? this.hydrateOwnerProjectShowcase(rec) : undefined;
  }

  async getOwnerProjectShowcase(
    tenantId: string,
    projectId: string,
  ): Promise<ProjectShowcaseRecord | undefined> {
    return this.getProjectShowcase(tenantId, projectId);
  }

  async listProjectShowcases(
    tenantId: string,
  ): Promise<ProjectShowcaseRecord[]> {
    const raw = await this.store.listProjectShowcases(tenantId);
    const out: ProjectShowcaseRecord[] = [];
    for (const rec of raw) {
      out.push(await this.hydrateOwnerProjectShowcase(rec));
    }
    return out;
  }

  async upsertProjectShowcase(
    tenantId: string,
    projectId: string,
    patch: UpsertProjectShowcaseInput,
    projectDefaultName?: string,
  ): Promise<ProjectShowcaseRecord> {
    const existing = await this.store.getProjectShowcase(tenantId, projectId);
    const all = await this.store.listProjectShowcases(tenantId);

    const desiredSlug =
      patch.slug !== undefined
        ? validateShowcaseSlug(patch.slug)
        : existing?.slug ??
          deriveDefaultSlug(
            patch.title || projectDefaultName || projectId,
            projectId,
          );

    const conflict = all.find(
      (p) => p.project_id !== projectId && p.slug === desiredSlug,
    );
    if (conflict) {
      throw new ShowcaseError(
        `Slug "${desiredSlug}" is already used by another project in this workspace`,
        409,
        'slug_taken',
      );
    }

    let nextAgentMode: AgentPublishMode =
      existing?.agent_publish_mode ?? 'disabled';
    if (patch.agent_publish_mode !== undefined) {
      const m = String(patch.agent_publish_mode)
        .trim()
        .toLowerCase() as AgentPublishMode;
      if (!VALID_AGENT_PUBLISH_MODES.has(m)) {
        throw new ShowcaseError(
          `Invalid agent_publish_mode "${String(patch.agent_publish_mode)}" (expected disabled, draft_only, or publish)`,
          400,
          'invalid_input',
        );
      }
      nextAgentMode = m;
    }

    const now = new Date().toISOString();
    const nextTitle =
      patch.title !== undefined
        ? patch.title.trim()
        : existing?.title || (projectDefaultName || projectId).trim();
    if (!nextTitle) {
      throw new ShowcaseError('title is required', 400, 'invalid_input');
    }

    const nextPublished =
      patch.published !== undefined
        ? Boolean(patch.published)
        : Boolean(existing?.published);

    let nextCoverMediaId = existing?.cover_media_id;
    if (patch.cover_media_id !== undefined) {
      if (patch.cover_media_id === null || patch.cover_media_id === '') {
        nextCoverMediaId = undefined;
      } else {
        const candidateId = patch.cover_media_id.trim();
        const mediaList = existing?.media ?? [];
        if (
          mediaList.length > 0 &&
          !mediaList.some((m) => m.media_id === candidateId)
        ) {
          throw new ShowcaseError(
            `cover_media_id "${candidateId}" not found in project media`,
            404,
            'media_not_found',
          );
        }
        nextCoverMediaId = candidateId;
      }
    }

    const nextRecord: ProjectShowcaseRecord = {
      tenant_id: tenantId,
      project_id: projectId,
      slug: desiredSlug,
      published: nextPublished,
      agent_publish_mode: nextAgentMode,
      title: nextTitle.slice(0, 120),
      tagline:
        patch.tagline !== undefined
          ? patch.tagline.trim().slice(0, 240) || undefined
          : existing?.tagline,
      description_markdown:
        patch.description_markdown !== undefined
          ? patch.description_markdown.trim().slice(0, 16_000) || undefined
          : existing?.description_markdown,
      tags:
        patch.tags !== undefined
          ? normalizeTags(patch.tags)
          : existing?.tags ?? [],
      cover_media_id: nextCoverMediaId,
      media: existing?.media ?? [],
      releases: existing?.releases ?? [],
      posts: existing?.posts ?? [],
      published_at: nextPublished
        ? existing?.published_at ?? now
        : existing?.published_at,
      created_at: existing?.created_at ?? now,
      updated_at: now,
    };

    await this.store.putProjectShowcase(nextRecord);
    return this.hydrateOwnerProjectShowcase(nextRecord);
  }

  async presignMediaUpload(
    tenantId: string,
    projectId: string,
    input: PresignShowcaseMediaInput,
    caller?: ShowcaseCallerContext,
  ): Promise<{
    media_id: string;
    kind: ShowcaseMediaKind;
    s3_key: string;
    filename: string;
    content_type: string;
    upload_url: string;
    expires_in_seconds: number;
  }> {
    if (caller && caller.role !== 'owner') {
      await this.assertAgentCanStage(tenantId, projectId, caller);
    }
    const safeFilename = sanitizeStorageKeySegment(input.filename, 'filename');
    const contentType =
      input.content_type?.trim() || inferArtifactContentType(safeFilename);
    const kind =
      input.kind && VALID_MEDIA_KINDS.has(input.kind)
        ? input.kind
        : inferMediaKind(safeFilename, contentType);
    const mediaId = `med_${crypto.randomBytes(6).toString('hex')}`;
    const s3Key = `${buildShowcaseMediaPrefix(tenantId, projectId)}${mediaId}-${safeFilename}`;
    const uploadUrl = await this.presignPut(s3Key, contentType);
    return {
      media_id: mediaId,
      kind,
      s3_key: s3Key,
      filename: safeFilename,
      content_type: contentType,
      upload_url: uploadUrl,
      expires_in_seconds: PRESIGN_UPLOAD_TTL_SECONDS,
    };
  }

  async stageMediaFromTenantArtifact(
    tenantId: string,
    projectId: string,
    input: {
      source_s3_key: string;
      filename: string;
      kind?: ShowcaseMediaKind;
      content_type?: string;
      size_bytes?: number;
      title?: string;
      caption?: string;
      uploaded_by?: string;
    },
    projectDefaultName?: string,
  ): Promise<{ media: ShowcaseMediaItem; showcase: ProjectShowcaseRecord }> {
    const tenantPrefix = `tenants/${tenantId}/`;
    const sourceKey = assertValidStorageKey(input.source_s3_key, tenantPrefix);
    const safeFilename = sanitizeStorageKeySegment(input.filename, 'filename');
    const contentType =
      input.content_type?.trim() || inferArtifactContentType(safeFilename);
    const kind =
      input.kind && VALID_MEDIA_KINDS.has(input.kind)
        ? input.kind
        : inferMediaKind(safeFilename, contentType);

    const mediaId = `med_${crypto.randomBytes(6).toString('hex')}`;
    const destKey = `${buildShowcaseMediaPrefix(tenantId, projectId)}${mediaId}-${safeFilename}`;

    if (this.bucket && this.s3) {
      const encodedSource = `${this.bucket}/${encodeURIComponent(sourceKey).replace(/%2F/g, '/')}`;
      await this.s3.send(
        new CopyObjectCommand({
          Bucket: this.bucket,
          CopySource: encodedSource,
          Key: destKey,
          ContentType: contentType,
          MetadataDirective: 'REPLACE',
        }),
      );
    }

    let existing = await this.store.getProjectShowcase(tenantId, projectId);
    if (!existing) {
      await this.upsertProjectShowcase(
        tenantId,
        projectId,
        {},
        projectDefaultName,
      );
      existing = (await this.store.getProjectShowcase(tenantId, projectId))!;
    }

    const sizeBytes =
      typeof input.size_bytes === 'number' &&
      Number.isFinite(input.size_bytes) &&
      input.size_bytes >= 0
        ? Math.floor(input.size_bytes)
        : 0;

    const item: ShowcaseMediaItem = {
      media_id: mediaId,
      kind,
      ...(input.title?.trim() ? { title: input.title.trim().slice(0, 120) } : {}),
      ...(input.caption?.trim()
        ? { caption: input.caption.trim().slice(0, 400) }
        : {}),
      s3_key: destKey,
      content_type: contentType,
      size_bytes: sizeBytes,
      order: existing.media.length,
      status: 'draft',
      ...(input.uploaded_by ? { uploaded_by: input.uploaded_by } : {}),
      created_at: new Date().toISOString(),
    };

    const nextMedia = [...existing.media, item].sort((a, b) => a.order - b.order);
    const updated: ProjectShowcaseRecord = {
      ...existing,
      media: nextMedia,
      updated_at: new Date().toISOString(),
    };
    await this.store.putProjectShowcase(updated);
    const hydrated = await this.hydrateOwnerProjectShowcase(updated);
    const hydratedItem =
      hydrated.media.find((m) => m.media_id === mediaId) ?? item;
    return { media: hydratedItem, showcase: hydrated };
  }

  async registerMedia(
    tenantId: string,
    projectId: string,
    input: RegisterShowcaseMediaInput,
    projectDefaultName?: string,
    caller?: ShowcaseCallerContext,
  ): Promise<{ media: ShowcaseMediaItem; showcase: ProjectShowcaseRecord }> {
    const auth = caller
      ? await this.assertAgentCanStage(tenantId, projectId, caller)
      : { mode: 'publish' as AgentPublishMode, canPublishDirectly: true, uploadedBy: undefined };

    const prefix = buildShowcaseMediaPrefix(tenantId, projectId);
    const s3Key = assertValidStorageKey(input.s3_key, prefix);
    const filename = path.posix.basename(s3Key);
    const contentType =
      input.content_type?.trim() || inferArtifactContentType(filename);
    const kind =
      input.kind && VALID_MEDIA_KINDS.has(input.kind)
        ? input.kind
        : inferMediaKind(filename, contentType);

    let existing = await this.store.getProjectShowcase(tenantId, projectId);
    if (!existing) {
      await this.upsertProjectShowcase(
        tenantId,
        projectId,
        {},
        projectDefaultName,
      );
      existing = (await this.store.getProjectShowcase(tenantId, projectId))!;
    }

    const mediaId =
      input.media_id?.trim() || `med_${crypto.randomBytes(6).toString('hex')}`;
    const sizeBytes =
      typeof input.size_bytes === 'number' &&
      Number.isFinite(input.size_bytes) &&
      input.size_bytes >= 0
        ? Math.floor(input.size_bytes)
        : 0;
    const order =
      typeof input.order === 'number' && Number.isFinite(input.order)
        ? Math.floor(input.order)
        : existing.media.length;

    const effectiveStatus: ShowcaseItemStatus = auth.canPublishDirectly
      ? input.status === 'draft'
        ? 'draft'
        : 'published'
      : 'draft';

    const item: ShowcaseMediaItem = {
      media_id: mediaId,
      kind,
      ...(input.title?.trim() ? { title: input.title.trim().slice(0, 120) } : {}),
      ...(input.caption?.trim()
        ? { caption: input.caption.trim().slice(0, 400) }
        : {}),
      s3_key: s3Key,
      content_type: contentType,
      size_bytes: sizeBytes,
      order,
      status: effectiveStatus,
      ...(auth.uploadedBy ? { uploaded_by: auth.uploadedBy } : {}),
      created_at: new Date().toISOString(),
    };

    const nextMedia = [
      ...existing.media.filter((m) => m.media_id !== mediaId),
      item,
    ].sort((a, b) => a.order - b.order);

    // Agents in draft_only (and regular workers) cannot hijack cover_media_id
    const allowCoverChange = auth.canPublishDirectly && effectiveStatus === 'published';
    const nextCover =
      allowCoverChange &&
      (input.set_as_cover || (!existing.cover_media_id && kind === 'image'))
        ? mediaId
        : existing.cover_media_id;

    const updated: ProjectShowcaseRecord = {
      ...existing,
      media: nextMedia,
      cover_media_id: nextCover,
      updated_at: new Date().toISOString(),
    };
    await this.store.putProjectShowcase(updated);
    const hydrated = await this.hydrateOwnerProjectShowcase(updated);
    const hydratedItem =
      hydrated.media.find((m) => m.media_id === mediaId) ?? item;
    return { media: hydratedItem, showcase: hydrated };
  }

  async reorderMedia(
    tenantId: string,
    projectId: string,
    mediaIds: string[],
  ): Promise<ProjectShowcaseRecord> {
    if (!Array.isArray(mediaIds)) {
      throw new ShowcaseError(
        'media_ids must be an array of media IDs',
        400,
        'invalid_media_order',
      );
    }
    const existing = await this.store.getProjectShowcase(tenantId, projectId);
    if (!existing) {
      throw new ShowcaseError('Project showcase not found', 404, 'not_found');
    }
    if (mediaIds.length !== existing.media.length) {
      throw new ShowcaseError(
        `media_ids must include all ${existing.media.length} media item(s) in the project`,
        400,
        'invalid_media_order',
      );
    }
    const byId = new Map(existing.media.map((m) => [m.media_id, m]));
    const seen = new Set<string>();
    const reordered: ShowcaseMediaItem[] = [];
    for (let i = 0; i < mediaIds.length; i++) {
      const id = typeof mediaIds[i] === 'string' ? mediaIds[i].trim() : '';
      if (!id || seen.has(id) || !byId.has(id)) {
        throw new ShowcaseError(
          `Invalid or duplicate media_id "${id}" in reorder request`,
          400,
          'invalid_media_order',
        );
      }
      seen.add(id);
      reordered.push({ ...byId.get(id)!, order: i });
    }
    const updated: ProjectShowcaseRecord = {
      ...existing,
      media: reordered,
      updated_at: new Date().toISOString(),
    };
    await this.store.putProjectShowcase(updated);
    return this.hydrateOwnerProjectShowcase(updated);
  }

  async updateMediaStatus(
    tenantId: string,
    projectId: string,
    mediaId: string,
    input: UpdateShowcaseMediaInput,
  ): Promise<{ media: ShowcaseMediaItem; showcase: ProjectShowcaseRecord }> {
    const existing = await this.store.getProjectShowcase(tenantId, projectId);
    if (!existing) {
      throw new ShowcaseError('Project showcase not found', 404, 'not_found');
    }
    const idx = existing.media.findIndex((m) => m.media_id === mediaId);
    if (idx < 0) {
      throw new ShowcaseError(
        `Media "${mediaId}" not found`,
        404,
        'media_not_found',
      );
    }
    const cur = existing.media[idx];
    let nextStatus = cur.status ?? 'published';
    if (input.status !== undefined) {
      if (!VALID_ITEM_STATUSES.has(input.status)) {
        throw new ShowcaseError(
          `Invalid media status "${String(input.status)}"`,
          400,
          'invalid_input',
        );
      }
      nextStatus = input.status;
    }
    const updatedItem: ShowcaseMediaItem = {
      ...cur,
      status: nextStatus,
      ...(input.title !== undefined
        ? { title: input.title.trim().slice(0, 120) || undefined }
        : {}),
      ...(input.caption !== undefined
        ? { caption: input.caption.trim().slice(0, 400) || undefined }
        : {}),
    };
    const nextMedia = [...existing.media];
    nextMedia[idx] = updatedItem;

    const nextCover = input.set_as_cover
      ? mediaId
      : existing.cover_media_id;

    const updated: ProjectShowcaseRecord = {
      ...existing,
      media: nextMedia,
      cover_media_id: nextCover,
      updated_at: new Date().toISOString(),
    };
    await this.store.putProjectShowcase(updated);
    const hydrated = await this.hydrateOwnerProjectShowcase(updated);
    return {
      media: hydrated.media.find((m) => m.media_id === mediaId) ?? updatedItem,
      showcase: hydrated,
    };
  }

  async deleteMedia(
    tenantId: string,
    projectId: string,
    mediaId: string,
  ): Promise<ProjectShowcaseRecord> {
    const existing = await this.store.getProjectShowcase(tenantId, projectId);
    if (!existing) {
      throw new ShowcaseError('Project showcase not found', 404, 'not_found');
    }
    const nextMedia = existing.media.filter((m) => m.media_id !== mediaId);
    if (nextMedia.length === existing.media.length) {
      throw new ShowcaseError(
        `Media "${mediaId}" not found`,
        404,
        'media_not_found',
      );
    }
    const nextCover =
      existing.cover_media_id === mediaId
        ? nextMedia.find((m) => m.kind === 'image' && isPublishedItem(m))
            ?.media_id
        : existing.cover_media_id;
    const updated: ProjectShowcaseRecord = {
      ...existing,
      media: nextMedia.map((m, i) => ({ ...m, order: i })),
      cover_media_id: nextCover,
      updated_at: new Date().toISOString(),
    };
    await this.store.putProjectShowcase(updated);
    return this.hydrateOwnerProjectShowcase(updated);
  }

  async presignReleaseUpload(
    tenantId: string,
    projectId: string,
    input: PresignShowcaseReleaseInput,
    caller?: ShowcaseCallerContext,
  ): Promise<{
    release_id: string;
    s3_key: string;
    filename: string;
    content_type: string;
    upload_url: string;
    expires_in_seconds: number;
  }> {
    if (caller && caller.role !== 'owner') {
      await this.assertAgentCanStage(tenantId, projectId, caller);
    }
    const safeFilename = sanitizeStorageKeySegment(input.filename, 'filename');
    const contentType =
      input.content_type?.trim() || inferArtifactContentType(safeFilename);
    const releaseId = `rel_${crypto.randomBytes(6).toString('hex')}`;
    const s3Key = `${buildShowcaseReleasePrefix(tenantId, projectId)}${releaseId}-${safeFilename}`;
    const uploadUrl = await this.presignPut(s3Key, contentType);
    return {
      release_id: releaseId,
      s3_key: s3Key,
      filename: safeFilename,
      content_type: contentType,
      upload_url: uploadUrl,
      expires_in_seconds: PRESIGN_UPLOAD_TTL_SECONDS,
    };
  }

  async registerRelease(
    tenantId: string,
    projectId: string,
    input: RegisterShowcaseReleaseInput,
    projectDefaultName?: string,
    caller?: ShowcaseCallerContext,
  ): Promise<{ release: ShowcaseReleaseItem; showcase: ProjectShowcaseRecord }> {
    const auth = caller
      ? await this.assertAgentCanStage(tenantId, projectId, caller)
      : { mode: 'publish' as AgentPublishMode, canPublishDirectly: true, uploadedBy: undefined };

    const prefix = buildShowcaseReleasePrefix(tenantId, projectId);
    const s3Key = assertValidStorageKey(input.s3_key, prefix);
    const safeFilename = sanitizeStorageKeySegment(input.filename, 'filename');
    const version = (input.version ?? '').trim();
    if (!version || version.length > 64) {
      throw new ShowcaseError(
        'version is required (max 64 chars)',
        400,
        'invalid_input',
      );
    }
    const platform = (input.platform ?? 'other')
      .trim()
      .toLowerCase() as ShowcaseReleasePlatform;
    if (!VALID_PLATFORMS.has(platform)) {
      throw new ShowcaseError(
        `Invalid platform "${String(input.platform)}"`,
        400,
        'invalid_input',
      );
    }

    let existing = await this.store.getProjectShowcase(tenantId, projectId);
    if (!existing) {
      await this.upsertProjectShowcase(
        tenantId,
        projectId,
        {},
        projectDefaultName,
      );
      existing = (await this.store.getProjectShowcase(tenantId, projectId))!;
    }

    const releaseId =
      input.release_id?.trim() || `rel_${crypto.randomBytes(6).toString('hex')}`;
    const contentType =
      input.content_type?.trim() || inferArtifactContentType(safeFilename);
    const sizeBytes =
      typeof input.size_bytes === 'number' &&
      Number.isFinite(input.size_bytes) &&
      input.size_bytes >= 0
        ? Math.floor(input.size_bytes)
        : 0;

    const effectiveStatus: ShowcaseItemStatus = auth.canPublishDirectly
      ? input.status === 'draft'
        ? 'draft'
        : 'published'
      : 'draft';

    const item: ShowcaseReleaseItem = {
      release_id: releaseId,
      version,
      platform,
      ...(input.label?.trim() ? { label: input.label.trim().slice(0, 100) } : {}),
      filename: safeFilename,
      s3_key: s3Key,
      content_type: contentType,
      size_bytes: sizeBytes,
      ...(input.sha256?.trim() ? { sha256: input.sha256.trim().slice(0, 128) } : {}),
      ...(input.release_notes?.trim()
        ? { release_notes: input.release_notes.trim().slice(0, 4000) }
        : {}),
      download_count: 0,
      status: effectiveStatus,
      ...(auth.uploadedBy ? { uploaded_by: auth.uploadedBy } : {}),
      created_at: new Date().toISOString(),
    };

    const nextReleases = [
      item,
      ...existing.releases.filter((r) => r.release_id !== releaseId),
    ];
    const updated: ProjectShowcaseRecord = {
      ...existing,
      releases: nextReleases,
      updated_at: new Date().toISOString(),
    };
    await this.store.putProjectShowcase(updated);
    const hydrated = await this.hydrateOwnerProjectShowcase(updated);
    return { release: item, showcase: hydrated };
  }

  async updateReleaseStatus(
    tenantId: string,
    projectId: string,
    releaseId: string,
    input: UpdateShowcaseReleaseInput,
  ): Promise<{ release: ShowcaseReleaseItem; showcase: ProjectShowcaseRecord }> {
    const existing = await this.store.getProjectShowcase(tenantId, projectId);
    if (!existing) {
      throw new ShowcaseError('Project showcase not found', 404, 'not_found');
    }
    const idx = existing.releases.findIndex((r) => r.release_id === releaseId);
    if (idx < 0) {
      throw new ShowcaseError(
        `Release "${releaseId}" not found`,
        404,
        'release_not_found',
      );
    }
    const cur = existing.releases[idx];
    let nextStatus = cur.status ?? 'published';
    if (input.status !== undefined) {
      if (!VALID_ITEM_STATUSES.has(input.status)) {
        throw new ShowcaseError(
          `Invalid release status "${String(input.status)}"`,
          400,
          'invalid_input',
        );
      }
      nextStatus = input.status;
    }
    const updatedRel: ShowcaseReleaseItem = {
      ...cur,
      status: nextStatus,
      ...(input.label !== undefined
        ? { label: input.label.trim().slice(0, 100) || undefined }
        : {}),
      ...(input.release_notes !== undefined
        ? { release_notes: input.release_notes.trim().slice(0, 4000) || undefined }
        : {}),
    };
    const nextReleases = [...existing.releases];
    nextReleases[idx] = updatedRel;

    const updated: ProjectShowcaseRecord = {
      ...existing,
      releases: nextReleases,
      updated_at: new Date().toISOString(),
    };
    await this.store.putProjectShowcase(updated);
    const hydrated = await this.hydrateOwnerProjectShowcase(updated);
    return { release: updatedRel, showcase: hydrated };
  }

  async deleteRelease(
    tenantId: string,
    projectId: string,
    releaseId: string,
  ): Promise<ProjectShowcaseRecord> {
    const existing = await this.store.getProjectShowcase(tenantId, projectId);
    if (!existing) {
      throw new ShowcaseError('Project showcase not found', 404, 'not_found');
    }
    const nextReleases = existing.releases.filter(
      (r) => r.release_id !== releaseId,
    );
    if (nextReleases.length === existing.releases.length) {
      throw new ShowcaseError(
        `Release "${releaseId}" not found`,
        404,
        'release_not_found',
      );
    }
    const updated: ProjectShowcaseRecord = {
      ...existing,
      releases: nextReleases,
      updated_at: new Date().toISOString(),
    };
    await this.store.putProjectShowcase(updated);
    return this.hydrateOwnerProjectShowcase(updated);
  }

  // --- Project Devlog / Updates Posts ---

  async listPosts(
    tenantId: string,
    projectId: string,
  ): Promise<ShowcasePost[]> {
    const existing = await this.store.getProjectShowcase(tenantId, projectId);
    if (!existing) return [];
    return [...(existing.posts ?? [])].sort((a, b) =>
      (b.published_at ?? b.created_at).localeCompare(
        a.published_at ?? a.created_at,
      ),
    );
  }

  async createPost(
    tenantId: string,
    projectId: string,
    input: CreateShowcasePostInput,
    projectDefaultName?: string,
    caller?: ShowcaseCallerContext,
  ): Promise<{ post: ShowcasePost; showcase: ProjectShowcaseRecord }> {
    const auth = caller
      ? await this.assertAgentCanStage(tenantId, projectId, caller)
      : { mode: 'publish' as AgentPublishMode, canPublishDirectly: true, uploadedBy: undefined };

    const title = (input.title ?? '').trim();
    if (!title) {
      throw new ShowcaseError('title is required', 400, 'invalid_input');
    }
    const bodyMarkdown = validatePostBody(input.body_markdown);

    let existing = await this.store.getProjectShowcase(tenantId, projectId);
    if (!existing) {
      await this.upsertProjectShowcase(
        tenantId,
        projectId,
        {},
        projectDefaultName,
      );
      existing = (await this.store.getProjectShowcase(tenantId, projectId))!;
    }

    const postId = `post_${crypto.randomBytes(6).toString('hex')}`;
    const desiredSlug =
      input.slug !== undefined && input.slug.trim() !== ''
        ? validateShowcaseSlug(input.slug)
        : deriveDefaultSlug(title, postId);

    const existingPosts = existing.posts ?? [];
    if (existingPosts.some((p) => p.slug === desiredSlug)) {
      throw new ShowcaseError(
        `Post slug "${desiredSlug}" already exists in this project`,
        409,
        'post_slug_taken',
      );
    }

    let coverMediaId: string | undefined;
    if (input.cover_media_id) {
      const candidate = input.cover_media_id.trim();
      if (!existing.media.some((m) => m.media_id === candidate)) {
        throw new ShowcaseError(
          `cover_media_id "${candidate}" not found in project media`,
          404,
          'media_not_found',
        );
      }
      coverMediaId = candidate;
    }

    const effectiveStatus: ShowcaseItemStatus = auth.canPublishDirectly
      ? input.status === 'published'
        ? 'published'
        : 'draft'
      : 'draft';

    const now = new Date().toISOString();
    const post: ShowcasePost = {
      post_id: postId,
      slug: desiredSlug,
      title: title.slice(0, 160),
      body_markdown: bodyMarkdown,
      status: effectiveStatus,
      ...(coverMediaId ? { cover_media_id: coverMediaId } : {}),
      tags: normalizeTags(input.tags),
      ...(input.author_label?.trim()
        ? { author_label: input.author_label.trim().slice(0, 80) }
        : {}),
      ...(auth.uploadedBy ? { uploaded_by: auth.uploadedBy } : {}),
      ...(effectiveStatus === 'published' ? { published_at: now } : {}),
      created_at: now,
      updated_at: now,
    };

    const updated: ProjectShowcaseRecord = {
      ...existing,
      posts: [post, ...existingPosts],
      updated_at: now,
    };
    await this.store.putProjectShowcase(updated);
    const hydrated = await this.hydrateOwnerProjectShowcase(updated);
    return { post, showcase: hydrated };
  }

  async updatePost(
    tenantId: string,
    projectId: string,
    postId: string,
    input: UpdateShowcasePostInput,
  ): Promise<{ post: ShowcasePost; showcase: ProjectShowcaseRecord }> {
    const existing = await this.store.getProjectShowcase(tenantId, projectId);
    if (!existing) {
      throw new ShowcaseError('Project showcase not found', 404, 'not_found');
    }
    const posts = existing.posts ?? [];
    const idx = posts.findIndex((p) => p.post_id === postId);
    if (idx < 0) {
      throw new ShowcaseError(
        `Post "${postId}" not found`,
        404,
        'post_not_found',
      );
    }
    const cur = posts[idx];

    const nextSlug =
      input.slug !== undefined ? validateShowcaseSlug(input.slug) : cur.slug;
    if (posts.some((p) => p.post_id !== postId && p.slug === nextSlug)) {
      throw new ShowcaseError(
        `Post slug "${nextSlug}" already exists in this project`,
        409,
        'post_slug_taken',
      );
    }

    const nextTitle =
      input.title !== undefined ? input.title.trim() : cur.title;
    if (!nextTitle) {
      throw new ShowcaseError('title cannot be empty', 400, 'invalid_input');
    }

    const nextBody =
      input.body_markdown !== undefined
        ? validatePostBody(input.body_markdown)
        : cur.body_markdown;

    let nextStatus = cur.status;
    if (input.status !== undefined) {
      if (!VALID_ITEM_STATUSES.has(input.status)) {
        throw new ShowcaseError(
          `Invalid post status "${String(input.status)}"`,
          400,
          'invalid_input',
        );
      }
      nextStatus = input.status;
    }

    let nextCover = cur.cover_media_id;
    if (input.cover_media_id !== undefined) {
      if (input.cover_media_id === null || input.cover_media_id === '') {
        nextCover = undefined;
      } else {
        const candidate = input.cover_media_id.trim();
        if (!existing.media.some((m) => m.media_id === candidate)) {
          throw new ShowcaseError(
            `cover_media_id "${candidate}" not found in project media`,
            404,
            'media_not_found',
          );
        }
        nextCover = candidate;
      }
    }

    const now = new Date().toISOString();
    const updatedPost: ShowcasePost = {
      ...cur,
      slug: nextSlug,
      title: nextTitle.slice(0, 160),
      body_markdown: nextBody,
      status: nextStatus,
      cover_media_id: nextCover,
      tags: input.tags !== undefined ? normalizeTags(input.tags) : cur.tags,
      ...(input.author_label !== undefined
        ? { author_label: input.author_label.trim().slice(0, 80) || undefined }
        : {}),
      published_at:
        nextStatus === 'published' ? cur.published_at ?? now : cur.published_at,
      updated_at: now,
    };

    const nextPosts = [...posts];
    nextPosts[idx] = updatedPost;
    const updated: ProjectShowcaseRecord = {
      ...existing,
      posts: nextPosts,
      updated_at: now,
    };
    await this.store.putProjectShowcase(updated);
    const hydrated = await this.hydrateOwnerProjectShowcase(updated);
    return { post: updatedPost, showcase: hydrated };
  }

  async deletePost(
    tenantId: string,
    projectId: string,
    postId: string,
  ): Promise<ProjectShowcaseRecord> {
    const existing = await this.store.getProjectShowcase(tenantId, projectId);
    if (!existing) {
      throw new ShowcaseError('Project showcase not found', 404, 'not_found');
    }
    const posts = existing.posts ?? [];
    const nextPosts = posts.filter((p) => p.post_id !== postId);
    if (nextPosts.length === posts.length) {
      throw new ShowcaseError(
        `Post "${postId}" not found`,
        404,
        'post_not_found',
      );
    }
    const updated: ProjectShowcaseRecord = {
      ...existing,
      posts: nextPosts,
      updated_at: new Date().toISOString(),
    };
    await this.store.putProjectShowcase(updated);
    return this.hydrateOwnerProjectShowcase(updated);
  }

  private async resolveTenantProfileByHandle(
    rawHandle: string,
  ): Promise<TenantShowcaseProfile | undefined> {
    const handle = rawHandle.trim().toLowerCase();
    if (!handle || isReservedHandle(handle)) {
      return undefined;
    }

    const claimedTenantId = await this.store.getTenantIdByHandle(handle);
    if (claimedTenantId) {
      const profile = await this.store.getProfile(claimedTenantId);
      return profile?.handle === handle ? profile : undefined;
    }

    // Lazily materialize a tenant's derived default handle if they haven't opened Showcase yet
    if (this.listTenants) {
      const tenants = await this.listTenants().catch(() => []);
      for (const t of tenants) {
        const existingProfile = await this.store.getProfile(t.tenant_id);
        if (existingProfile) {
          if (existingProfile.handle === handle) return existingProfile;
          continue;
        }
        const derived = deriveDefaultHandle(t.name, t.tenant_id);
        if (derived === handle) {
          const created = await this.ensureTenantProfile(t);
          return created.handle === handle
            ? this.store.getProfile(t.tenant_id)
            : undefined;
        }
      }
    }

    return undefined;
  }

  private async toPublicProfile(
    profile: TenantShowcaseProfile,
    records: ProjectShowcaseRecord[],
  ): Promise<PublicShowcaseProfile> {
    const live = profile.design_state?.live;
    // References, not expiring URLs, live in the design. Recheck publication
    // against the tenant's records on every visitor request.
    const resolveImage = (ref?: ShowcaseImageRef) => {
      if (!ref) return;
      const project = records.find(
        (p) => p.published && p.project_id === ref.project_id,
      );
      const image = project?.media.find(
        (m) =>
          m.kind === 'image' &&
          m.media_id === ref.media_id &&
          isPublishedItem(m),
      );
      return image ? this.presignGet(image.s3_key) : undefined;
    };
    const [urls, heroImage, wallpaperImage] = await Promise.all([
      this.resolveProfileAssetUrls(profile),
      live?.backdrop === 'image' && live.sections.includes('spotlight')
        ? resolveImage(live.hero_image)
        : undefined,
      live?.wallpaper === 'image'
        ? resolveImage(live.wallpaper_image)
        : undefined,
    ]);
    return {
      ...(live ? { design: publicDesign(live) } : {}),
      ...(heroImage ? { hero_image_url: heroImage } : {}),
      ...(wallpaperImage ? { wallpaper_image_url: wallpaperImage } : {}),
      handle: profile.handle,
      display_name: profile.display_name,
      ...(profile.bio ? { bio: profile.bio } : {}),
      ...(urls.avatar_url ? { avatar_url: urls.avatar_url } : {}),
      ...(urls.banner_url ? { banner_url: urls.banner_url } : {}),
      ...(profile.website_url ? { website_url: profile.website_url } : {}),
      ...(profile.accent_color ? { accent_color: profile.accent_color } : {}),
      public_url: this.buildPublicUrl(profile.handle),
    };
  }

  async getPublicSite(rawHandle: string): Promise<PublicSiteResponse> {
    const profile = await this.resolveTenantProfileByHandle(rawHandle);
    if (!profile) {
      throw new ShowcaseError(
        `Showcase site "${rawHandle}" not found`,
        404,
        'site_not_found',
      );
    }

    const records = await this.store.listProjectShowcases(profile.tenant_id);
    const publishedRecords = records.filter((r) => r.published === true);
    const design = profile.design_state?.live;
    const order = new Map(design?.project_order?.map((id, i) => [id, i]));
    if (order.size)
      publishedRecords.sort(
        (a, b) =>
          (order.get(a.project_id) ?? Infinity) -
          (order.get(b.project_id) ?? Infinity),
      );
    const featured =
      design?.sections.includes('spotlight') && design.featured_project_id
        ? publishedRecords.find(
            (p) => p.project_id === design.featured_project_id,
          )
        : undefined;
    const updates: ShowcaseUpdate[] = [];
    const cards: PublicProjectCard[] = [];
    const artworkOrder = design?.sections.includes('artworks')
      ? (design.artwork_order ?? [])
      : [];
    const selection = new Map<number, ShowcaseArtwork>();

    for (const rec of publishedRecords) {
      const pubMedia = rec.media
        .filter(isPublishedItem)
        .sort((a, b) => a.order - b.order);
      if (design?.sections.includes('updates')) {
        for (const post of rec.posts ?? []) {
          if (post.status === 'published')
            updates.push({
              project_slug: rec.slug,
              post_slug: post.slug,
              title: post.title,
              date: post.published_at ?? post.created_at,
            });
        }
      }
      const pubReleases = rec.releases.filter(isPublishedItem);
      const coverItem =
        pubMedia.find(
          (m) => m.media_id === rec.cover_media_id && m.kind === 'image',
        ) ?? pubMedia.find((m) => m.kind === 'image');
      const coverUrl = coverItem
        ? await this.presignGet(coverItem.s3_key)
        : undefined;
      // Resolve references only from this tenant's published images. Unpublishing a
      // project or a single picture removes it from the wall without another publish.
      for (const [position, ref] of artworkOrder.entries()) {
        if (ref.project_id !== rec.project_id) continue;
        const image = pubMedia.find(
          (m) => m.media_id === ref.media_id && m.kind === 'image',
        );
        if (!image) continue;
        const url =
          image === coverItem ? coverUrl : await this.presignGet(image.s3_key);
        if (url)
          selection.set(position, {
            project_slug: rec.slug,
            url,
            title: image.title,
            caption: image.caption,
          });
      }
      const platformSet = new Set<ShowcaseReleasePlatform>();
      for (const rel of pubReleases) {
        platformSet.add(rel.platform);
      }
      cards.push({
        slug: rec.slug,
        title: rec.title,
        ...(rec.tagline ? { tagline: rec.tagline } : {}),
        tags: [...rec.tags],
        ...(coverUrl ? { cover_url: coverUrl } : {}),
        media_count: pubMedia.length,
        release_count: pubReleases.length,
        platforms: Array.from(platformSet),
        ...(pubReleases[0]?.version
          ? { latest_version: pubReleases[0].version }
          : {}),
        ...(rec.published_at ? { published_at: rec.published_at } : {}),
        updated_at: rec.updated_at,
      });
    }

    return {
      profile: await this.toPublicProfile(profile, records),
      projects: cards,
      ...(featured ? { featured_slug: featured.slug } : {}),
      ...(selection.size
        ? {
            artworks: [...selection.entries()]
              .sort(([a], [b]) => a - b)
              .map(([, item]) => item),
          }
        : {}),
      ...(updates.length
        ? {
            updates: updates
              .sort((a, b) => b.date.localeCompare(a.date))
              .slice(0, 6),
          }
        : {}),
    };
  }

  async getPublicProject(
    rawHandle: string,
    rawSlug: string,
    apiBaseOrigin?: string,
  ): Promise<PublicProjectResponse> {
    const profile = await this.resolveTenantProfileByHandle(rawHandle);
    if (!profile) {
      throw new ShowcaseError(
        `Showcase site "${rawHandle}" not found`,
        404,
        'site_not_found',
      );
    }

    const slug = rawSlug.trim().toLowerCase();
    const records = await this.store.listProjectShowcases(profile.tenant_id);
    const rec = records.find((r) => r.published === true && r.slug === slug);
    if (!rec) {
      throw new ShowcaseError(
        `Published project "${slug}" not found`,
        404,
        'project_not_found',
      );
    }

    const pubMedia = rec.media
      .filter(isPublishedItem)
      .sort((a, b) => a.order - b.order);
    const mediaOut: PublicMediaItem[] = [];
    const mediaUrlById = new Map<string, string>();
    for (const m of pubMedia) {
      const url = await this.presignGet(m.s3_key);
      mediaUrlById.set(m.media_id, url);
      mediaOut.push({
        media_id: m.media_id,
        kind: m.kind,
        ...(m.title ? { title: m.title } : {}),
        ...(m.caption ? { caption: m.caption } : {}),
        url,
        content_type: m.content_type,
        size_bytes: m.size_bytes,
        order: m.order,
        created_at: m.created_at,
      });
    }

    const coverOut =
      mediaOut.find((m) => m.media_id === rec.cover_media_id) ??
      mediaOut.find((m) => m.kind === 'image');

    const base = (apiBaseOrigin || this.publicApiBaseUrl).replace(/\/+$/, '');
    const pubReleases = rec.releases.filter(isPublishedItem);
    const releasesOut: PublicReleaseItem[] = pubReleases.map((r) => ({
      release_id: r.release_id,
      version: r.version,
      platform: r.platform,
      ...(r.label ? { label: r.label } : {}),
      filename: r.filename,
      content_type: r.content_type,
      size_bytes: r.size_bytes,
      ...(r.sha256 ? { sha256: r.sha256 } : {}),
      ...(r.release_notes ? { release_notes: r.release_notes } : {}),
      download_count: r.download_count ?? 0,
      download_url: `${base}/api/v1/public/sites/${encodeURIComponent(profile.handle)}/projects/${encodeURIComponent(rec.slug)}/downloads/${encodeURIComponent(r.release_id)}`,
      created_at: r.created_at,
    }));

    const pubPosts = (rec.posts ?? [])
      .filter((p) => p.status === 'published')
      .sort((a, b) =>
        (b.published_at ?? b.created_at).localeCompare(
          a.published_at ?? a.created_at,
        ),
      );
    const postsOut: PublicPostItem[] = pubPosts.map((p) => {
      const coverUrl = p.cover_media_id
        ? mediaUrlById.get(p.cover_media_id)
        : undefined;
      return {
        post_id: p.post_id,
        slug: p.slug,
        title: p.title,
        body_markdown: p.body_markdown,
        ...(p.cover_media_id ? { cover_media_id: p.cover_media_id } : {}),
        ...(coverUrl ? { cover_url: coverUrl } : {}),
        tags: [...p.tags],
        ...(p.author_label ? { author_label: p.author_label } : {}),
        ...(p.published_at ? { published_at: p.published_at } : {}),
        created_at: p.created_at,
        updated_at: p.updated_at,
      };
    });

    const detail: PublicProjectDetail = {
      slug: rec.slug,
      title: rec.title,
      ...(rec.tagline ? { tagline: rec.tagline } : {}),
      ...(rec.description_markdown
        ? { description_markdown: rec.description_markdown }
        : {}),
      tags: [...rec.tags],
      ...(rec.cover_media_id ? { cover_media_id: rec.cover_media_id } : {}),
      ...(coverOut?.url ? { cover_url: coverOut.url } : {}),
      media: mediaOut,
      releases: releasesOut,
      posts: postsOut,
      ...(rec.published_at ? { published_at: rec.published_at } : {}),
      updated_at: rec.updated_at,
    };

    return {
      profile: await this.toPublicProfile(profile, records),
      project: detail,
    };
  }

  async getPublicPost(
    rawHandle: string,
    rawSlug: string,
    rawPostSlug: string,
  ): Promise<PublicPostResponse> {
    const profile = await this.resolveTenantProfileByHandle(rawHandle);
    if (!profile) {
      throw new ShowcaseError(
        `Showcase site "${rawHandle}" not found`,
        404,
        'site_not_found',
      );
    }
    const slug = rawSlug.trim().toLowerCase();
    const postSlug = rawPostSlug.trim().toLowerCase();
    const records = await this.store.listProjectShowcases(profile.tenant_id);
    const rec = records.find((r) => r.published === true && r.slug === slug);
    if (!rec) {
      throw new ShowcaseError(
        `Published project "${slug}" not found`,
        404,
        'project_not_found',
      );
    }
    const post = (rec.posts ?? []).find(
      (p) => p.status === 'published' && p.slug === postSlug,
    );
    if (!post) {
      throw new ShowcaseError(
        `Published post "${postSlug}" not found`,
        404,
        'post_not_found',
      );
    }
    let coverUrl: string | undefined;
    if (post.cover_media_id) {
      const m = rec.media.find(
        (item) => item.media_id === post.cover_media_id && isPublishedItem(item),
      );
      if (m) {
        coverUrl = await this.presignGet(m.s3_key);
      }
    }
    return {
      profile: await this.toPublicProfile(profile, records),
      project_slug: rec.slug,
      project_title: rec.title,
      post: {
        post_id: post.post_id,
        slug: post.slug,
        title: post.title,
        body_markdown: post.body_markdown,
        ...(post.cover_media_id ? { cover_media_id: post.cover_media_id } : {}),
        ...(coverUrl ? { cover_url: coverUrl } : {}),
        tags: [...post.tags],
        ...(post.author_label ? { author_label: post.author_label } : {}),
        ...(post.published_at ? { published_at: post.published_at } : {}),
        created_at: post.created_at,
        updated_at: post.updated_at,
      },
    };
  }

  async resolvePublicReleaseDownload(
    rawHandle: string,
    rawSlug: string,
    releaseId: string,
  ): Promise<{
    download_url: string;
    filename: string;
    content_type: string;
    download_count: number;
  }> {
    const profile = await this.resolveTenantProfileByHandle(rawHandle);
    if (!profile) {
      throw new ShowcaseError(
        `Showcase site "${rawHandle}" not found`,
        404,
        'site_not_found',
      );
    }

    const slug = rawSlug.trim().toLowerCase();
    const records = await this.store.listProjectShowcases(profile.tenant_id);
    const rec = records.find((r) => r.published === true && r.slug === slug);
    if (!rec) {
      throw new ShowcaseError(
        `Published project "${slug}" not found`,
        404,
        'project_not_found',
      );
    }

    const release = rec.releases.find(
      (r) => r.release_id === releaseId && isPublishedItem(r),
    );
    if (!release) {
      throw new ShowcaseError(
        `Release "${releaseId}" not found`,
        404,
        'release_not_found',
      );
    }

    const safeName = sanitizeStorageKeySegment(release.filename, 'filename');
    const nextCount = await this.store.incrementReleaseDownloadCount(
      profile.tenant_id,
      rec.project_id,
      release.release_id,
    );
    const downloadUrl = await this.presignGet(release.s3_key, {
      expiresIn: PRESIGN_DOWNLOAD_TTL_SECONDS,
      contentDisposition: `attachment; filename="${safeName}"`,
    });
    return {
      download_url: downloadUrl,
      filename: safeName,
      content_type: release.content_type,
      download_count: nextCount,
    };
  }
}
