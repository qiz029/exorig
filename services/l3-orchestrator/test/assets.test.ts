import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ControlPlaneServer,
  CoordinatorEngine,
  Hs256JwtVerifier,
  signHs256Jwt,
} from '../src/coordinator/index.js';
import { MockMachineProvider } from '../src/machines/index.js';
import { InMemorySnapshotIndexStore } from '../src/snapshot/index.js';
import { AssetService } from '../src/assets/service.js';
import { Blobs, hash } from '../src/assets/blobs.js';
import type { Summary, Asset } from '../src/assets/search.js';
import { manifest } from '../src/assets/validate.js';

const actor = { workerId: 'w', projectId: 'project' };
function bundle(
  name: string,
  paths = ['Assets/木桶.prefab', 'Assets/木桶.prefab.meta', 'preview.png'],
) {
  const inline: Record<string, string> = {};
  const files = paths.map((path) => {
    const data = Buffer.from(name + path);
    const sha256 = hash(data);
    inline[sha256] = data.toString('base64');
    return { path, size: data.length, sha256 };
  });
  return {
    name,
    files,
    inline,
    type: 'prefab',
    engines: ['Unity', 'Custom 2'],
    tags: ['prop', 'low-poly'],
    properties: { triangles: 450 },
    collection: 'Village',
  };
}
test('BM25 ranks bilingual metadata, intersects structured filters and excludes other tenants', async () => {
  const s = new AssetService();
  const item = (await s.run('a', 'publish', bundle('中世纪木桶 barrel'))) as Summary;
  await s.run('a', 'publish', {
    ...bundle('Crate', ['src/wood.usdz']),
    description: 'near a barrel',
  });
  await s.run('b', 'publish', bundle('Secret barrel'));
  const search = (b: object) =>
    s.run('a', 'search', b) as Promise<{ items: Summary[]; total: number }>;
  const ranked = await search({ query: 'BARREL' });
  assert.equal(ranked.total, 2);
  assert.equal(ranked.items[0]?.id, item.id);
  assert.equal(
    (
      await search({
        query: '木桶',
        engine: 'custom 2',
        format: '.META',
        tags: ['prop', 'low-poly'],
        max_triangles: 450,
      })
    ).total,
    1,
  );
  assert.equal((await search({ properties: { triangles: 400 } })).total, 0);
  assert.equal((await search({ max_triangles: 449 })).total, 0);
  assert.equal((await search({ limit: 1, offset: 1 })).items.length, 1);
  assert.equal((await search({ query: 'secret' })).total, 0);
  await assert.rejects(s.run('b', 'get', { id: item.id }), /not found/);
});
test('arbitrary multi-engine files stay pinned, version conflicts and integrity errors fail closed', async () => {
  const s = new AssetService();
  const package1 = bundle('Demo', [
    'Content/Foo.uasset',
    'Content/Foo.uexp',
    'scripts/tool.gd',
    'shaders/test.wgsl',
    'audio/fx.ogg',
    'textures/t.ktx2',
    'LICENSE',
    'custom.bin',
    'preview.png',
  ]);
  const plan = (await s.run('t', 'prepare', package1)) as { files: unknown[] };
  assert.equal(plan.files.length, 9);
  await assert.rejects(s.run('t', 'publish', { ...package1, inline: {} }), /corrupt/);
  const a = (await s.run('t', 'publish', package1, actor)) as Summary;
  await assert.rejects(s.run('t', 'publish', package1), /Identical/);
  const { id, version } = a;
  const edit = (await s.run('t', 'update', {
    id,
    version,
    tags: ['new'],
    status: 'ready',
  })) as Summary;
  assert.equal(edit.version, 2);
  await assert.rejects(s.run('t', 'update', { id, version }), /current base/);
  const v3 = (await s.run('t', 'publish', { id, version: 2, ...bundle('Replacement') })) as Summary;
  assert.equal(v3.status, 'draft');
  const original = (await s.run('t', 'get', { id, version })) as Asset;
  assert.equal(original.files[1]?.path, 'Content/Foo.uexp');
  assert.equal(original.worker_id, 'w');
  assert.deepEqual(original.tags, package1.tags);
  const d = (await s.run(
    't',
    'download',
    { id, version, path: original.files[0]!.path },
    actor,
  )) as { files: { url: string }[] };
  assert.equal(d.files.length, 1);
  assert.equal(d.files[0]?.url.split(',')[1], package1.inline[original.files[0]!.sha256]);
  assert.equal(
    ((await s.run('t', 'preview', { id, version })) as { files: { path: string }[] }).files[0]
      ?.path,
    'preview.png',
  );
  assert.deepEqual(((await s.run('t', 'get', { id })) as { projects: object[] }).projects, [
    { count: 1, project_id: 'project', last_version: 1 },
  ]);
  await assert.rejects(s.run('t', 'download', { id, path: '../other' }), /not found/);
});
test('portable paths reject traversal, aliases, device names, file-parent collisions and malformed digests', () => {
  for (const paths of [
    ['../bad'],
    ['/abs'],
    ['C:/test'],
    ['a\\b'],
    ['a//b'],
    ['A', 'a'],
    ['NUL.txt'],
    ['file', 'file/other'],
    ['a/./b'],
  ]) {
    assert.throws(() => manifest(bundle('x', paths).files));
  }
  assert.throws(() => manifest([{ path: 'f', sha256: 'bad', size: 1 }]));
});
test('workers reserve cost and exclusively claim missing goals, with tenant-managed QA and limits', async () => {
  const s = new AssetService();
  const w2 = { workerId: 'w2', projectId: 'p2' };
  await s.run('t', 'collections', {
    name: 'Village',
    guide: 'muted colors',
    goals: ['Barrel', 'Crate', 'Tree'],
  });
  await s.run('t', 'publish', bundle('Barrel'));
  await s.run('t', 'policy', { require_claim: true, require_qa: true, daily_budget_cents: 50 });
  await assert.rejects(s.run('t', 'policy', { quota_bytes: 999 }, actor), /Owner/);
  await assert.rejects(s.run('t', 'collections', { name: 'Village' }, actor), /owners/);
  const next = { collection: 'Village', estimated_cents: 25 };
  const { claim, goal } = (await s.run('t', 'next', next, actor)) as {
    claim: { subject: string; token: string };
    goal: string;
  };
  assert.equal(goal, 'Crate');
  assert.equal(((await s.run('t', 'next', next, w2)) as { goal: string }).goal, 'Tree');
  const payload = {
    ...bundle('Crate'),
    subject: claim.subject,
    token: claim.token,
    status: 'ready',
  };
  await assert.rejects(s.run('t', 'publish', payload, w2), /claim required/);
  await assert.rejects(s.run('t', 'publish', payload, actor), /QA/);
  await s.run('t', 'publish', { ...payload, qa: 'pass' }, actor);
  await assert.rejects(s.run('t', 'publish', payload, actor), /claim required/);
  assert.deepEqual(await s.run('t', 'next', next, actor), { claim: null, pending: 1 });
  await assert.rejects(
    s.run('t', 'claim', { subject: 'palm', estimated_cents: 1 }, actor),
    /budget exhausted/,
  );
  await s.run('t', 'policy', { quota_bytes: 1 });
  await assert.rejects(s.run('t', 'prepare', bundle('Extra')), /quota/);
});
test('concurrent claims have exactly one winner and cannot be released by another worker', async () => {
  const s = new AssetService();
  const results = await Promise.allSettled(
    ['one', 'two'].map((workerId) => s.run('t', 'claim', { subject: 'oak' }, { workerId })),
  );
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  for (const r of results)
    if (r.status === 'fulfilled') {
      const claim = r.value as { worker: string };
      await assert.rejects(s.run('t', 'release', claim, actor), /claim required/);
      await s.run('t', 'release', claim, { workerId: claim.worker });
      await s.run('t', 'claim', { subject: 'OAK' }, actor);
    }
});
test('API uses verified tenant and worker identity, ignores spoofed fields, rejects revoked tokens', async () => {
  const secret = 'local-asset-test-key-32-characters-only';
  const coordinator = new CoordinatorEngine({
    machineProvider: new MockMachineProvider(),
    snapshotStore: new InMemorySnapshotIndexStore(),
    costMeterIntervalMs: 0,
  });
  coordinator.resolveBoardToken = (token) =>
    token === 'exb_ok'
      ? { tenantId: 'a', workerId: 'w', projectId: 'p', role: 'worker' }
      : undefined;
  const server = new ControlPlaneServer({ coordinator, jwtVerifier: new Hs256JwtVerifier(secret) });
  const { url } = await server.listen(0, '127.0.0.1');
  const call = (token: string, op: string, body: object) =>
    fetch(url + '/api/v1/assets/' + op, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  try {
    const owner = (tenant_id: string) =>
      signHs256Jwt({ sub: 'u', tenant_id, role: 'owner' }, secret);
    assert.equal((await call('exb_bad', 'search', {})).status, 401);
    assert.equal((await call('exb_ok', 'policy', {})).status, 403);
    const resp = await call('exb_ok', 'publish', {
      ...bundle('Crow'),
      tenant_id: 'b',
      worker_id: 'spoof',
    });
    assert.equal(resp.status, 200);
    const { id, worker_id } = (await resp.json()) as Summary;
    assert.equal(worker_id, 'w');
    assert.equal((await call(owner('a'), 'get', { id })).status, 200);
    assert.equal((await call(owner('b'), 'get', { id })).status, 404);
  } finally {
    await server.close();
  }
});
test('S3 presign binds staging prefix, checksum and content length without network calls', async (t) => {
  const previous = { ...process.env };
  t.after(() => {
    process.env = previous;
  });
  process.env.AWS_ACCESS_KEY_ID = 'TESTONLY';
  process.env.AWS_SECRET_ACCESS_KEY = 'TESTONLY';
  const b = new Blobs('private-assets-example', 'us-west-2');
  const file = manifest(bundle('a').files)[0]!;
  const prepared = await b.prepare('one', file);
  assert.ok('upload_url' in prepared);
  const signed = new URL(prepared.upload_url!);
  assert.match(signed.pathname, /^\/staging\/library\//);
  assert.equal(
    prepared.headers!['x-amz-checksum-sha256'],
    Buffer.from(file.sha256, 'hex').toString('base64'),
  );
  assert.match(signed.searchParams.get('X-Amz-SignedHeaders')!, /content-length/);
  assert.match(signed.searchParams.get('X-Amz-SignedHeaders')!, /x-amz-checksum-sha256/);
  assert.match(signed.searchParams.get('X-Amz-SignedHeaders')!, /x-amz-sdk-checksum-algorithm/);
  const read = new URL(await b.url('two', file));
  assert.ok(!read.pathname.includes(hash('one')));
  assert.match(read.pathname, /^\/library\//);
});

test('pinned links, cold cache refresh and concurrent workers preserve the daily cap', async () => {
  const service = new AssetService();
  await service.run('t', 'policy', { daily_versions: 1 });
  const result = await Promise.allSettled(
    ['A', 'B'].map((workerId) => service.run('t', 'publish', bundle(workerId), { workerId })),
  );
  const success = result.find((r) => r.status === 'fulfilled');
  assert.ok(success);
  const item = success.value as Summary;
  assert.match(result.find((r) => r.status === 'rejected')?.reason.message, /Daily version limit/);
  const find = () =>
    service.run('t', 'search', { query: 'evergreen' }) as Promise<{ total: number }>;
  assert.equal((await find()).total, 0);
  await service.run('t', 'update', { id: item.id, version: 1, tags: ['evergreen'] });
  assert.equal((await find()).total, 1);
  const id = 'exorig://assets/' + item.id + '@1';
  const original = (await service.run('t', 'get', { id })) as Asset;
  assert.equal(original.version, 1);
  assert.deepEqual(original.tags, ['prop', 'low-poly']);
  await assert.rejects(service.run('t', 'download', { id, version: 2 }), /mismatch/);
});
test('incomplete packages never become searchable and collect no usage', async () => {
  const s = new AssetService();
  const input = bundle('Incomplete');
  delete input.inline[input.files[1]!.sha256];
  await assert.rejects(s.run('t', 'publish', input), /corrupt/);
  assert.deepEqual(await s.run('t', 'search', {}), { items: [], total: 0 });
  assert.equal(((await s.run('t', 'usage', {})) as { usage: { bytes: number } }).usage.bytes, 0);
  await s.run('t', 'publish', bundle('Incomplete'));
});
test('workers concurrently claim distinct goals and see matching ready candidates', async () => {
  const s = new AssetService();
  await s.run('t', 'publish', { ...bundle('Ancient pine'), status: 'ready' });
  await s.run('t', 'collections', { name: 'Forest', goals: ['pine tree', 'pine branch'] });
  const jobs = (await Promise.all(
    ['a', 'b'].map((workerId) => s.run('t', 'next', { collection: 'Forest' }, { workerId })),
  )) as { goal: string; candidates: { total: number } }[];
  assert.equal(new Set(jobs.map((j) => j.goal)).size, 2);
  assert.ok(jobs.every((j) => j.candidates.total === 1));
});
