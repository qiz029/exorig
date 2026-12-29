import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExoRigApiClient } from '../src/api/client';
import { CheckpointsPanel, type CheckpointsPanelProps } from '../src/components/CheckpointsPanel';
import { I18nProvider } from '../src/i18n/I18nContext';
import type {
  CheckpointCadencePolicy,
  FileLock,
  ProjectCheckpointRecord,
} from '../src/types/exorig';

const DEFAULT_POLICY: CheckpointCadencePolicy = {
  min_interval_hours: 5,
  target_interval_hours: 8,
  updated_at: '2026-12-29T10:00:00Z',
};

const SAMPLE_LOCKS: FileLock[] = [
  {
    lock_id: 'lck-1',
    project_id: 'prj-studio',
    path: 'assets/levels/arena_lighting.json',
    branch: 'main',
    worker_id: 'wrk-gpu-1',
    worker_name: 'render-worker-01',
    task_id: 'tsk-42',
    ttl_seconds: 600,
    expires_at: '9m left',
  },
];

const MILESTONE_NEWEST: ProjectCheckpointRecord = {
  checkpoint_id: 'cp-20261229-02',
  project_id: 'prj-studio',
  title: 'Dynamic lighting pass & 60fps combat showcase verified',
  explanation_md: [
    '## Summary',
    'Completed volumetric fog pass and tuned frame pacing.',
    '- Locked p99 frame time under `11.4ms` across 1440p captures',
    '- Verified **combat AI loop** across 3 boss phases',
  ].join('\n'),
  author_role: 'foreman',
  author_label: 'Cloud Foreman',
  created_at: '2026-12-29T18:00:00Z',
  window_hours: 6.4,
  round_id: 4,
  branch: 'feat/lighting-pass',
  commit_shas: ['a1b2c3d4e5f6', '9f8e7d6c5b4a'],
  task_ids: ['tsk-101', 'tsk-102', 'tsk-103'],
  spend_usd: 12.4,
  artifacts: [
    {
      key: 'projects/prj-studio/checkpoints/cp-02/arena_after.png',
      filename: 'arena_after.png',
      content_type: 'image/png',
      kind: 'image',
      size_bytes: 2_450_000,
      caption: '1440p Arena After Lighting Pass',
      preview_url: 'https://cdn.exorig.test/arena_after.png',
    },
    {
      key: 'projects/prj-studio/checkpoints/cp-02/combat_loop.mp4',
      filename: 'combat_loop.mp4',
      content_type: 'video/mp4',
      kind: 'video',
      size_bytes: 18_200_000,
      caption: '60fps Boss Fight Capture',
      preview_url: 'https://cdn.exorig.test/combat_loop.mp4',
    },
    {
      key: 'projects/prj-studio/checkpoints/cp-02/mech_hero.glb',
      filename: 'mech_hero.glb',
      content_type: 'model/gltf-binary',
      kind: 'model3d',
      size_bytes: 8_400_000,
      caption: 'Hero Mech Rig v2',
      preview_url: 'https://cdn.exorig.test/mech_hero.glb',
    },
    {
      key: 'projects/prj-studio/checkpoints/cp-02/perf_report.json',
      filename: 'perf_report.json',
      content_type: 'application/json',
      kind: 'report',
      size_bytes: 4_096,
      caption: 'Frame Budget Telemetry',
      preview_url: 'https://cdn.exorig.test/perf_report.json',
    },
  ],
};

const MILESTONE_PREVIOUS: ProjectCheckpointRecord = {
  checkpoint_id: 'cp-20261229-01',
  project_id: 'prj-studio',
  title: 'Greybox combat arena & baseline telemetry',
  explanation_md: '### Baseline\n- Established initial greybox arena and baseline capture.',
  author_role: 'owner',
  created_at: '2026-12-29T11:36:00Z',
  window_hours: 5.2,
  round_id: 3,
  branch: 'main',
  commit_shas: ['001122334455'],
  task_ids: ['tsk-099'],
  spend_usd: 8.75,
  promoted_showcase_post_id: 'post-showcase-01',
  artifacts: [
    {
      key: 'projects/prj-studio/checkpoints/cp-01/arena_before.png',
      filename: 'arena_before.png',
      content_type: 'image/png',
      kind: 'image',
      size_bytes: 1_920_000,
      caption: 'Baseline Arena Capture',
      preview_url: 'https://cdn.exorig.test/arena_before.png',
    },
  ],
};

function makeProps(overrides: Partial<CheckpointsPanelProps> = {}): CheckpointsPanelProps {
  return {
    projectId: 'prj-studio',
    projectName: 'Apex Arena',
    checkpoints: [MILESTONE_NEWEST, MILESTONE_PREVIOUS],
    policy: DEFAULT_POLICY,
    hoursSinceLast: 2.5,
    nextAllowedAt: null,
    milestoneDue: false,
    loading: false,
    locks: SAMPLE_LOCKS,
    workerArtifacts: [],
    onCreateCheckpoint: vi.fn(async () => ({ checkpoint: MILESTONE_NEWEST, policy: DEFAULT_POLICY })),
    onPresignAndUpload: vi.fn(async (file: File) => ({
      key: `uploads/${file.name}`,
      filename: file.name,
      content_type: file.type || 'image/png',
      size_bytes: file.size,
      preview_url: `https://cdn.exorig.test/${file.name}`,
    })),
    onAttachArtifacts: vi.fn(async () => MILESTONE_NEWEST),
    onUpdatePolicy: vi.fn(async (patch) => ({
      min_interval_hours: patch.min_interval_hours ?? 5,
      target_interval_hours: patch.target_interval_hours ?? 8,
    })),
    onPromoteToShowcase: vi.fn(async () => ({
      checkpoint: { ...MILESTONE_NEWEST, promoted_showcase_post_id: 'post-99' },
      post: {
        post_id: 'post-99',
        slug: 'lighting-pass',
        title: MILESTONE_NEWEST.title,
        body_markdown: MILESTONE_NEWEST.explanation_md,
        status: 'draft',
        tags: ['milestone'],
      },
      staged_media_count: 3,
    })),
    onDeleteCheckpoint: vi.fn(async () => undefined),
    onRefresh: vi.fn(),
    ...overrides,
  };
}

function mountComponent<P>(Component: React.FC<P>, initialProps: P) {
  const reactInternals = (
    React as unknown as {
      __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE?: { H: unknown };
    }
  ).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  if (!reactInternals) throw new Error('React internals unavailable');

  const stateSlots: unknown[] = [];
  const memoSlots: Array<{ value: unknown; deps?: unknown[] }> = [];
  const effectSlots: Array<{ deps?: unknown[]; cleanup?: () => void }> = [];
  let currentProps = initialProps;
  let lastTree: React.ReactElement | null = null;

  const depsChanged = (prev?: unknown[], next?: unknown[]) => {
    if (!prev || !next || prev.length !== next.length) return true;
    return next.some((v, i) => !Object.is(v, prev[i]));
  };

  const render = (nextProps?: P): React.ReactElement => {
    if (nextProps) currentProps = nextProps;
    let stateIdx = 0;
    let memoIdx = 0;
    let effectIdx = 0;
    const pendingEffects: Array<{ idx: number; fn: () => void | (() => void); deps?: unknown[] }> = [];

    const prevDispatcher = reactInternals.H;
    reactInternals.H = {
      useState: (init: unknown) => {
        const idx = stateIdx++;
        if (!(idx in stateSlots)) {
          stateSlots[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
        }
        const setter = (next: unknown) => {
          stateSlots[idx] =
            typeof next === 'function' ? (next as (prev: unknown) => unknown)(stateSlots[idx]) : next;
        };
        return [stateSlots[idx], setter];
      },
      useMemo: (factory: () => unknown, deps?: unknown[]) => {
        const idx = memoIdx++;
        if (!memoSlots[idx] || depsChanged(memoSlots[idx].deps, deps)) {
          memoSlots[idx] = { value: factory(), deps };
        }
        return memoSlots[idx].value;
      },
      useCallback: (fn: unknown, deps?: unknown[]) => {
        const idx = memoIdx++;
        if (!memoSlots[idx] || depsChanged(memoSlots[idx].deps, deps)) {
          memoSlots[idx] = { value: fn, deps };
        }
        return memoSlots[idx].value;
      },
      useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
        const idx = effectIdx++;
        if (!effectSlots[idx] || depsChanged(effectSlots[idx].deps, deps)) {
          pendingEffects.push({ idx, fn, deps });
        }
      },
      useRef: (init: unknown) => {
        const idx = stateIdx++;
        if (!(idx in stateSlots)) {
          stateSlots[idx] = { current: init };
        }
        return stateSlots[idx];
      },
      useContext: () => undefined,
    };

    try {
      lastTree = Component(currentProps) as React.ReactElement;
    } finally {
      reactInternals.H = prevDispatcher;
    }

    for (const eff of pendingEffects) {
      effectSlots[eff.idx]?.cleanup?.();
      const cleanup = eff.fn();
      effectSlots[eff.idx] = {
        deps: eff.deps,
        cleanup: typeof cleanup === 'function' ? cleanup : undefined,
      };
    }
    return lastTree!;
  };

  const unmount = () => {
    for (const slot of effectSlots) {
      slot?.cleanup?.();
    }
  };

  return { render, unmount };
}

function findElements(
  node: React.ReactNode,
  predicate: (el: React.ReactElement<Record<string, unknown>>) => boolean,
): Array<React.ReactElement<Record<string, unknown>>> {
  const results: Array<React.ReactElement<Record<string, unknown>>> = [];
  const walk = (n: React.ReactNode) => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) {
      n.forEach(walk);
      return;
    }
    if (React.isValidElement<Record<string, unknown>>(n)) {
      if (predicate(n)) results.push(n);
      walk(n.props.children as React.ReactNode);
    }
  };
  walk(node);
  return results;
}

describe('Wave 39 — Bilingual Project Milestone Checkpoints UI', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders bilingual EN & ZH milestone timeline with image, video, 3D, report artifacts and formatted markdown explanation', () => {
    const enHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <CheckpointsPanel {...makeProps()} />
      </I18nProvider>,
    );

    // EN Header, cadence policy, cooldown pill, CTA
    expect(enHtml).toContain('Project Milestones &amp; Checkpoints');
    expect(enHtml).toContain('Min 5h · Target 8h');
    expect(enHtml).toContain('Next milestone in 2.5h');
    expect(enHtml).toContain('Record Milestone');

    // Active file lock strip
    expect(enHtml).toContain('Active Exclusive File Locks (1)');
    expect(enHtml).toContain('assets/levels/arena_lighting.json');

    // Metadata chips & formatted markdown explanation (headings, list, inline code, bold)
    expect(enHtml).toContain('Dynamic lighting pass &amp; 60fps combat showcase verified');
    expect(enHtml).toContain('Cloud Foreman');
    expect(enHtml).toContain('6.4h window');
    expect(enHtml).toContain('Round 4');
    expect(enHtml).toContain('3 tasks');
    expect(enHtml).toContain('a1b2c3d');
    expect(enHtml).toContain('12.40');
    expect(enHtml).toContain('<code');
    expect(enHtml).toContain('11.4ms');
    expect(enHtml).toContain('<strong');
    expect(enHtml).toContain('combat AI loop');

    // All 4 bound artifact types rendered
    expect(enHtml).toContain('arena_after.png');
    expect(enHtml).toContain('combat_loop.mp4');
    expect(enHtml).toContain('mech_hero.glb');
    expect(enHtml).toContain('perf_report.json');
    expect(enHtml).toContain('data-testid="milestone-video-card-projects/prj-studio/checkpoints/cp-02/combat_loop.mp4"');
    expect(enHtml).toContain('data-testid="milestone-3d-card-projects/prj-studio/checkpoints/cp-02/mech_hero.glb"');
    expect(enHtml).toContain('data-testid="milestone-report-card-projects/prj-studio/checkpoints/cp-02/perf_report.json"');

    // Compare w/ Previous available on newest milestone (since previous milestone has an image), NOT on oldest
    expect(enHtml).toContain('data-testid="compare-prev-btn-cp-20261229-02"');
    expect(enHtml).toContain('Compare w/ Previous');
    expect(enHtml).not.toContain('data-testid="compare-prev-btn-cp-20261229-01"');

    // Promote to Showcase Draft button on unpromoted milestone vs Draft in Showcase badge on promoted milestone
    expect(enHtml).toContain('data-testid="promote-showcase-btn-cp-20261229-02"');
    expect(enHtml).toContain('Promote to Showcase Draft');
    expect(enHtml).toContain('data-testid="promoted-showcase-badge-cp-20261229-01"');
    expect(enHtml).toContain('Draft in Showcase');

    // Strictly ZERO <input type="number">
    expect(enHtml).not.toContain('type="number"');

    // Simplified Chinese (ZH) rendering
    const zhHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="zh">
        <CheckpointsPanel {...makeProps()} />
      </I18nProvider>,
    );
    expect(zhHtml).toContain('项目里程碑与检查点');
    expect(zhHtml).toContain('最小间隔 5 小时 · 目标 8 小时');
    expect(zhHtml).toContain('距下次里程碑还剩 2.5 小时');
    expect(zhHtml).toContain('记录里程碑');
    expect(zhHtml).toContain('与上一里程碑对比');
    expect(zhHtml).toContain('转存为展示页草稿');
    expect(zhHtml).toContain('已转存为展示页草稿');
    expect(zhHtml).toContain('追加产物');
    expect(zhHtml).not.toContain('type="number"');
  });

  it('displays Milestone due status and Ready for first milestone empty state cleanly', () => {
    const dueHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <CheckpointsPanel {...makeProps({ hoursSinceLast: 9.2, milestoneDue: true })} />
      </I18nProvider>,
    );
    expect(dueHtml).toContain('Milestone due · 9.2h since last');

    const emptyHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <CheckpointsPanel
          {...makeProps({
            checkpoints: [],
            locks: [],
            hoursSinceLast: null,
            milestoneDue: false,
          })}
        />
      </I18nProvider>,
    );
    expect(emptyHtml).toContain('Ready for first milestone');
    expect(emptyHtml).toContain('No project milestones recorded yet');
    expect(emptyHtml).not.toContain('type="number"');
  });

  it('uses preset pills in Cadence popover and shows cooldown force checkbox in Record modal with ZERO <input type="number">', () => {
    const onUpdatePolicy = vi.fn(async (patch) => ({
      min_interval_hours: patch.min_interval_hours ?? 5,
      target_interval_hours: patch.target_interval_hours ?? 8,
    }));
    const mounted = mountComponent(CheckpointsPanel, makeProps({ onUpdatePolicy }));

    let tree = mounted.render();

    // Open Cadence popover
    const cadenceBtn = findElements(
      tree,
      (el) => el.type === 'button' && el.props['data-testid'] === 'cadence-settings-btn',
    )[0];
    expect(cadenceBtn).toBeDefined();
    (cadenceBtn.props.onClick as () => void)();
    tree = mounted.render();

    const popover = findElements(
      tree,
      (el) => el.props['data-testid'] === 'cadence-settings-popover',
    )[0];
    expect(popover).toBeDefined();

    // Verify ZERO <input type="number"> inside popover
    const numberInputs = findElements(
      tree,
      (el) => el.type === 'input' && el.props.type === 'number',
    );
    expect(numberInputs).toHaveLength(0);

    // Click 6h min & 10h target preset pills and save
    const min6Btn = findElements(
      tree,
      (el) => el.props['data-testid'] === 'cadence-min-6h',
    )[0];
    const target10Btn = findElements(
      tree,
      (el) => el.props['data-testid'] === 'cadence-target-10h',
    )[0];
    expect(min6Btn).toBeDefined();
    expect(target10Btn).toBeDefined();
    (min6Btn.props.onClick as () => void)();
    tree = mounted.render();
    (target10Btn.props.onClick as () => void)();
    tree = mounted.render();

    const saveBtn = findElements(
      tree,
      (el) => el.props['data-testid'] === 'cadence-save-btn',
    )[0];
    (saveBtn.props.onClick as () => void)();
    expect(onUpdatePolicy).toHaveBeenCalledWith({
      min_interval_hours: 6,
      target_interval_hours: 10,
    });

    // Open Record Milestone modal and verify cooldown warning + force checkbox + ZERO number inputs
    const recordBtn = findElements(
      tree,
      (el) => el.props['data-testid'] === 'record-milestone-btn',
    )[0];
    (recordBtn.props.onClick as () => void)();
    tree = mounted.render();

    const modal = findElements(
      tree,
      (el) => el.props['data-testid'] === 'record-milestone-modal',
    )[0];
    expect(modal).toBeDefined();

    const cooldownBanner = findElements(
      tree,
      (el) => el.props['data-testid'] === 'cooldown-warning-banner',
    )[0];
    expect(cooldownBanner).toBeDefined();

    const forceCheckbox = findElements(
      tree,
      (el) => el.props['data-testid'] === 'force-create-checkbox',
    )[0];
    expect(forceCheckbox).toBeDefined();

    const numberInputsInModal = findElements(
      tree,
      (el) => el.type === 'input' && el.props.type === 'number',
    );
    expect(numberInputsInModal).toHaveLength(0);

    // Clicking Compare w/ Previous opens ImageCompareModal
    const compareBtn = findElements(
      tree,
      (el) => el.props['data-testid'] === 'compare-prev-btn-cp-20261229-02',
    )[0];
    expect(compareBtn).toBeDefined();
    (compareBtn.props.onClick as () => void)();
    tree = mounted.render();

    const compareModals = findElements(
      tree,
      (el) => typeof el.type === 'function' && el.props.before && el.props.after,
    );
    expect(compareModals.length).toBeGreaterThan(0);

    mounted.unmount();
  });

  it('calls all locked Wave 39 HTTP checkpoint endpoints from ExoRigApiClient', async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push({ url, method, body: typeof init?.body === 'string' ? init.body : undefined });

      if (url.startsWith('https://s3.exorig.test/upload')) {
        return new Response(null, { status: 200 });
      }
      if (url.endsWith('/checkpoints') && method === 'GET') {
        return new Response(
          JSON.stringify({
            project_id: 'prj-studio',
            checkpoints: [MILESTONE_NEWEST],
            policy: DEFAULT_POLICY,
            hours_since_last: 3.1,
            next_allowed_at: '2026-12-29T23:00:00Z',
            milestone_due: false,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/checkpoints') && method === 'POST') {
        return new Response(
          JSON.stringify({ checkpoint: MILESTONE_NEWEST, policy: DEFAULT_POLICY }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/checkpoints/presign') && method === 'POST') {
        return new Response(
          JSON.stringify({
            key: 'projects/prj-studio/checkpoints/uploads/shot.png',
            filename: 'shot.png',
            content_type: 'image/png',
            upload_url: 'https://s3.exorig.test/upload?sig=1',
            expires_in_seconds: 900,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/artifacts') && method === 'POST') {
        return new Response(JSON.stringify({ checkpoint: MILESTONE_NEWEST }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('/checkpoints/policy') && method === 'PATCH') {
        return new Response(
          JSON.stringify({ policy: { min_interval_hours: 6, target_interval_hours: 10 } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/promote-showcase') && method === 'POST') {
        return new Response(
          JSON.stringify({
            checkpoint: { ...MILESTONE_NEWEST, promoted_showcase_post_id: 'post-42' },
            post: {
              post_id: 'post-42',
              slug: 'lighting-pass',
              title: MILESTONE_NEWEST.title,
              body_markdown: MILESTONE_NEWEST.explanation_md,
              status: 'draft',
              tags: ['milestone'],
            },
            staged_media_count: 3,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (method === 'DELETE') {
        return new Response(
          JSON.stringify({ deleted: true, checkpoint_id: 'cp-20261229-02' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 200 });
    });

    vi.stubGlobal('fetch', fetchMock);

    const client = new ExoRigApiClient({
      baseUrl: 'https://api.exorig.test',
      accessToken: 'tok-test',
      tenantId: 'ten-1',
    });

    const listed = await client.listProjectCheckpoints('prj-studio');
    expect(listed.project_id).toBe('prj-studio');
    expect(listed.checkpoints).toHaveLength(1);
    expect(listed.policy.min_interval_hours).toBe(5);
    expect(listed.hours_since_last).toBe(3.1);

    const created = await client.createProjectCheckpoint('prj-studio', {
      title: 'Lighting pass',
      explanation_md: 'Done',
      force: true,
    });
    expect(created.checkpoint.checkpoint_id).toBe('cp-20261229-02');

    const presigned = await client.presignCheckpointArtifact('prj-studio', {
      filename: 'shot.png',
      content_type: 'image/png',
    });
    expect(presigned.upload_url).toBe('https://s3.exorig.test/upload?sig=1');
    await client.uploadCheckpointArtifactToS3(
      presigned.upload_url,
      new Blob(['img'], { type: 'image/png' }),
      presigned.content_type,
    );

    const attached = await client.attachCheckpointArtifacts('prj-studio', 'cp-20261229-02', [
      { key: presigned.key, filename: 'shot.png', content_type: 'image/png' },
    ]);
    expect(attached.checkpoint.checkpoint_id).toBe('cp-20261229-02');

    const policyRes = await client.updateCheckpointPolicy('prj-studio', {
      min_interval_hours: 6,
      target_interval_hours: 10,
    });
    expect(policyRes.policy.min_interval_hours).toBe(6);

    const promoted = await client.promoteCheckpointToShowcase('prj-studio', 'cp-20261229-02');
    expect(promoted.staged_media_count).toBe(3);
    expect(promoted.post.status).toBe('draft');

    const deleted = await client.deleteProjectCheckpoint('prj-studio', 'cp-20261229-02');
    expect(deleted).toEqual({ deleted: true, checkpoint_id: 'cp-20261229-02' });

    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'GET https://api.exorig.test/api/v1/projects/prj-studio/checkpoints',
      'POST https://api.exorig.test/api/v1/projects/prj-studio/checkpoints',
      'POST https://api.exorig.test/api/v1/projects/prj-studio/checkpoints/presign',
      'PUT https://s3.exorig.test/upload?sig=1',
      'POST https://api.exorig.test/api/v1/projects/prj-studio/checkpoints/cp-20261229-02/artifacts',
      'PATCH https://api.exorig.test/api/v1/projects/prj-studio/checkpoints/policy',
      'POST https://api.exorig.test/api/v1/projects/prj-studio/checkpoints/cp-20261229-02/promote-showcase',
      'DELETE https://api.exorig.test/api/v1/projects/prj-studio/checkpoints/cp-20261229-02',
    ]);
  });
});
