import { ArtifactError } from '../artifacts/index.js';
import { fold, type Metadata, type FileEntry } from './search.js';
export function check(ok: unknown, msg: string, status = 400): asserts ok {
  if (!ok) throw new ArtifactError(msg, status);
}
export function object(v: unknown): Record<string, unknown> {
  check(v && typeof v === 'object' && !Array.isArray(v), 'Expected JSON object');
  return v as Record<string, unknown>;
}
export function str(v: unknown, max = 128, required = false) {
  if (v === undefined && !required) return '';
  check(
    typeof v === 'string' && v.length <= max && (!required || v.trim()) && !v.includes('\0'),
    'Invalid or missing string (max ' + max + ')',
  );
  return v.trim();
}
export function num(v: unknown, min = 0, max = Number.MAX_SAFE_INTEGER) {
  check(
    typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max,
    'Invalid integer',
  );
  return v;
}
export function strings(v: unknown) {
  if (v === undefined) return [];
  check(Array.isArray(v) && v.length <= 64, 'Expected up to 64 strings');
  return [...new Set(v.map((t) => str(t, 128, true)))];
}
export function metadata(b: Record<string, unknown>): Metadata {
  const qa = b.qa ?? 'unknown',
    status = b.status ?? 'draft';
  check(qa === 'pass' || qa === 'warn' || qa === 'fail' || qa === 'unknown', 'Invalid QA');
  check(status === 'draft' || status === 'ready' || status === 'deprecated', 'Invalid status');
  check(status !== 'ready' || qa !== 'fail', 'Failed QA cannot be ready');
  const m = {
    name: str(b.name, 256, true),
    type: str(b.type, 128, true),
    description: str(b.description, 4096),
    tags: strings(b.tags),
    engines: strings(b.engines),
    style: str(b.style),
    license: str(b.license, 512) || 'unknown',
    properties: object(b.properties ?? {}),
    provenance: object(b.provenance ?? {}),
    collection: str(b.collection),
  };
  check(Buffer.byteLength(JSON.stringify(m)) <= 24000, 'Metadata too large');
  return { ...m, qa, status };
}
export function manifest(input: unknown): FileEntry[] {
  check(Array.isArray(input) && input.length > 0 && input.length <= 1000, 'Supply 1–1000 files');
  const paths = new Set<string>();
  const result = input.map((row) => {
    const f = object(row),
      path = str(f.path, 768, true),
      sha256 = str(f.sha256, 64, true);
    check(
      path === f.path &&
        path
          .split('/')
          .every(
            (p) =>
              p &&
              !/[. ]$/.test(p) &&
              !/[<>:"\\|?*\x00-\x1f]/.test(p) &&
              !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(p),
          ),
      'Unsafe file path',
    );
    check(!paths.has(fold(path)), 'Duplicate path');
    paths.add(fold(path));
    check(/^[a-f0-9]{64}$/.test(sha256), 'Invalid SHA-256');
    return { path, sha256, size: num(f.size, 0, 5_000_000_000), role: str(f.role, 64) || 'file' };
  });
  for (const p of paths) {
    let parent = p;
    while (parent.includes('/')) {
      parent = parent.slice(0, parent.lastIndexOf('/'));
      check(!paths.has(parent), 'File and directory conflict');
    }
  }
  check(Buffer.byteLength(JSON.stringify(result)) < 280000, 'Manifest too large');
  return result;
}
