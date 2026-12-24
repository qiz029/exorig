import {
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { SnapshotManifest } from '../types.js';

export interface SnapshotIndexStore {
  saveManifest(manifest: SnapshotManifest): Promise<void>;
  getLatest(
    tenantId: string,
    workerId: string,
  ): Promise<SnapshotManifest | undefined>;
  getBySeq(
    tenantId: string,
    workerId: string,
    seq: number,
  ): Promise<SnapshotManifest | undefined>;
  list(tenantId: string, workerId: string): Promise<SnapshotManifest[]>;
  createUploadUrl?(
    tenantId: string,
    workerId: string,
    seq: number,
    expiresInSeconds?: number,
  ): Promise<string | undefined>;
  createDownloadUrl?(
    tenantId: string,
    workerId: string,
    seq: number,
    expiresInSeconds?: number,
  ): Promise<string | undefined>;
}

export function buildSnapshotPrefix(
  tenantId: string,
  workerId: string,
  seq: number,
): string {
  return `${tenantId}/workers/${workerId}/snapshots/${seq}`;
}

export function buildSnapshotUris(
  bucket: string,
  tenantId: string,
  workerId: string,
  seq: number,
): { nativeArchiveUri: string; handoffUri: string; manifestKey: string } {
  const prefix = buildSnapshotPrefix(tenantId, workerId, seq);
  return {
    nativeArchiveUri: `s3://${bucket}/${prefix}/state.tar.zst`,
    handoffUri: `s3://${bucket}/${prefix}/handoff.json`,
    manifestKey: `${prefix}/manifest.json`,
  };
}

export class InMemorySnapshotIndexStore implements SnapshotIndexStore {
  private readonly records = new Map<string, SnapshotManifest[]>();

  private key(tenantId: string, workerId: string): string {
    return `${tenantId}::${workerId}`;
  }

  async saveManifest(manifest: SnapshotManifest): Promise<void> {
    const k = this.key(manifest.tenantId, manifest.workerId);
    const list = this.records.get(k) ?? [];
    const filtered = list.filter((m) => m.seq !== manifest.seq);
    filtered.push(structuredClone(manifest));
    filtered.sort((a, b) => a.seq - b.seq);
    this.records.set(k, filtered);
  }

  async getLatest(
    tenantId: string,
    workerId: string,
  ): Promise<SnapshotManifest | undefined> {
    const list = this.records.get(this.key(tenantId, workerId));
    if (!list || list.length === 0) return undefined;
    return structuredClone(list[list.length - 1]);
  }

  async getBySeq(
    tenantId: string,
    workerId: string,
    seq: number,
  ): Promise<SnapshotManifest | undefined> {
    const list = this.records.get(this.key(tenantId, workerId));
    const found = list?.find((m) => m.seq === seq);
    return found ? structuredClone(found) : undefined;
  }

  async list(tenantId: string, workerId: string): Promise<SnapshotManifest[]> {
    const list = this.records.get(this.key(tenantId, workerId)) ?? [];
    return structuredClone(list);
  }
}

export interface S3SnapshotIndexStoreConfig {
  bucket: string;
  region: string;
  s3Client?: S3Client;
}

export class S3SnapshotIndexStore implements SnapshotIndexStore {
  private readonly bucket: string;
  private readonly s3: S3Client;

  constructor(config: S3SnapshotIndexStoreConfig) {
    this.bucket = config.bucket;
    this.s3 = config.s3Client ?? new S3Client({ region: config.region });
  }

  async saveManifest(manifest: SnapshotManifest): Promise<void> {
    const prefix = buildSnapshotPrefix(
      manifest.tenantId,
      manifest.workerId,
      manifest.seq,
    );

    await this.s3.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: `${prefix}/handoff.json`,
        Body: JSON.stringify(manifest.handoff, null, 2),
        ContentType: 'application/json',
      }),
    );

    await this.s3.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: `${prefix}/manifest.json`,
        Body: JSON.stringify(manifest, null, 2),
        ContentType: 'application/json',
      }),
    );

    await this.s3.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: `${manifest.tenantId}/workers/${manifest.workerId}/latest.json`,
        Body: JSON.stringify(manifest, null, 2),
        ContentType: 'application/json',
      }),
    );
  }

  async getLatest(
    tenantId: string,
    workerId: string,
  ): Promise<SnapshotManifest | undefined> {
    return this.getJson<SnapshotManifest>(
      `${tenantId}/workers/${workerId}/latest.json`,
    );
  }

  async getBySeq(
    tenantId: string,
    workerId: string,
    seq: number,
  ): Promise<SnapshotManifest | undefined> {
    const prefix = buildSnapshotPrefix(tenantId, workerId, seq);
    return this.getJson<SnapshotManifest>(`${prefix}/manifest.json`);
  }

  async list(tenantId: string, workerId: string): Promise<SnapshotManifest[]> {
    const latest = await this.getLatest(tenantId, workerId);
    if (!latest) return [];
    const results: SnapshotManifest[] = [];
    for (let seq = 1; seq <= latest.seq; seq++) {
      const m = await this.getBySeq(tenantId, workerId, seq);
      if (m) results.push(m);
    }
    return results;
  }

  async createUploadUrl(
    tenantId: string,
    workerId: string,
    seq: number,
    expiresInSeconds = 900,
  ): Promise<string> {
    const prefix = buildSnapshotPrefix(tenantId, workerId, seq);
    return getSignedUrl(
      this.s3,
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: `${prefix}/state.tar.zst`,
        ContentType: 'application/zstd',
      }),
      { expiresIn: expiresInSeconds },
    );
  }

  async createDownloadUrl(
    tenantId: string,
    workerId: string,
    seq: number,
    expiresInSeconds = 900,
  ): Promise<string> {
    const prefix = buildSnapshotPrefix(tenantId, workerId, seq);
    return getSignedUrl(
      this.s3,
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: `${prefix}/state.tar.zst`,
      }),
      { expiresIn: expiresInSeconds },
    );
  }

  private async getJson<T>(key: string): Promise<T | undefined> {
    try {
      const out = await this.s3.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: key }),
      );
      if (!out.Body) return undefined;
      const text = await out.Body.transformToString();
      return JSON.parse(text) as T;
    } catch (err: unknown) {
      const name = (err as { name?: string })?.name;
      if (name === 'NoSuchKey' || name === 'NotFound') {
        return undefined;
      }
      throw err;
    }
  }
}
