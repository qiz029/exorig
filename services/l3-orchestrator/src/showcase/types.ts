import crypto from 'node:crypto';

export type ShowcaseMediaKind = 'image' | 'video' | 'model';

export type ShowcaseItemStatus = 'draft' | 'published';

export type ShowcaseProfileAssetSlot = 'avatar' | 'banner';

export type AgentPublishMode = 'disabled' | 'draft_only' | 'publish';

export type ShowcaseReleasePlatform =
  | 'macos'
  | 'windows'
  | 'linux'
  | 'web'
  | 'other';

export type ShowcaseSection =
  | 'spotlight'
  | 'projects'
  | 'artworks'
  | 'updates'
  | 'about'
  | 'links';

export interface PublicDesign {
  version: 1;
  palette: 'midnight' | 'paper' | 'plum' | 'forest' | 'ember' | 'ocean';
  accent: string;
  background_color?: string;
  font: 'sans' | 'serif' | 'mono';
  texture: 'aurora' | 'grid' | 'stars' | 'plain';
  wallpaper?: 'off' | 'banner' | 'project' | 'image';
  corners: 'sharp' | 'soft' | 'round';
  motion: 'smooth' | 'quiet';
  hero: 'wide' | 'split' | 'center';
  backdrop: 'project' | 'banner' | 'art' | 'image';
  focal_x?: number;
  focal_y: number;
  gallery: 'grid' | 'mosaic' | 'list';
  sections: ShowcaseSection[];
  titles?: Partial<Record<ShowcaseSection, string>>;
  headline?: string;
  intro?: string;
  action_label?: string;
  about?: string;
  links?: { label: string; url: string }[];
}

export interface ShowcaseImageRef {
  project_id: string;
  media_id: string;
}

export interface ShowcaseDesign extends PublicDesign {
  hero_image?: ShowcaseImageRef;
  wallpaper_image?: ShowcaseImageRef;
  featured_project_id?: string;
  project_order?: string[];
  artwork_order?: ShowcaseImageRef[];
}

export interface ShowcaseDesignState {
  revision: number;
  live?: ShowcaseDesign;
  draft?: ShowcaseDesign;
}

export type ShowcaseDesignChange =
  | { action: 'draft' | 'publish'; revision: number; design: ShowcaseDesign }
  | { action: 'discard' | 'classic'; revision: number };

export interface ShowcaseArtwork {
  project_slug: string;
  url: string;
  title?: string;
  caption?: string;
}

export interface ShowcaseUpdate {
  project_slug: string;
  post_slug: string;
  title: string;
  date: string;
}

export interface TenantShowcaseProfile {
  design_state?: ShowcaseDesignState;
  tenant_id: string;
  handle: string;
  display_name: string;
  bio?: string;
  avatar_url?: string;
  avatar_s3_key?: string;
  banner_url?: string;
  banner_s3_key?: string;
  website_url?: string;
  accent_color?: string;
  created_at: string;
  updated_at: string;
}

export interface ShowcaseMediaItem {
  media_id: string;
  kind: ShowcaseMediaKind;
  title?: string;
  caption?: string;
  s3_key: string;
  /** Short-lived presigned GET preview URL attached dynamically on owner CMS reads (never persisted). */
  url?: string;
  content_type: string;
  size_bytes: number;
  order: number;
  status?: ShowcaseItemStatus;
  uploaded_by?: string;
  created_at: string;
}

export interface ShowcaseReleaseItem {
  release_id: string;
  version: string;
  platform: ShowcaseReleasePlatform;
  label?: string;
  filename: string;
  s3_key: string;
  content_type: string;
  size_bytes: number;
  sha256?: string;
  release_notes?: string;
  download_count: number;
  status?: ShowcaseItemStatus;
  uploaded_by?: string;
  created_at: string;
}

export interface ShowcasePost {
  post_id: string;
  slug: string;
  title: string;
  body_markdown: string;
  status: ShowcaseItemStatus;
  cover_media_id?: string;
  tags: string[];
  author_label?: string;
  uploaded_by?: string;
  published_at?: string;
  created_at: string;
  updated_at: string;
}

export interface ProjectShowcaseRecord {
  tenant_id: string;
  project_id: string;
  slug: string;
  published: boolean;
  agent_publish_mode?: AgentPublishMode;
  title: string;
  tagline?: string;
  description_markdown?: string;
  tags: string[];
  cover_media_id?: string;
  media: ShowcaseMediaItem[];
  releases: ShowcaseReleaseItem[];
  posts?: ShowcasePost[];
  published_at?: string;
  created_at: string;
  updated_at: string;
}

export interface PublicShowcaseProfile {
  design?: PublicDesign;
  hero_image_url?: string;
  wallpaper_image_url?: string;
  handle: string;
  display_name: string;
  bio?: string;
  avatar_url?: string;
  banner_url?: string;
  website_url?: string;
  accent_color?: string;
  public_url: string;
}

export interface PublicProjectCard {
  slug: string;
  title: string;
  tagline?: string;
  tags: string[];
  cover_url?: string;
  media_count: number;
  release_count: number;
  platforms: ShowcaseReleasePlatform[];
  latest_version?: string;
  published_at?: string;
  updated_at: string;
}

export interface PublicMediaItem {
  media_id: string;
  kind: ShowcaseMediaKind;
  title?: string;
  caption?: string;
  url: string;
  content_type: string;
  size_bytes: number;
  order: number;
  created_at: string;
}

export interface PublicReleaseItem {
  release_id: string;
  version: string;
  platform: ShowcaseReleasePlatform;
  label?: string;
  filename: string;
  content_type: string;
  size_bytes: number;
  sha256?: string;
  release_notes?: string;
  download_count: number;
  download_url: string;
  created_at: string;
}

export interface PublicPostItem {
  post_id: string;
  slug: string;
  title: string;
  body_markdown: string;
  cover_media_id?: string;
  cover_url?: string;
  tags: string[];
  author_label?: string;
  published_at?: string;
  created_at: string;
  updated_at: string;
}

export interface PublicProjectDetail {
  slug: string;
  title: string;
  tagline?: string;
  description_markdown?: string;
  tags: string[];
  cover_media_id?: string;
  cover_url?: string;
  media: PublicMediaItem[];
  releases: PublicReleaseItem[];
  posts: PublicPostItem[];
  published_at?: string;
  updated_at: string;
}

export interface PublicSiteResponse {
  featured_slug?: string;
  updates?: ShowcaseUpdate[];
  artworks?: ShowcaseArtwork[];
  profile: PublicShowcaseProfile;
  projects: PublicProjectCard[];
}

export interface PublicProjectResponse {
  profile: PublicShowcaseProfile;
  project: PublicProjectDetail;
}

export interface PublicPostResponse {
  profile: PublicShowcaseProfile;
  project_slug: string;
  project_title: string;
  post: PublicPostItem;
}

export interface UpdateShowcaseProfileInput {
  handle?: string;
  display_name?: string;
  bio?: string;
  avatar_url?: string;
  banner_url?: string;
  website_url?: string;
  accent_color?: string;
}

export interface PresignProfileAssetInput {
  slot: ShowcaseProfileAssetSlot;
  filename: string;
  content_type?: string;
  size_bytes?: number;
}

export interface RegisterProfileAssetInput {
  slot: ShowcaseProfileAssetSlot;
  s3_key: string;
  content_type?: string;
  size_bytes?: number;
}

export interface UpsertProjectShowcaseInput {
  slug?: string;
  published?: boolean;
  agent_publish_mode?: AgentPublishMode;
  title?: string;
  tagline?: string;
  description_markdown?: string;
  tags?: string[];
  cover_media_id?: string | null;
}

export interface PresignShowcaseMediaInput {
  filename: string;
  content_type?: string;
  kind?: ShowcaseMediaKind;
}

export interface RegisterShowcaseMediaInput {
  media_id?: string;
  kind?: ShowcaseMediaKind;
  title?: string;
  caption?: string;
  s3_key: string;
  content_type?: string;
  size_bytes?: number;
  order?: number;
  status?: ShowcaseItemStatus;
  set_as_cover?: boolean;
}

export interface ReorderShowcaseMediaInput {
  media_ids: string[];
}

export interface UpdateShowcaseMediaInput {
  status?: ShowcaseItemStatus;
  title?: string;
  caption?: string;
  set_as_cover?: boolean;
}

export interface PresignShowcaseReleaseInput {
  filename: string;
  content_type?: string;
}

export interface RegisterShowcaseReleaseInput {
  release_id?: string;
  version: string;
  platform: ShowcaseReleasePlatform;
  label?: string;
  filename: string;
  s3_key: string;
  content_type?: string;
  size_bytes?: number;
  sha256?: string;
  release_notes?: string;
  status?: ShowcaseItemStatus;
}

export interface UpdateShowcaseReleaseInput {
  status?: ShowcaseItemStatus;
  label?: string;
  release_notes?: string;
}

export interface CreateShowcasePostInput {
  slug?: string;
  title: string;
  body_markdown: string;
  status?: ShowcaseItemStatus;
  cover_media_id?: string | null;
  tags?: string[];
  author_label?: string;
}

export interface UpdateShowcasePostInput {
  slug?: string;
  title?: string;
  body_markdown?: string;
  status?: ShowcaseItemStatus;
  cover_media_id?: string | null;
  tags?: string[];
  author_label?: string;
}

export interface ShowcaseCallerContext {
  role: 'owner' | 'foreman' | 'worker';
  actorId: string;
  workerId?: string;
  projectId?: string;
}

export class ShowcaseError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(
    message: string,
    statusCode = 400,
    code = 'showcase_error',
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ShowcaseError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export const RESERVED_SHOWCASE_HANDLES: ReadonlySet<string> = new Set([
  'app',
  'api',
  'auth',
  'dcv',
  'www',
  'admin',
  'status',
  'docs',
  'cdn',
  'static',
  'mail',
  'blog',
  'support',
  'help',
  'billing',
  'staging',
  'dev',
  'test',
  'root',
  'exorig',
  'showcase',
  'public',
  'assets',
  'releases',
]);

export const SHOWCASE_HANDLE_REGEX = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;
export const SHOWCASE_SLUG_REGEX = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/;

export function isReservedHandle(handle: string): boolean {
  return RESERVED_SHOWCASE_HANDLES.has(handle.trim().toLowerCase());
}

export function validateShowcaseHandle(raw: string): string {
  if (typeof raw !== 'string') {
    throw new ShowcaseError('handle is required', 400, 'invalid_handle');
  }
  const normalized = raw.trim().toLowerCase();
  if (isReservedHandle(normalized)) {
    throw new ShowcaseError(
      `Handle "${normalized}" is reserved`,
      400,
      'reserved_handle',
    );
  }
  if (!SHOWCASE_HANDLE_REGEX.test(normalized)) {
    throw new ShowcaseError(
      'Handle must be 3-32 lowercase letters, digits, or hyphens, starting and ending with a letter or digit',
      400,
      'invalid_handle',
    );
  }
  return normalized;
}

export function validateShowcaseSlug(raw: string): string {
  if (typeof raw !== 'string') {
    throw new ShowcaseError('slug is required', 400, 'invalid_slug');
  }
  const normalized = raw.trim().toLowerCase();
  if (!SHOWCASE_SLUG_REGEX.test(normalized)) {
    throw new ShowcaseError(
      'Project slug must be 1-48 lowercase letters, digits, or hyphens, starting and ending with a letter or digit',
      400,
      'invalid_slug',
    );
  }
  return normalized;
}

export function deriveDefaultSlug(name: string, projectId: string): string {
  const cleaned = (name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '');
  if (cleaned.length >= 1 && SHOWCASE_SLUG_REGEX.test(cleaned)) {
    return cleaned;
  }
  const fallback = (projectId || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '');
  return fallback.length >= 1 ? fallback : 'project';
}

/**
 * Dynamically derives a clean, DNS-safe default handle from a tenant's email or display name.
 * ZERO hardcoded handles or usernames!
 */
export function deriveDefaultHandle(
  emailOrName: string | undefined,
  tenantId: string,
): string {
  const source = (emailOrName ?? '').trim();
  const localPart = source.includes('@') ? source.split('@')[0] : source;
  const candidate = localPart
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/g, '');

  if (
    candidate.length >= 3 &&
    SHOWCASE_HANDLE_REGEX.test(candidate) &&
    !isReservedHandle(candidate)
  ) {
    return candidate;
  }

  const cleanTenantAlnum = (tenantId || '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
  const suffix =
    cleanTenantAlnum.length >= 4
      ? cleanTenantAlnum.slice(-8)
      : crypto
          .createHash('sha256')
          .update(tenantId || 'tenant')
          .digest('hex')
          .slice(0, 8);
  return `u-${suffix}`;
}
