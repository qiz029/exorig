import type { ExoRigApiClient } from './client';
export interface Item {
  id: string;
  version: number;
  name: string;
  type: string;
  collection: string;
  status: string;
  tags: string[];
  engines: string[];
  qa: string;
  bytes: number;
  downloads: number;
  preview?: string;
  formats?: string[];
}
export interface Entry {
  path: string;
  size: number;
  role: string;
  sha256: string;
}
export interface Detail extends Item {
  files: Entry[];
  description: string;
  latest: number;
  license: string;
  properties: object;
  provenance: object;
}
export interface Guide {
  name: string;
  guide: string;
  goals: string[];
  references: string[];
  constraints: object;
}
export interface Usage {
  usage: { bytes: number; today: number; reserved_cents: number };
  policy: {
    quota_bytes: number;
    daily_versions: number;
    daily_budget_cents: number;
    require_claim: boolean;
    require_qa: boolean;
  };
}
export type Client = Pick<ExoRigApiClient, 'asset'>;
export type Link = { files: { url: string }[] };
async function digest(buffer: ArrayBuffer) {
  const value = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(value), (x) => x.toString(16).padStart(2, '0')).join('');
}
export const assetBytes = (n: number) =>
  n < 1024
    ? n + ' B'
    : n < 1048576
      ? (n / 1024).toFixed(1) + ' KiB'
      : n < 1073741824
        ? (n / 1048576).toFixed(1) + ' MiB'
        : (n / 1073741824).toFixed(2) + ' GiB';
export const zipLimit = 256 * 1024 ** 2;
export async function downloadPackage(client: Client, item: Detail) {
  if (item.bytes > zipLimit) throw Error('Use exorig asset download for packages over 256 MiB');
  const { zipSync } = await import('fflate');
  const { files } = await client.asset<{ files: (Entry & { url: string })[] }>('download', {
    id: item.id,
    version: item.version,
  });
  const contents: Record<string, Uint8Array> = Object.create(null);
  for (const f of files) {
    const response = await fetch(f.url);
    if (!response.ok) throw Error('Download failed: ' + f.path);
    const data = await response.arrayBuffer();
    if (data.byteLength !== f.size || (await digest(data)) !== f.sha256)
      throw Error('Integrity check failed: ' + f.path);
    contents[f.path] = new Uint8Array(data);
  }
  const zip = zipSync(contents, { level: 0 });
  const url = URL.createObjectURL(
    new Blob([zip as Uint8Array<ArrayBuffer>], { type: 'application/zip' }),
  );
  const a = document.createElement('a');
  a.download = item.id + '-v' + item.version + '.zip';
  a.href = url;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

export async function upload(client: Client, files: File[], meta: object) {
  if (!files.length || files.length > 1000) throw Error('Select 1–1000 files');
  const entries: Entry[] = [];
  const local = new Map<string, File>();
  for (const f of files) {
    if (f.size > zipLimit) throw Error('Use exorig asset upload for files over 256 MiB');
    const sha256 = await digest(await f.arrayBuffer());
    local.set(sha256, f);
    entries.push({
      path: f.webkitRelativePath?.split('/').slice(1).join('/') || f.name,
      sha256,
      size: f.size,
      role: /^(preview|turntable-sheet)\./i.test(f.name) ? 'preview' : 'file',
    });
  }
  const body = { ...meta, files: entries };
  const plan = await client.asset<{
    files: {
      sha256: string;
      upload_url?: string;
      headers?: Record<string, string>;
      inline?: boolean;
    }[];
  }>('prepare', body);
  const inline: Record<string, string> = {};
  if (plan.files.some((f) => f.inline) && entries.reduce((n, e) => n + e.size, 0) > 32 * 1024 ** 2)
    throw Error('Local development storage supports packages up to 32 MiB');
  for (const f of plan.files) {
    const file = local.get(f.sha256)!;
    if (f.inline) {
      inline[f.sha256] = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(',')[1]!);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
      });
    } else {
      const response = await fetch(f.upload_url!, {
        method: 'PUT',
        headers: f.headers,
        body: file,
      });
      if (!response.ok) throw Error('Upload failed: ' + file.name);
    }
  }
  return client.asset<Item>('publish', { ...body, inline });
}
