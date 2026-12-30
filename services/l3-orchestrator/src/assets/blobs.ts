import { createHash } from 'node:crypto';
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  CopyObjectCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { ArtifactError, inferArtifactContentType } from '../artifacts/index.js';
import type { FileEntry } from './search.js';

export const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const checksum = (f: FileEntry) => Buffer.from(f.sha256, 'hex').toString('base64');
export class Blobs {
  private local = new Map<string, Buffer>();
  private s3?: S3Client;
  constructor(
    private bucket?: string,
    region?: string,
  ) {
    if (bucket) this.s3 = new S3Client({ region, requestChecksumCalculation: 'WHEN_REQUIRED' });
  }
  get bodyLimit() {
    return this.s3 ? 512 * 1024 : 48 * 1024 ** 2;
  }
  private key(tenant: string, f: FileEntry) {
    return 'library/' + hash(tenant) + '/' + f.sha256;
  }
  async prepare(tenant: string, f: FileEntry) {
    if (!this.s3) return { ...f, inline: true };
    const headers = {
      'x-amz-checksum-sha256': checksum(f),
      'x-amz-sdk-checksum-algorithm': 'SHA256',
    };
    const upload_url = await getSignedUrl(
      this.s3,
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: 'staging/' + this.key(tenant, f),
        ContentLength: f.size,
        ChecksumAlgorithm: 'SHA256',
        ChecksumSHA256: checksum(f),
      }),
      {
        expiresIn: 900,
        signableHeaders: new Set(['content-length']),
        unhoistableHeaders: new Set(Object.keys(headers)),
      },
    );
    return { ...f, upload_url, headers };
  }
  // Verify the entire manifest before copying any staged object into permanent storage.
  async verify(tenant: string, f: FileEntry, data?: string): Promise<() => Promise<unknown>> {
    const Key = this.key(tenant, f);
    if (!this.s3) {
      const bytes = data === undefined ? this.local.get(Key) : Buffer.from(data, 'base64');
      if (!bytes || bytes.length !== f.size || hash(bytes) !== f.sha256)
        throw new ArtifactError('Missing or corrupt file: ' + f.path);
      return async () => this.local.set(Key, bytes);
    }
    const Bucket = this.bucket;
    const source = 'staging/' + Key;
    try {
      const head = await this.s3.send(
        new HeadObjectCommand({ Bucket, Key: source, ChecksumMode: 'ENABLED' }),
      );
      if (head.ContentLength !== f.size || head.ChecksumSHA256 !== checksum(f))
        throw new ArtifactError('Checksum or length mismatch: ' + f.path);
      // A signed PUT can only replay identical bytes. No client can write to the permanent prefix.
      return () =>
        this.s3!.send(
          new CopyObjectCommand({
            Bucket,
            Key,
            CopySource: Bucket + '/' + source,
            CopySourceIfMatch: head.ETag,
            MetadataDirective: 'REPLACE',
            ContentType: 'application/octet-stream',
            ChecksumAlgorithm: 'SHA256',
          }),
        );
    } catch (e) {
      if (e instanceof Error && e.name === 'NotFound')
        throw new ArtifactError('Upload missing or expired: ' + f.path, 409);
      throw e;
    }
  }
  async url(tenant: string, f: FileEntry, preview = false) {
    const Key = this.key(tenant, f);
    const audio: Record<string, string> = {
      mp3: 'audio/mpeg',
      ogg: 'audio/ogg',
      wav: 'audio/wav',
      flac: 'audio/flac',
    };
    const ext = f.path.split('.').pop()!.toLowerCase();
    const type = Object.hasOwn(audio, ext) ? audio[ext]! : inferArtifactContentType(f.path);
    const safe =
      /^(audio\/(mpeg|ogg|wav|flac)|image\/(png|jpeg|webp|gif)|video\/(mp4|webm)|model\/gltf-binary)$/.test(
        type,
      );
    const mime = safe ? type : 'application/octet-stream';
    if (!this.s3) return 'data:' + mime + ';base64,' + this.local.get(Key)!.toString('base64');
    return getSignedUrl(
      this.s3,
      new GetObjectCommand({
        Bucket: this.bucket,
        Key,
        ResponseContentType: mime,
        ResponseContentDisposition:
          (preview && safe ? 'inline' : 'attachment') +
          "; filename*=UTF-8''" +
          encodeURIComponent(f.path.split('/').pop()!),
      }),
      { expiresIn: 900 },
    );
  }
}
