export interface FileEntry {
  path: string;
  sha256: string;
  size: number;
  role: string;
}
export interface Metadata {
  name: string;
  type: string;
  description: string;
  tags: string[];
  engines: string[];
  collection: string;
  style: string;
  license: string;
  properties: Record<string, unknown>;
  provenance: Record<string, unknown>;
  qa: 'unknown' | 'pass' | 'warn' | 'fail';
  status: 'draft' | 'ready' | 'deprecated';
}
export interface Asset extends Metadata {
  id: string;
  version: number;
  created_at: string;
  files: FileEntry[];
  bytes: number;
  digest: string;
  worker_id?: string;
  project_id?: string;
}
export interface Summary extends Omit<Asset, 'files' | 'provenance'> {
  formats: string[];
  preview?: string;
  file_count: number;
  filenames: string;
  downloads: number;
}
export const fold = (s: string) => s.normalize('NFKC').toLowerCase();
function terms(s: string) {
  const result: string[] = [];
  for (const word of fold(s)
    .replace(/(\p{Script=Han}+)/gu, ' $1 ')
    .match(/[\p{L}\p{N}]+/gu) ?? []) {
    if (/^\p{Script=Han}/u.test(word)) {
      const chars = Array.from(word);
      for (let i = 0; i < chars.length; i++) {
        result.push(chars[i]!);
        if (i) result.push(chars[i - 1]! + chars[i]!);
      }
    } else result.push(word);
  }
  return result;
}
export interface Filters {
  query: string;
  tags: string[];
  type: string;
  engine: string;
  format: string;
  collection: string;
  status: string;
  qa: string;
  style: string;
  license: string;
  max_triangles?: number;
  properties: Record<string, unknown>;
  limit: number;
  offset: number;
}
// Keep term frequencies per document so repeated worker searches do not
// tokenize the full tenant library on each request. IDF uses the filtered set.
export function indexRows(rows: Summary[]) {
  return rows.map((a) => {
    const freq = new Map<string, number>();
    let size = 0;
    for (const [field, weight] of [
      [a.name, 4],
      [a.tags.join(' '), 3],
      [[a.type, a.collection, a.style, ...a.engines, ...a.formats].join(' '), 2],
      [a.description, 1],
      [a.filenames, 1],
      [JSON.stringify(a.properties), 1],
    ] as const) {
      for (const t of terms(field)) {
        size++;
        freq.set(t, (freq.get(t) ?? 0) + weight);
      }
    }
    return { a, size, freq };
  });
}
export function search(rows: ReturnType<typeof indexRows>, q: Filters) {
  const matches = rows.filter(({ a }) => {
    for (const key of ['type', 'collection', 'status', 'qa', 'style', 'license'] as const)
      if (q[key] && fold(a[key]) !== fold(q[key])) return false;
    if (q.engine && !a.engines.map(fold).includes(fold(q.engine))) return false;
    if (q.format && !a.formats.includes(fold(q.format).replace(/^\./, ''))) return false;
    if (!q.tags.every((tag) => a.tags.map(fold).includes(fold(tag)))) return false;
    if (
      q.max_triangles !== undefined &&
      !(typeof a.properties.triangles === 'number' && a.properties.triangles <= q.max_triangles)
    )
      return false;
    return Object.entries(q.properties).every(
      ([k, v]) =>
        Object.hasOwn(a.properties, k) && JSON.stringify(a.properties[k]) === JSON.stringify(v),
    );
  });
  const query = new Set(terms(q.query));
  const df = new Map<string, number>();
  let length = 0;
  for (const doc of matches) {
    length += doc.size;
    for (const t of query) if (doc.freq.has(t)) df.set(t, (df.get(t) ?? 0) + 1);
  }
  const avg = length / matches.length || 1;
  const ranked = matches
    .map(({ a, freq, size }) => {
      let score = 0;
      for (const term of query) {
        const tf = freq.get(term);
        if (!tf) continue;
        const n = df.get(term)!;
        score +=
          (Math.log(1 + (matches.length - n + 0.5) / (n + 0.5)) * tf * 2.2) /
          (tf + 1.2 * (0.25 + (0.75 * size) / avg));
      }
      return { a, score };
    })
    .filter((d) => !q.query || d.score > 0)
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.a.created_at.localeCompare(a.a.created_at) ||
        a.a.id.localeCompare(b.a.id),
    );
  return {
    total: ranked.length,
    items: ranked.slice(q.offset, q.offset + q.limit).map(({ a, score }) => {
      const { filenames, properties, description, ...item } = a;
      return { ...item, description: description.slice(0, 280), score };
    }),
  };
}
