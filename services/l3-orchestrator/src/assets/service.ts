import { randomUUID } from 'node:crypto';
import { ArtifactError } from '../artifacts/index.js';
import { Blobs, hash } from './blobs.js';
import { Catalog, CatalogConflict, type Change } from './store.js';
import { indexRows, search, fold, type Asset, type Summary } from './search.js';
import { check, manifest, metadata, num, object, str, strings } from './validate.js';

interface Policy {
  quota_bytes: number;
  daily_versions: number;
  daily_budget_cents: number;
  require_claim: boolean;
  require_qa: boolean;
}
interface Usage {
  bytes: number;
  versions: number;
  day: string;
  today: number;
  reserved_cents: number;
}
interface Collection {
  name: string;
  guide: string;
  references: string[];
  constraints: Record<string, unknown>;
  goals: string[];
}
interface Claim {
  collection?: string;
  goal?: string;
  asset_id?: string;
  worker: string;
  expires: number;
  token: string;
  subject: string;
}
export interface Actor {
  workerId?: string;
  projectId?: string;
}
const defaults: Policy = {
  quota_bytes: 100 * 1024 ** 3,
  daily_versions: 500,
  daily_budget_cents: 0,
  require_claim: false,
  require_qa: false,
};
function summarize(asset: Asset, downloads: number): Summary {
  const { files, provenance, ...rest } = asset;
  const formats = [
    ...new Set(
      files
        .map((f) => fold(f.path.split('/').pop()!).match(/\.([^.]{1,32})$/)?.[1] ?? '')
        .filter(Boolean),
    ),
  ];
  const preview =
    files.find((f) => f.role === 'preview') ??
    files.find(
      (f) => /preview|turntable-sheet/i.test(f.path) && /\.(png|webp|jpg)$/i.test(f.path),
    ) ??
    files.find((f) => /\.(webp|png|jpe?g|glb|mp4|webm|mp3|ogg|wav|flac)$/i.test(f.path));
  const filenames = files
    .map((f) => f.path)
    .join(' ')
    .slice(0, 4096);
  return {
    ...rest,
    filenames,
    formats,
    file_count: files.length,
    preview: preview?.path,
    downloads,
  };
}
export class AssetService {
  private readonly indexes = new Map<
    string,
    { version: number; rows: ReturnType<typeof indexRows>; expires: number; weight: number }
  >();
  private async index(tenant: string) {
    const version = (await this.db.get<Usage>(tenant, 'usage'))?.value.versions ?? 0;
    const cached = this.indexes.get(tenant);
    if (cached && cached.version === version && cached.expires > Date.now()) return cached.rows;
    const rows = indexRows(await this.db.list<Summary>(tenant, 'head:'));
    // Limit retained metadata and token maps across tenants. Larger libraries
    // still work without caching, and an external writer changes usage.versions.
    const weight = rows.reduce((sum, d) => sum + d.freq.size + 16, 0);
    this.indexes.delete(tenant);
    if (weight <= 200000) {
      this.indexes.set(tenant, { version, rows, weight, expires: Date.now() + 60000 });
      let total = Array.from(this.indexes.values()).reduce((n, v) => n + v.weight, 0);
      for (const [key, v] of this.indexes) {
        if (total <= 200000 && this.indexes.size <= 16) break;
        total -= v.weight;
        this.indexes.delete(key);
      }
    }
    return rows;
  }
  constructor(
    private db = new Catalog(),
    private blobs = new Blobs(),
    private enabled = true,
  ) {}
  get bodyLimit() {
    return this.blobs.bodyLimit;
  }
  async run(tenant: string, action: string, input: unknown, actor: Actor = {}): Promise<unknown> {
    check(this.enabled, 'Asset library storage is not configured', 503);
    const b = object(input);
    // Only retry conditional conflicts. Domain checks (version, quota, lease)
    // run again against fresh records, without copying verified objects twice.
    const sealed = new Set<string>();
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.execute(tenant, action, b, actor, sealed);
      } catch (e) {
        if (
          !(e instanceof CatalogConflict) ||
          attempt >= 4 ||
          action === 'policy' ||
          action === 'collections'
        )
          throw e;
        await new Promise((resolve) => setTimeout(resolve, 5 * 2 ** attempt + Math.random() * 10));
      }
    }
  }
  private async execute(
    tenant: string,
    action: string,
    b: Record<string, unknown>,
    actor: Actor,
    sealed: Set<string>,
  ): Promise<unknown> {
    check(tenant, 'No tenant', 403);
    const { workerId, projectId } = actor;
    if (action === 'search') {
      const q = {
        query: str(b.query, 512),
        type: str(b.type),
        tags: strings(b.tags),
        engine: str(b.engine),
        format: str(b.format),
        collection: str(b.collection),
        qa: str(b.qa),
        style: str(b.style),
        status: str(b.status),
        license: str(b.license, 512),
        properties: object(b.properties ?? {}),
        max_triangles: b.max_triangles === undefined ? undefined : num(b.max_triangles),
        limit: num(b.limit ?? 24, 1, 100),
        offset: num(b.offset ?? 0),
      };
      return search(await this.index(tenant), q);
    }
    if (action === 'collections') {
      if (b.name !== undefined) {
        check(!workerId, 'Only owners edit style guides', 403);
        const name = str(b.name, 128, true),
          key = 'collection:' + fold(name);
        const current = await this.db.get(tenant, key);
        const value = {
          name,
          guide: str(b.guide, 12000),
          references: strings(b.references),
          constraints: object(b.constraints ?? {}),
          goals: strings(b.goals),
        };
        check(Buffer.byteLength(JSON.stringify(value)) < 60000, 'Collection too large');
        await this.db.commit(tenant, [{ key, revision: current?.revision ?? 0, value }]);
      }
      return { collections: await this.db.list(tenant, 'collection:') };
    }
    if (['get', 'preview', 'download'].includes(action)) return this.read(tenant, action, b, actor);
    const usageRow = await this.db.get<Usage>(tenant, 'usage');
    const policyRow = await this.db.get<Policy>(tenant, 'policy');
    const policy = policyRow?.value ?? defaults;
    const day = new Date().toISOString().slice(0, 10);
    const usage = usageRow?.value ?? { day, bytes: 0, versions: 0, today: 0, reserved_cents: 0 };
    if (usage.day !== day) Object.assign(usage, { day, today: 0, reserved_cents: 0 });
    const usageChange = { key: 'usage', revision: usageRow?.revision ?? 0, value: usage };
    if (action === 'usage') return { policy, usage };
    if (action === 'policy') {
      check(!workerId, 'Owner only', 403);
      const p = { ...policy, ...b };
      check(
        typeof p.require_claim === 'boolean' && typeof p.require_qa === 'boolean',
        'Invalid policy',
      );
      const value = {
        quota_bytes: num(p.quota_bytes),
        daily_versions: num(p.daily_versions),
        daily_budget_cents: num(p.daily_budget_cents),
        require_claim: p.require_claim,
        require_qa: p.require_qa,
      };
      await this.db.commit(tenant, [
        { key: 'policy', revision: policyRow?.revision ?? 0, value },
        usageChange,
      ]);
      return value;
    }
    if (action === 'next') {
      check(workerId, 'Only workers claim production goals', 403);
      const name = str(b.collection, 128, true);
      const guide = (await this.db.get<Collection>(tenant, 'collection:' + fold(name)))?.value;
      check(guide, 'Collection not found', 404);
      const rows = (await this.index(tenant))
        .map((d) => d.a)
        .filter(
          (a) => fold(a.collection) === fold(name) && a.status !== 'deprecated' && a.qa !== 'fail',
        );
      let pending = 0;
      for (const goal of guide.goals) {
        if (rows.some((a) => fold(a.name) === fold(goal))) continue;
        const subject = 'goal/' + hash(JSON.stringify([fold(name), fold(goal)]));
        const key = 'claim:' + hash(subject);
        const lease = await this.db.get<Claim>(tenant, key);
        if (lease?.value.asset_id && rows.some((a) => a.id === lease.value.asset_id)) continue;
        if (lease && lease.value.expires > Date.now()) {
          pending++;
          continue;
        }
        const candidates = await this.execute(
          tenant,
          'search',
          { query: goal, status: 'ready', limit: 5 },
          actor,
          sealed,
        );
        const reservation = await this.reserve(
          tenant,
          workerId,
          subject,
          b,
          policy,
          usage,
          usageChange,
          key,
          lease?.revision ?? 0,
          guide.name,
          goal,
        );
        return { claim: reservation, guide, goal, candidates };
      }
      return { claim: null, pending };
    }
    const subject = str(b.subject, 256);
    const claimKey = 'claim:' + hash(fold(subject));
    const claim = subject ? await this.db.get<Claim>(tenant, claimKey) : undefined;
    const active = claim && claim.value.expires > Date.now();
    if (action === 'claim') {
      check(workerId && subject, 'A worker and subject are required');
      check(!active, 'Already claimed', 409);
      check(!fold(subject).startsWith('goal/'), 'Use next for collection goals');
      return this.reserve(
        tenant,
        workerId,
        subject,
        b,
        policy,
        usage,
        usageChange,
        claimKey,
        claim?.revision ?? 0,
      );
    }
    const { id, head, version } = await this.lookup(tenant, b);
    check(
      ['prepare', 'publish', 'update', 'release'].includes(action),
      'Unknown asset action',
      404,
    );
    const changes: Change[] = [];
    if (
      workerId &&
      (policy.require_claim || policy.daily_budget_cents || subject || action === 'release')
    ) {
      check(
        active && claim.value.worker === workerId && claim.value.token === b.token,
        'Valid production claim required',
        403,
      );
      changes.push({
        key: claimKey,
        revision: claim.revision,
        value: { ...claim.value, expires: 0 },
      });
    }
    if (action === 'release') {
      check(changes.length, 'No claim');
      await this.db.commit(tenant, changes);
      return { released: true };
    }
    check(
      !id || (version === head!.value.version && b.version !== undefined),
      'Specify current base version',
      409,
    );
    const previous = id
      ? (await this.db.get<Asset>(tenant, 'version:' + id + ':' + version))?.value
      : undefined;
    const edit = action === 'update';
    check(!edit || previous, 'ID required');
    const meta = metadata({
      ...previous,
      ...(!edit ? { qa: 'unknown', status: 'draft', properties: {}, provenance: {} } : {}),
      ...b,
    });
    if (workerId && claim?.value.collection) {
      check(
        fold(meta.collection) === fold(claim.value.collection),
        'Claim belongs to another collection',
      );
    }
    if (meta.status === 'ready' && policy.require_qa) check(meta.qa === 'pass', 'QA pass required');
    const files = edit ? previous!.files : manifest(b.files);
    const bytes = edit ? 0 : files.reduce((n, f) => n + f.size, 0);
    check(edit || usage.bytes + bytes <= policy.quota_bytes, 'Storage quota exceeded', 413);
    if (workerId) check(usage.today < policy.daily_versions, 'Daily version limit exceeded', 429);
    const unique = [...new Map(files.map((f) => [f.sha256, f])).values()];
    const sizes = new Map(unique.map((f) => [f.sha256, f.size]));
    check(
      files.every((f) => sizes.get(f.sha256) === f.size),
      'Inconsistent file sizes',
    );
    const digest = hash(
      JSON.stringify(files.map((f) => [f.path, f.sha256]).sort(([a], [b]) => (a! < b! ? -1 : 1))),
    );
    if (!id) {
      const duplicate = await this.db.get<string>(tenant, 'digest:' + digest);
      check(!duplicate, 'Identical package already exists: ' + duplicate?.value, 409);
    }
    if (action === 'prepare')
      return { files: await Promise.all(unique.map((f) => this.blobs.prepare(tenant, f))) };
    const asset: Asset = {
      ...meta,
      id: id || 'ast_' + randomUUID(),
      version: (previous?.version ?? 0) + 1,
      created_at: new Date().toISOString(),
      digest,
      files,
      bytes: edit ? previous!.bytes : bytes,
      worker_id: edit ? previous?.worker_id : workerId,
      project_id: edit ? previous?.project_id : projectId,
    };
    if (workerId && claim?.value.goal) {
      changes[0]!.value = { ...claim.value, expires: 0, asset_id: asset.id };
    }
    if (!edit) {
      const inline = object(b.inline ?? {});
      if (!sealed.has(digest)) {
        const copies: (() => Promise<unknown>)[] = [];
        for (let i = 0; i < unique.length; i += 16) {
          const batch = await Promise.all(
            unique.slice(i, i + 16).map((f) => {
              const data = inline[f.sha256];
              return this.blobs.verify(tenant, f, typeof data === 'string' ? data : undefined);
            }),
          );
          copies.push(...batch);
        }
        for (let i = 0; i < copies.length; i += 16)
          await Promise.all(copies.slice(i, i + 16).map((copy) => copy()));
        sealed.add(digest);
      }
      if (!id || !(await this.db.get(tenant, 'digest:' + digest)))
        changes.push({ key: 'digest:' + digest, revision: 0, value: asset.id });
    }
    usage.bytes += bytes;
    usage.versions++;
    if (workerId) usage.today++;
    if (workerId && claim)
      check(claim.value.expires > Date.now(), 'Claim expired during upload', 409);
    const summary = summarize(asset, head?.value.downloads ?? 0);
    await this.db.commit(tenant, [
      ...changes,
      usageChange,
      { key: 'head:' + asset.id, value: summary, revision: head?.revision ?? 0 },
      { key: 'version:' + asset.id + ':' + asset.version, value: asset, revision: 0 },
    ]);
    const { filenames, ...result } = summary;
    return result;
  }

  private async lookup(tenant: string, b: Record<string, unknown>) {
    const id = b.id === undefined ? '' : str(b.id, 64, true);
    check(!id || /^ast_[a-f0-9-]{36}$/.test(id), 'Invalid asset ID');
    const head = id ? await this.db.get<Summary>(tenant, 'head:' + id) : undefined;
    if (id) check(head, 'Asset not found', 404);
    const version = b.version === undefined ? head?.value.version : num(b.version, 1);
    return { id, head, version };
  }
  private async read(tenant: string, action: string, b: Record<string, unknown>, actor: Actor) {
    const ref =
      typeof b.id === 'string'
        ? /^exorig:\/\/assets\/(ast_[a-f0-9-]{36})@([1-9]\d*)$/.exec(b.id)
        : null;
    if (ref) {
      const version = num(Number(ref[2]), 1);
      check(b.version === undefined || b.version === version, 'Pinned version mismatch');
      b = { ...b, id: ref[1], version };
    }
    const { id, head, version } = await this.lookup(tenant, b);
    check(id && version, 'Asset ID required');
    const row = await this.db.get<Asset>(tenant, 'version:' + id + ':' + version);
    check(row, 'Version not found', 404);
    const asset = row.value;
    if (action === 'get') {
      const projects = await this.db.list(tenant, 'reuse:' + id + ':');
      return { ...asset, latest: head!.value.version, downloads: head!.value.downloads, projects };
    }
    const path = str(b.path, 768) || (action === 'preview' ? summarize(asset, 0).preview : '');
    check(action !== 'preview' || path, 'No preview', 404);
    const files = asset.files.filter((f) => !path || f.path === path);
    check(files.length, 'File not found', 404);
    const links = await Promise.all(
      files.map(async (f) => ({
        ...f,
        url: await this.blobs.url(tenant, f, action === 'preview'),
      })),
    );
    if (action === 'download') {
      // Count issued download requests, including partial package downloads.
      for (let attempt = 0; attempt < 4; attempt++) {
        const current = attempt ? await this.db.get<Summary>(tenant, 'head:' + id) : head;
        if (!current) break;
        try {
          const extra: Change[] = [];
          if (actor.projectId) {
            const key = 'reuse:' + id + ':' + hash(actor.projectId);
            const prev = await this.db.get<{ count: number }>(tenant, key);
            extra.push({
              key,
              revision: prev?.revision ?? 0,
              value: {
                project_id: actor.projectId,
                count: (prev?.value.count ?? 0) + 1,
                last_version: version,
              },
            });
          }
          await this.db.commit(tenant, [
            ...extra,
            {
              key: 'head:' + id,
              revision: current.revision,
              value: { ...current.value, downloads: current.value.downloads + 1 },
            },
          ]);
          const cached = this.indexes.get(tenant)?.rows.find((doc) => doc.a.id === id);
          if (cached) cached.a.downloads = current.value.downloads + 1;
          break;
        } catch (e) {
          if (!(e instanceof ArtifactError && e.statusCode === 409)) throw e;
        }
      }
    }
    return { id, version, files: links };
  }
  private async reserve(
    tenant: string,
    workerId: string,
    subject: string,
    b: Record<string, unknown>,
    policy: Policy,
    usage: Usage,
    usageChange: Change,
    key: string,
    revision: number,
    collection?: string,
    goal?: string,
  ) {
    const cents = num(b.estimated_cents ?? 0);
    if (policy.daily_budget_cents) {
      check(cents > 0, 'Estimate required');
      check(
        usage.reserved_cents + cents <= policy.daily_budget_cents,
        'Daily budget exhausted',
        429,
      );
    }
    check(
      usage.today < policy.daily_versions && usage.bytes < policy.quota_bytes,
      'Production limit reached',
      429,
    );
    usage.reserved_cents += cents;
    const value = {
      subject,
      collection,
      goal,
      worker: workerId,
      token: randomUUID(),
      expires: Date.now() + num(b.ttl_seconds ?? 3600, 60, 86400) * 1000,
    };
    await this.db.commit(tenant, [usageChange, { key: key, revision: revision, value }]);
    return value;
  }
}
