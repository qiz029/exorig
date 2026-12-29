import path from 'node:path';
import {
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

export class ArtifactError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'ArtifactError';
    this.statusCode = statusCode;
  }
}

export interface ArtifactPresignResult {
  worker_id: string;
  key: string;
  filename: string;
  content_type: string;
  upload_url: string;
  expires_in_seconds: number;
}

export interface ArtifactItem {
  key: string;
  filename: string;
  content_type: string;
  size_bytes: number;
  last_modified: string;
  preview_url: string;
}

export interface ArtifactListResult {
  worker_id: string;
  artifacts: ArtifactItem[];
}

export interface ArtifactServiceConfig {
  /** S3 bucket for tenant-scoped worker artifacts (EXORIG_ARTIFACTS_BUCKET). Omit for in-memory mode. */
  bucket?: string;
  region?: string;
  s3Client?: S3Client;
  presignUrlFn?: (
    client: S3Client,
    command: PutObjectCommand | GetObjectCommand,
    options: { expiresIn: number },
  ) => Promise<string>;
}

const EXTENSION_CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.json': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.pdf': 'application/pdf',
};

const VALID_FILENAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,199}$/;

export function inferArtifactContentType(filename: string): string {
  const ext = path.posix.extname(filename).toLowerCase();
  return EXTENSION_CONTENT_TYPES[ext] ?? 'application/octet-stream';
}

export const inferContentType = inferArtifactContentType;

/**
 * Validates and sanitizes an artifact filename strictly to prevent path
 * traversal (`..`), leading slashes, directory separators, null bytes, or
 * unsupported characters.
 */
export function sanitizeArtifactFilename(raw: string): string {
  if (typeof raw !== 'string') {
    throw new ArtifactError('filename is required', 400);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new ArtifactError('filename must not be empty', 400);
  }
  if (
    trimmed.includes('\0') ||
    trimmed.includes('..') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.startsWith('.')
  ) {
    throw new ArtifactError(
      `Invalid artifact filename "${raw}": path traversal, slashes, and hidden/null names are forbidden`,
      400,
    );
  }
  if (!VALID_FILENAME_PATTERN.test(trimmed)) {
    throw new ArtifactError(
      `Invalid artifact filename "${raw}": only [a-zA-Z0-9._-] up to 200 characters are allowed`,
      400,
    );
  }
  return trimmed;
}

export function buildArtifactPrefix(
  tenantId: string,
  workerId: string,
): string {
  return `${tenantId}/workers/${workerId}/artifacts/`;
}

export function buildArtifactKey(
  tenantId: string,
  workerId: string,
  rawFilename: string,
): { key: string; filename: string } {
  const filename = sanitizeArtifactFilename(rawFilename);
  return {
    key: `${buildArtifactPrefix(tenantId, workerId)}${filename}`,
    filename,
  };
}

/**
 * Strictly validates that an S3 storage key is scoped inside `tenants/${tenantId}/`
 * with no path traversal, backslashes, or null bytes.
 */
export function assertTenantScopedKey(tenantId: string, rawKey: string): string {
  const cleanTenant = typeof tenantId === 'string' ? tenantId.trim() : '';
  if (!cleanTenant) {
    throw new ArtifactError('tenantId is required', 400);
  }
  if (typeof rawKey !== 'string') {
    throw new ArtifactError('key is required', 403);
  }
  const key = rawKey.trim();
  const requiredPrefix = `tenants/${cleanTenant}/`;
  if (
    !key ||
    key.includes('\0') ||
    key.includes('..') ||
    key.includes('\\') ||
    !key.startsWith(requiredPrefix) ||
    key.length <= requiredPrefix.length
  ) {
    throw new ArtifactError(
      `Artifact key must strictly start with "${requiredPrefix}"`,
      403,
    );
  }
  return key;
}

interface InMemoryArtifactMeta {
  key: string;
  filename: string;
  content_type: string;
  size_bytes: number;
  last_modified: string;
}

export class ArtifactService {
  private readonly bucket?: string;
  private readonly s3?: S3Client;
  private readonly presignUrlFn: (
    client: S3Client,
    command: PutObjectCommand | GetObjectCommand,
    options: { expiresIn: number },
  ) => Promise<string>;
  private readonly inMemoryItems = new Map<string, InMemoryArtifactMeta>();

  constructor(config: ArtifactServiceConfig = {}) {
    this.bucket = config.bucket?.trim() || undefined;
    if (this.bucket) {
      this.s3 =
        config.s3Client ??
        new S3Client({ region: config.region ?? 'us-east-2' });
    }
    this.presignUrlFn =
      config.presignUrlFn ??
      ((client, cmd, options) => getSignedUrl(client, cmd, options));
  }

  async presignUpload(
    tenantId: string,
    workerId: string,
    rawFilename: string,
    explicitContentType?: string,
  ): Promise<ArtifactPresignResult> {
    const { key, filename } = buildArtifactKey(tenantId, workerId, rawFilename);
    const contentType =
      explicitContentType?.trim() || inferArtifactContentType(filename);
    const expiresInSeconds = 600; // 10 minutes

    let uploadUrl: string;
    if (this.bucket && this.s3) {
      uploadUrl = await this.presignUrlFn(
        this.s3,
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          ContentType: contentType,
        }),
        { expiresIn: expiresInSeconds },
      );
    } else {
      uploadUrl = `https://artifacts.local.invalid/${encodeURI(key)}?X-Mock-Expires=${expiresInSeconds}&op=put`;
      // Record placeholder metadata in memory mode if not already recorded
      if (!this.inMemoryItems.has(key)) {
        this.inMemoryItems.set(key, {
          key,
          filename,
          content_type: contentType,
          size_bytes: 0,
          last_modified: new Date().toISOString(),
        });
      }
    }

    return {
      worker_id: workerId,
      key,
      filename,
      content_type: contentType,
      upload_url: uploadUrl,
      expires_in_seconds: expiresInSeconds,
    };
  }

  recordUploadedArtifact(meta: {
    key: string;
    filename: string;
    content_type: string;
    size_bytes: number;
    last_modified?: string;
  }): void {
    if (this.bucket) return;
    this.inMemoryItems.set(meta.key, {
      key: meta.key,
      filename: meta.filename,
      content_type: meta.content_type,
      size_bytes: meta.size_bytes,
      last_modified: meta.last_modified ?? new Date().toISOString(),
    });
  }

  async presignPreview(key: string): Promise<string> {
    const expiresInSeconds = 900; // 15 minutes
    if (this.bucket && this.s3) {
      return this.presignUrlFn(
        this.s3,
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: key,
        }),
        { expiresIn: expiresInSeconds },
      );
    }
    return `https://artifacts.local.invalid/${encodeURI(key)}?X-Mock-Expires=${expiresInSeconds}&op=get`;
  }

  /**
   * Generates a short-lived presigned GET URL for a tenant-scoped object key,
   * strictly enforcing `key.startsWith('tenants/' + tenantId + '/')`.
   */
  async presignGetKey(
    tenantId: string,
    rawKey: string,
    expiresInSeconds = 900,
  ): Promise<string> {
    const key = assertTenantScopedKey(tenantId, rawKey);
    if (this.bucket && this.s3) {
      return this.presignUrlFn(
        this.s3,
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: key,
        }),
        { expiresIn: expiresInSeconds },
      );
    }
    return `https://artifacts.local.invalid/${encodeURI(key)}?X-Mock-Expires=${expiresInSeconds}&op=get`;
  }

  /**
   * Generates a short-lived presigned PUT URL for a tenant-scoped project object key,
   * strictly enforcing `key.startsWith('tenants/' + tenantId + '/')`.
   */
  async presignProjectKey(
    tenantId: string,
    rawKey: string,
    explicitContentType?: string,
    expiresInSeconds = 600,
  ): Promise<{
    key: string;
    content_type: string;
    upload_url: string;
    expires_in_seconds: number;
  }> {
    const key = assertTenantScopedKey(tenantId, rawKey);
    const filename = path.posix.basename(key);
    const contentType =
      explicitContentType?.trim() || inferArtifactContentType(filename);

    let uploadUrl: string;
    if (this.bucket && this.s3) {
      uploadUrl = await this.presignUrlFn(
        this.s3,
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          ContentType: contentType,
        }),
        { expiresIn: expiresInSeconds },
      );
    } else {
      uploadUrl = `https://artifacts.local.invalid/${encodeURI(key)}?X-Mock-Expires=${expiresInSeconds}&op=put`;
      if (!this.inMemoryItems.has(key)) {
        this.inMemoryItems.set(key, {
          key,
          filename,
          content_type: contentType,
          size_bytes: 0,
          last_modified: new Date().toISOString(),
        });
      }
    }

    return {
      key,
      content_type: contentType,
      upload_url: uploadUrl,
      expires_in_seconds: expiresInSeconds,
    };
  }

  async listArtifacts(
    tenantId: string,
    workerId: string,
  ): Promise<ArtifactListResult> {
    const prefix = buildArtifactPrefix(tenantId, workerId);
    const items: Array<{
      key: string;
      filename: string;
      content_type: string;
      size_bytes: number;
      last_modified: string;
    }> = [];

    if (this.bucket && this.s3) {
      let continuationToken: string | undefined;
      do {
        const res = await this.s3.send(
          new ListObjectsV2Command({
            Bucket: this.bucket,
            Prefix: prefix,
            ContinuationToken: continuationToken,
          }),
        );
        for (const obj of res.Contents ?? []) {
          if (!obj.Key || !obj.Key.startsWith(prefix)) continue;
          const rel = obj.Key.slice(prefix.length);
          if (!rel || rel.endsWith('/')) continue;
          items.push({
            key: obj.Key,
            filename: rel,
            content_type: inferArtifactContentType(rel),
            size_bytes: Number(obj.Size ?? 0),
            last_modified: obj.LastModified
              ? obj.LastModified.toISOString()
              : new Date(0).toISOString(),
          });
        }
        continuationToken = res.IsTruncated
          ? res.NextContinuationToken
          : undefined;
      } while (continuationToken);
    } else {
      for (const meta of this.inMemoryItems.values()) {
        if (!meta.key.startsWith(prefix)) continue;
        items.push({ ...meta });
      }
    }

    // Sort newest first
    items.sort((a, b) => b.last_modified.localeCompare(a.last_modified));

    const artifacts: ArtifactItem[] = await Promise.all(
      items.map(async (item) => ({
        ...item,
        preview_url: await this.presignPreview(item.key),
      })),
    );

    return {
      worker_id: workerId,
      artifacts,
    };
  }
}
