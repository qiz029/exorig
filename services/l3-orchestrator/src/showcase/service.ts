import crypto from 'node:crypto';
import path from 'node:path';
import {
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
  type PresignShowcaseMediaInput,
  type PresignShowcaseReleaseInput,
  type ProjectShowcaseRecord,
  type PublicMediaItem,
  type PublicProjectCard,
  type PublicProjectDetail,
  type PublicProjectResponse,
  type PublicReleaseItem,
  type PublicShowcaseProfile,
  type PublicSiteResponse,
  type RegisterShowcaseMediaInput,
  type RegisterShowcaseReleaseInput,
  type ShowcaseMediaItem,
  type ShowcaseMediaKind,
  type ShowcaseReleaseItem,
  type ShowcaseReleasePlatform,
  type TenantShowcaseProfile,
  type UpdateShowcaseProfileInput,
  type UpsertProjectShowcaseInput,
} from './types.js';

const PRESIGN_UPLOAD_TTL_SECONDS = 900; // 15m
const PRESIGN_GET_TTL_SECONDS = 3600; // 1h
const PRESIGN_DOWNLOAD_TTL_SECONDS = 600; // 10m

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

function inferMediaKind(filename: string, contentType?: string): ShowcaseMediaKind {
  const ct = (contentType ?? '').toLowerCase();
  const ext = path.posix.extname(filename).toLowerCase();
  if (ct.startsWith('video/') || ['.mp4', '.webm', '.mov'].includes(ext)) {
    return 'video';
  }
  if (
    ct.startsWith('model/') ||
    ['.glb', '.gltf'].includes(ext)
  ) {
    return 'model';
  }
  return 'image';
}

function normalizeOptionalUrl(raw: string | undefined, field: string): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ShowcaseError(`${field} must be a valid http(s) URL`, 400, 'invalid_url');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new ShowcaseError(`${field} must use http or https`, 400, 'invalid_url');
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

function assertValidStorageKey(
  s3Key: string,
  expectedPrefix: string,
): string {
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
  private readonly getTenant?: (tenantId: string) => Promise<TenantRecord | undefined>;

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

  private async presignPut(
    key: string,
    contentType: string,
  ): Promise<string> {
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

  async ensureTenantProfile(
    tenant: Pick<TenantRecord, 'tenant_id' | 'name'> & { owner_email?: string },
  ): Promise<TenantShowcaseProfile> {
    const existing = await this.store.getProfile(tenant.tenant_id);
    if (existing) {
      return existing;
    }

    const baseHandle = deriveDefaultHandle(
      tenant.owner_email || tenant.name,
      tenant.tenant_id,
    );
    let claimedHandle = baseHandle;
    for (let attempt = 0; attempt < 8; attempt++) {
      const candidate =
        attempt === 0
          ? baseHandle
          : `${baseHandle.slice(0, 27)}-${crypto.randomBytes(2).toString('hex')}`;
      try {
        await this.store.claimHandle(candidate, tenant.tenant_id);
        claimedHandle = candidate;
        break;
      } catch (err) {
        if (err instanceof ShowcaseError && err.code === 'handle_taken') {
          if (attempt === 7) throw err;
          continue;
        }
        throw err;
      }
    }

    const now = new Date().toISOString();
    const profile: TenantShowcaseProfile = {
      tenant_id: tenant.tenant_id,
      handle: claimedHandle,
      display_name: (tenant.name || claimedHandle).trim(),
      created_at: now,
      updated_at: now,
    };
    await this.store.putProfile(profile);
    return profile;
  }

  async getOrCreateProfileForTenant(
    tenantId: string,
    fallbackNameOrEmail?: string,
  ): Promise<TenantShowcaseProfile> {
    const existing = await this.store.getProfile(tenantId);
    if (existing) return existing;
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

  async updateProfile(
    tenantId: string,
    patch: UpdateShowcaseProfileInput,
    fallbackNameOrEmail?: string,
  ): Promise<TenantShowcaseProfile> {
    const current = await this.getOrCreateProfileForTenant(
      tenantId,
      fallbackNameOrEmail,
    );
    let nextHandle = current.handle;
    if (patch.handle !== undefined) {
      const validated = validateShowcaseHandle(patch.handle);
      if (validated !== current.handle) {
        await this.store.claimHandle(validated, tenantId);
        nextHandle = validated;
      }
    }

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
      website_url: nextWebsiteUrl,
      accent_color: nextAccentColor ? nextAccentColor.slice(0, 32) : undefined,
      updated_at: new Date().toISOString(),
    };
    await this.store.putProfile(updated);

    if (nextHandle !== current.handle) {
      await this.store.releaseHandle(current.handle, tenantId).catch(() => undefined);
    }

    return updated;
  }

  async getProjectShowcase(
    tenantId: string,
    projectId: string,
  ): Promise<ProjectShowcaseRecord | undefined> {
    return this.store.getProjectShowcase(tenantId, projectId);
  }

  async listProjectShowcases(
    tenantId: string,
  ): Promise<ProjectShowcaseRecord[]> {
    return this.store.listProjectShowcases(tenantId);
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
        patch.tags !== undefined ? normalizeTags(patch.tags) : existing?.tags ?? [],
      cover_media_id: nextCoverMediaId,
      media: existing?.media ?? [],
      releases: existing?.releases ?? [],
      published_at: nextPublished
        ? existing?.published_at ?? now
        : existing?.published_at,
      created_at: existing?.created_at ?? now,
      updated_at: now,
    };

    await this.store.putProjectShowcase(nextRecord);
    return nextRecord;
  }

  async presignMediaUpload(
    tenantId: string,
    projectId: string,
    input: PresignShowcaseMediaInput,
  ): Promise<{
    media_id: string;
    kind: ShowcaseMediaKind;
    s3_key: string;
    filename: string;
    content_type: string;
    upload_url: string;
    expires_in_seconds: number;
  }> {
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

  async registerMedia(
    tenantId: string,
    projectId: string,
    input: RegisterShowcaseMediaInput,
    projectDefaultName?: string,
  ): Promise<{ media: ShowcaseMediaItem; showcase: ProjectShowcaseRecord }> {
    const prefix = buildShowcaseMediaPrefix(tenantId, projectId);
    const s3Key = assertValidStorageKey(input.s3_key, prefix);
    const filename = path.posix.basename(s3Key);
    const contentType =
      input.content_type?.trim() || inferArtifactContentType(filename);
    const kind =
      input.kind && VALID_MEDIA_KINDS.has(input.kind)
        ? input.kind
        : inferMediaKind(filename, contentType);

    const existing =
      (await this.store.getProjectShowcase(tenantId, projectId)) ??
      (await this.upsertProjectShowcase(
        tenantId,
        projectId,
        {},
        projectDefaultName,
      ));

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
      created_at: new Date().toISOString(),
    };

    const nextMedia = [
      ...existing.media.filter((m) => m.media_id !== mediaId),
      item,
    ].sort((a, b) => a.order - b.order);

    const nextCover =
      input.set_as_cover || (!existing.cover_media_id && kind === 'image')
        ? mediaId
        : existing.cover_media_id;

    const updated: ProjectShowcaseRecord = {
      ...existing,
      media: nextMedia,
      cover_media_id: nextCover,
      updated_at: new Date().toISOString(),
    };
    await this.store.putProjectShowcase(updated);
    return { media: item, showcase: updated };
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
        ? nextMedia.find((m) => m.kind === 'image')?.media_id
        : existing.cover_media_id;
    const updated: ProjectShowcaseRecord = {
      ...existing,
      media: nextMedia,
      cover_media_id: nextCover,
      updated_at: new Date().toISOString(),
    };
    await this.store.putProjectShowcase(updated);
    return updated;
  }

  async presignReleaseUpload(
    tenantId: string,
    projectId: string,
    input: PresignShowcaseReleaseInput,
  ): Promise<{
    release_id: string;
    s3_key: string;
    filename: string;
    content_type: string;
    upload_url: string;
    expires_in_seconds: number;
  }> {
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
  ): Promise<{ release: ShowcaseReleaseItem; showcase: ProjectShowcaseRecord }> {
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

    const existing =
      (await this.store.getProjectShowcase(tenantId, projectId)) ??
      (await this.upsertProjectShowcase(
        tenantId,
        projectId,
        {},
        projectDefaultName,
      ));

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
    return { release: item, showcase: updated };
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
    return updated;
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
      return this.store.getProfile(claimedTenantId);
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
          return this.ensureTenantProfile(t);
        }
      }
    }

    return undefined;
  }

  private toPublicProfile(
    profile: TenantShowcaseProfile,
  ): PublicShowcaseProfile {
    return {
      handle: profile.handle,
      display_name: profile.display_name,
      ...(profile.bio ? { bio: profile.bio } : {}),
      ...(profile.avatar_url ? { avatar_url: profile.avatar_url } : {}),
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
    const cards: PublicProjectCard[] = [];

    for (const rec of publishedRecords) {
      const coverItem =
        rec.media.find((m) => m.media_id === rec.cover_media_id) ??
        rec.media.find((m) => m.kind === 'image');
      const coverUrl = coverItem
        ? await this.presignGet(coverItem.s3_key)
        : undefined;
      const platformSet = new Set<ShowcaseReleasePlatform>();
      for (const rel of rec.releases) {
        platformSet.add(rel.platform);
      }
      cards.push({
        slug: rec.slug,
        title: rec.title,
        ...(rec.tagline ? { tagline: rec.tagline } : {}),
        tags: [...rec.tags],
        ...(coverUrl ? { cover_url: coverUrl } : {}),
        media_count: rec.media.length,
        release_count: rec.releases.length,
        platforms: Array.from(platformSet),
        ...(rec.releases[0]?.version
          ? { latest_version: rec.releases[0].version }
          : {}),
        ...(rec.published_at ? { published_at: rec.published_at } : {}),
        updated_at: rec.updated_at,
      });
    }

    return {
      profile: this.toPublicProfile(profile),
      projects: cards,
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

    const mediaOut: PublicMediaItem[] = [];
    for (const m of rec.media) {
      const url = await this.presignGet(m.s3_key);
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
    const releasesOut: PublicReleaseItem[] = rec.releases.map((r) => ({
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
      ...(rec.published_at ? { published_at: rec.published_at } : {}),
      updated_at: rec.updated_at,
    };

    return {
      profile: this.toPublicProfile(profile),
      project: detail,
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

    const release = rec.releases.find((r) => r.release_id === releaseId);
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
