import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ControlPlaneServer,
  CoordinatorEngine,
  Hs256JwtVerifier,
  signHs256Jwt,
} from '../src/coordinator/index.js';
import { InMemorySnapshotIndexStore } from '../src/snapshot/index.js';
import { MockMachineProvider } from '../src/machines/index.js';
import {
  buildShowcaseMediaPrefix,
  DynamoDbShowcaseStore,
  InMemoryShowcaseStore,
  ShowcaseService,
  type ShowcaseDesign,
} from '../src/showcase/index.js';

const design: ShowcaseDesign = {
  version: 1,
  palette: 'forest',
  accent: '#ffb980',
  texture: 'stars',
  font: 'serif',
  hero: 'wide',
  gallery: 'mosaic',
  backdrop: 'project',
  focal_y: 56,
  corners: 'soft',
  motion: 'smooth',
  sections: ['spotlight', 'updates', 'projects', 'links'],
  titles: { projects: 'Selected', about: 'Hidden title' },
  headline: 'Welcome',
  about: 'Private bio',
  action_label: 'Explore',
  featured_project_id: 'id_one',
  project_order: ['id_two', 'id_one'],
  links: [{ label: 'Forum', url: 'https://example.org/path' }],
};

test('design drafts are private, revisioned and publish separately from profile & projects', async () => {
  const service = new ShowcaseService();
  await service.updateProfile('user-a', { handle: 'my-studio', display_name: 'A Studio' });
  await service.updateProfile('user-b', { handle: 'other-studio', display_name: 'B Studio' });
  for (const slug of ['one', 'two', 'internal']) {
    await service.upsertProjectShowcase('user-a', 'id_' + slug, {
      slug,
      title: slug,
      published: slug !== 'internal',
    });
    await service.createPost('user-a', 'id_' + slug, {
      title: 'Story ' + slug,
      body_markdown: 'Content',
      status: 'published',
    });
  }
  await service.createPost('user-a', 'id_one', {
    title: 'Private article',
    body_markdown: 'Hidden',
    status: 'draft',
  });
  const read = () => service.getPublicSite('my-studio');
  const draft = await service.updateDesign('user-a', { revision: 0, action: 'draft', design });
  assert.equal(draft.revision, 1);
  assert.equal((await read()).profile.design, undefined);
  assert.equal((await service.getPublicProject('my-studio', 'one')).profile.design, undefined);
  const live = await service.updateDesign('user-a', { revision: 1, action: 'publish', design });
  assert.equal(live.draft, undefined);
  const s = await read();
  assert.equal(s.profile.design?.headline, 'Welcome');
  assert.equal(s.featured_slug, 'one');
  assert.deepEqual(
    s.projects.map((p) => p.slug),
    ['two', 'one'],
  );
  assert.equal(s.updates?.length, 2);
  assert.doesNotMatch(
    JSON.stringify(s),
    /id_one|id_two|internal|Private|Hidden|design_state|project_order/,
  );
  assert.equal((await service.getPublicSite('other-studio')).profile.design, undefined);
  await service.updateDesign('user-a', {
    revision: 2,
    action: 'draft',
    design: { ...design, headline: 'Secret' },
  });
  assert.equal((await read()).profile.design?.headline, 'Welcome');
  await service.updateProfile('user-a', { bio: 'New bio' });
  assert.equal(
    (await service.getOrCreateProfileForTenant('user-a')).design_state?.draft?.headline,
    'Secret',
  );
  assert.doesNotMatch(JSON.stringify(await service.getPublicProject('my-studio', 'one')), /Secret/);
  await service.upsertProjectShowcase('user-a', 'id_one', { slug: 'renamed' });
  assert.equal((await read()).featured_slug, 'renamed');
  await service.upsertProjectShowcase('user-a', 'id_one', { published: false });
  assert.equal((await read()).featured_slug, undefined);
  assert.equal((await read()).updates?.length, 1);
  await assert.rejects(service.updateDesign('user-a', { revision: 2, action: 'classic' }), {
    statusCode: 409,
  });
  const kept = await service.updateDesign('user-a', { revision: 3, action: 'discard' });
  assert.equal(kept.draft, undefined);
  assert.equal(kept.live?.headline, 'Welcome');
  await service.updateDesign('user-a', { revision: 4, action: 'classic' });
  assert.equal((await read()).profile.design, undefined);
  assert.equal((await read()).updates, undefined);
  assert.equal((await read()).profile.bio, 'New bio');
});

test('validated input only, and hidden sections are stripped before public reads', async () => {
  const service = new ShowcaseService();
  await service.updateProfile('ten', { handle: 'tenant-design' });
  const publish = (data: unknown) =>
    service.updateDesign('ten', { action: 'publish', revision: 0, design: data });
  for (const invalid of [
    { sections: [] },
    { focal_x: -1 },
    { wallpaper: 'http://example.test' },
    { background_color: 'url(https://invalid.example)' },
    { background_color: '#1234' },
    { hero_image: { url: 'https://invalid.example' } },
    { wallpaper_image: { project_id: 'project', media_id: 3 } },
    { artwork_order: new Array(13).fill({ project_id: 'p', media_id: 'm' }) },
    {
      artwork_order: [
        { project_id: 'p', media_id: 'm' },
        { project_id: 'p', media_id: 'm' },
      ],
    },
    { artwork_order: [{ project_id: 'p', media_id: '' }] },
    { sections: ['bogus'] },
    { sections: ['projects', 'projects'] },
    { accent: 'red' },
    { accent: '#09abcd;' },
    { headline: 'x'.repeat(101) },
    { project_order: ['id', 'id'] },
    { font: 'unknown' },
    { palette: 'other' },
    { focal_y: 101 },
    { links: [{ label: 'link', url: 'javascript:void(0)' }] },
    { links: [{ label: 'link', url: 'https://user@invalid.example' }] },
    { links: Array(7).fill(design.links![0]) },
    { titles: { updates: ['abc'] } },
  ])
    await assert.rejects(publish({ ...design, ...invalid }), { statusCode: 400 });
  const state = await publish({ ...design, sections: ['projects'], arbitrary_markup: 'ignored' });
  assert.doesNotMatch(JSON.stringify(state), /arbitrary_markup/);
  const site = await service.getPublicSite('tenant-design');
  assert.doesNotMatch(JSON.stringify(site), /Welcome|Forum|Private bio|Hidden title|id_one/);
});

test('concurrent design writes have a single winner', async () => {
  const service = new ShowcaseService({ store: new InMemoryShowcaseStore() });
  await service.updateProfile('ten', { handle: 'concurrent-site' });
  const results = await Promise.allSettled(
    ['first', 'second'].map((headline) =>
      service.updateDesign('ten', {
        action: 'publish',
        revision: 0,
        design: { ...design, headline },
      }),
    ),
  );
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(results.find((r) => r.status === 'rejected')?.reason.statusCode, 409);
});

test('DynamoDB stores design along with the profile and protects concurrent changes', async () => {
  let item: Record<string, unknown> | undefined;
  const store = new DynamoDbShowcaseStore({
    tableName: 'tenants',
    region: 'us-east-2',
    docClient: {
      send: async ({ input }: { input: Record<string, unknown> }) => {
        if (input.Item) {
          if (
            item &&
            (input.ExpressionAttributeValues as Record<string, unknown>)[':previous'] !==
              item.updated_at
          )
            throw Object.assign(new Error('Conflict'), { name: 'ConditionalCheckFailedException' });
          item = structuredClone(input.Item as Record<string, unknown>);
          return {};
        }
        assert.equal(input.ConsistentRead, true);
        return { Item: item };
      },
    } as never,
  });
  const profile = {
    tenant_id: 'sample',
    handle: 'page',
    display_name: 'Sample',
    created_at: '1',
    updated_at: '1',
  };
  await store.putProfile(profile);
  await store.putProfile(
    { ...profile, updated_at: '2', design_state: { revision: 1, draft: design } },
    profile,
  );
  assert.deepEqual((await store.getProfile('sample'))?.design_state?.draft, design);
  await assert.rejects(store.putProfile(profile, profile), { statusCode: 409 });
});

test('only the owner API can change the site design, never the worker API', async () => {
  const secret = 'fixture-key-32-characters-just-for-local-testing';
  const coordinator = new CoordinatorEngine({
    machineProvider: new MockMachineProvider(),
    snapshotStore: new InMemorySnapshotIndexStore(),
    costMeterIntervalMs: 0,
  });
  coordinator.resolveBoardToken = () => ({
    tenantId: 'acme',
    workerId: 'worker',
    projectId: 'id_one',
    role: 'worker',
  });
  const server = new ControlPlaneServer({ coordinator, jwtVerifier: new Hs256JwtVerifier(secret) });
  const { url } = await server.listen(0, '127.0.0.1');
  const token = (role: string) => signHs256Jwt({ sub: 'person', tenant_id: 'acme', role }, secret);
  const call = (jwt: string) =>
    fetch(url + '/api/v1/showcase/design', {
      method: 'PUT',
      headers: { Authorization: 'Bearer ' + jwt, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'publish', revision: 0, design }),
    });
  try {
    assert.equal((await call('exb_worker')).status, 403);
    assert.equal((await call(token('member'))).status, 403);
    assert.equal((await call(token('owner'))).status, 200);
    assert.equal((await call(token('owner'))).status, 409);
  } finally {
    await server.close();
  }
});

test('an artwork wall only resolves selected, published images belonging to the current tenant', async () => {
  const store = new InMemoryShowcaseStore();
  const service = new ShowcaseService({ store });
  await service.updateProfile('alpha', { handle: 'the-gallery' });
  const artwork_order = [];
  for (const [tenant, project_id, media_id] of [
    ['alpha', 'p1', 'trees'],
    ['alpha', 'p1', 'private-image'],
    ['alpha', 'p2', 'sky'],
    ['alpha', 'p3', 'unreleased'],
    ['beta', 'p2', 'another-tenant'],
    ['alpha', 'p1', 'movie'],
  ]) {
    await service.upsertProjectShowcase(tenant, project_id, {
      slug: 'public-' + project_id,
      title: project_id,
      published: project_id !== 'p3',
    });
    const kind = media_id === 'movie' ? 'video' : 'image';
    await service.registerMedia(tenant, project_id, {
      media_id,
      kind,
      s3_key: buildShowcaseMediaPrefix(tenant, project_id) + media_id + '.webp',
      title: media_id,
      caption: 'Image: ' + media_id,
      status: media_id === 'private-image' ? 'draft' : 'published',
    });
    artwork_order.unshift({ project_id, media_id });
  }
  const wall = {
    ...design,
    sections: ['artworks'],
    artwork_order,
    wallpaper: 'banner',
    focal_x: 0,
  };
  await service.updateDesign('alpha', { action: 'publish', revision: 0, design: wall });
  const read = () => service.getPublicSite('the-gallery');
  const site = await read();
  assert.deepEqual(
    site.artworks?.map((a) => a.title),
    ['sky', 'trees'],
  );
  assert.deepEqual(
    site.artworks?.map((a) => a.project_slug),
    ['public-p2', 'public-p1'],
  );
  assert.equal(site.profile.design?.wallpaper, 'banner');
  assert.equal(site.profile.design?.focal_x, 0);
  assert.doesNotMatch(
    JSON.stringify(site),
    /artwork_order|private-image|another-tenant|unreleased|movie/,
  );
  assert.doesNotMatch(
    JSON.stringify((await store.getProfile('alpha'))?.design_state),
    /mock-showcase-s3|s3_key/,
  );
  const studio = {
    ...wall,
    sections: ['spotlight', 'artworks'],
    backdrop: 'image',
    wallpaper: 'image',
    background_color: '#ABcdef',
    hero_image: { project_id: 'p2', media_id: 'sky' },
    wallpaper_image: { project_id: 'p1', media_id: 'trees' },
  };
  await service.updateDesign('alpha', { action: 'publish', revision: 1, design: studio });
  const custom = (await read()).profile;
  assert.equal(custom.design?.background_color, '#abcdef');
  assert.match(custom.hero_image_url!, /sky/);
  assert.match(custom.wallpaper_image_url!, /trees/);
  assert.doesNotMatch(
    JSON.stringify(custom.design),
    /project_id|media_id|hero_image|wallpaper_image/,
  );
  assert.equal(
    (await service.getPublicProject('the-gallery', 'public-p1')).profile.wallpaper_image_url,
    custom.wallpaper_image_url,
  );
  await service.updateMediaStatus('alpha', 'p1', 'trees', { status: 'draft' });
  assert.equal((await read()).profile.wallpaper_image_url, undefined);
  assert.deepEqual(
    (await read()).artworks?.map((a) => a.title),
    ['sky'],
  );
  await service.upsertProjectShowcase('alpha', 'p2', { published: false });
  assert.equal((await read()).artworks, undefined);
  assert.equal((await read()).profile.hero_image_url, undefined);
  await service.updateDesign('alpha', {
    action: 'publish',
    revision: 2,
    design: {
      ...studio,
      sections: ['projects'],
      wallpaper_image: { project_id: 'p2', media_id: 'another-tenant' },
    },
  });
  await service.upsertProjectShowcase('alpha', 'p2', { published: true });
  const hidden = await read();
  assert.equal(hidden.artworks, undefined);
  assert.equal(hidden.profile.hero_image_url, undefined);
  assert.equal(hidden.profile.wallpaper_image_url, undefined);
});

test('profile initialization and handle changes cannot overwrite design edits or orphan a new handle', async () => {
  const store = new InMemoryShowcaseStore();
  const service = new ShowcaseService({ store });
  const [one, two] = await Promise.all([
    service.getOrCreateProfileForTenant('studio', 'morning'),
    service.getOrCreateProfileForTenant('studio', 'afternoon'),
  ]);
  assert.equal(one.handle, two.handle);
  assert.equal(await store.getTenantIdByHandle(one.handle), 'studio');
  await service.updateDesign('studio', { action: 'draft', revision: 0, design });
  await assert.rejects(store.putProfile({ ...one, handle: 'abandoned' }, one), { statusCode: 409 });
  await assert.rejects(store.putProfile({ ...one, handle: 'abandoned' }, null), {
    statusCode: 409,
  });
  await assert.rejects(
    service.updateProfile('studio', { handle: 'reserved-url', display_name: '  ' }),
    { statusCode: 400 },
  );
  assert.equal(await store.getTenantIdByHandle('abandoned'), undefined);
  assert.equal(await store.getTenantIdByHandle('reserved-url'), undefined);
  const renamed = await service.updateProfile('studio', { handle: 'our-home' });
  assert.equal(await store.getTenantIdByHandle(one.handle), undefined);
  assert.equal(await store.getTenantIdByHandle(renamed.handle), 'studio');
  assert.equal(renamed.design_state?.draft?.headline, design.headline);
});

test('DynamoDB combines profile version check, handle claim, and release on rename', async () => {
  const profile = {
    tenant_id: 'one',
    handle: 'original',
    display_name: 'Example',
    created_at: '1',
    updated_at: '1',
  };
  let inputs: Record<string, unknown>[] = [];
  let conflict = false;
  const store = new DynamoDbShowcaseStore({
    tableName: 'tenants',
    region: 'us-east-2',
    docClient: {
      async send({ input }: { input: { TransactItems: Record<string, unknown>[] } }) {
        inputs = input.TransactItems;
        if (conflict)
          throw Object.assign(new Error('taken'), {
            name: 'TransactionCanceledException',
            CancellationReasons: [{ Code: 'None' }, { Code: 'ConditionalCheckFailed' }],
          });
      },
    } as never,
  });
  await store.putProfile(profile, null);
  assert.equal(inputs.length, 2);
  assert.match(JSON.stringify(inputs[0]), /attribute_not_exists/);
  const update = { ...profile, handle: 'next', updated_at: '2' };
  await store.putProfile(update, profile);
  assert.equal(inputs.length, 3);
  assert.match(JSON.stringify(inputs[0]), /updated_at = :previous/);
  assert.match(JSON.stringify(inputs[1]), /SHOWCASE_HANDLE#next/);
  assert.match(JSON.stringify(inputs[2]), /SHOWCASE_HANDLE#original/);
  conflict = true;
  await assert.rejects(store.putProfile(update, profile), {
    statusCode: 409,
    code: 'handle_taken',
  });
});
