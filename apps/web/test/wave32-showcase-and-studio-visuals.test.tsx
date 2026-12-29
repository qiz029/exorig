import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { PublicShowcaseApp } from '../src/components/PublicShowcaseApp';
import { ShowcaseManagerPanel } from '../src/components/ShowcaseManagerPanel';
import { WorkersGridPanel } from '../src/components/WorkersGridPanel';
import type {
  PublicProjectDetailResponse,
  PublicSiteResponse,
  ShowcaseOverviewResponse,
  WorkerRecord,
} from '../src/types/exorig';
import { resolvePublicShowcaseRoute } from '../src/utils/hostRouting';

function mountComponent<P>(Component: React.FC<P>, initialProps: P) {
  const reactInternals = (
    React as unknown as {
      __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE?: { H: unknown };
    }
  ).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  if (!reactInternals) throw new Error('React internals unavailable');

  const stateSlots: unknown[] = [];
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
    };

    try {
      lastTree = Component(currentProps) as React.ReactElement;
    } finally {
      reactInternals.H = prevDispatcher;
    }

    for (const eff of pendingEffects) {
      effectSlots[eff.idx]?.cleanup?.();
      const cleanup = eff.fn();
      effectSlots[eff.idx] = { deps: eff.deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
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

function textContentOf(node: React.ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textContentOf).join('');
  if (React.isValidElement<Record<string, unknown>>(node)) {
    return textContentOf(node.props.children as React.ReactNode);
  }
  return '';
}

describe('Wave 32 — Per-Tenant Public Showcase & Graphical Studio Machine Fleet', () => {
  it('resolves subdomain & preview showcase hosts while keeping reserved hosts on the Console', () => {
    expect(resolvePublicShowcaseRoute('alice.exorig.dev', '/')).toEqual({
      mode: 'showcase',
      handle: 'alice',
      basePath: '',
    });
    expect(resolvePublicShowcaseRoute('alice.exorig.dev', '/synth-studio')).toEqual({
      mode: 'showcase',
      handle: 'alice',
      slug: 'synth-studio',
      basePath: '',
    });
    expect(resolvePublicShowcaseRoute('localhost', '/u/alice/synth-studio')).toEqual({
      mode: 'showcase',
      handle: 'alice',
      slug: 'synth-studio',
      basePath: '/u/alice',
    });

    // Reserved hosts MUST NOT enter Public Showcase mode
    expect(resolvePublicShowcaseRoute('app.exorig.dev', '/')).toBeNull();
    expect(resolvePublicShowcaseRoute('api.exorig.dev', '/')).toBeNull();
    expect(resolvePublicShowcaseRoute('auth.exorig.dev', '/')).toBeNull();
    expect(resolvePublicShowcaseRoute('docs.exorig.dev', '/')).toBeNull();
    expect(resolvePublicShowcaseRoute('www.exorig.dev', '/')).toBeNull();
    expect(resolvePublicShowcaseRoute('localhost', '/u/admin')).toBeNull();
  });

  it('renders PublicShowcaseApp Album Grid and interactive Project Detail gallery + Downloads', async () => {
    const siteData: PublicSiteResponse = {
      profile: {
        handle: 'alice',
        display_name: 'Alice Labs',
        bio: 'Building real-time creative tools.',
        website_url: 'https://alice.example.com',
        public_url: 'https://alice.exorig.dev',
      },
      projects: [
        {
          slug: 'synth-studio',
          title: 'Synth Studio',
          tagline: 'Cross-platform shader and audio workbench',
          tags: ['desktop', '3d'],
          cover_url: 'https://cdn.example.com/cover.png',
          platforms: ['macos', 'windows'],
          latest_version: '1.2.0',
          media_count: 2,
          release_count: 1,
        },
      ],
    };

    const detailData: PublicProjectDetailResponse = {
      profile: siteData.profile,
      project: {
        slug: 'synth-studio',
        title: 'Synth Studio',
        tagline: 'Cross-platform shader and audio workbench',
        description_markdown: 'Fast native client with GPU preview.',
        tags: ['desktop', '3d'],
        cover_media_id: 'med-1',
        media: [
          {
            media_id: 'med-1',
            kind: 'image',
            title: 'Hero View',
            url: 'https://cdn.example.com/cover.png',
            content_type: 'image/png',
            size_bytes: 120000,
            order: 0,
          },
          {
            media_id: 'med-2',
            kind: 'video',
            title: 'Demo Reel',
            url: 'https://cdn.example.com/demo.mp4',
            content_type: 'video/mp4',
            size_bytes: 2400000,
            order: 1,
          },
        ],
        releases: [
          {
            release_id: 'rel-mac',
            version: '1.2.0',
            platform: 'macos',
            label: 'Apple Silicon',
            filename: 'SynthStudio-1.2.0-arm64.dmg',
            download_url: 'https://api.exorig.dev/api/v1/public/sites/alice/projects/synth-studio/downloads/rel-mac',
            content_type: 'application/octet-stream',
            size_bytes: 48 * 1024 * 1024,
            release_notes: 'Added live waveform inspector.',
            download_count: 19,
          },
        ],
      },
    };

    const onFetchSite = vi.fn().mockResolvedValue(siteData);
    const onFetchProject = vi.fn().mockResolvedValue(detailData);

    const harness = mountComponent(PublicShowcaseApp, {
      handle: 'alice',
      onFetchSite,
      onFetchProject,
    });

    harness.render();
    await new Promise((r) => setTimeout(r, 10));
    let tree = harness.render();
    const albumHtml = renderToStaticMarkup(tree);
    expect(albumHtml).toContain('Alice Labs');
    expect(albumHtml).toContain('@alice');
    expect(albumHtml).toContain('Synth Studio');
    expect(albumHtml).toContain('macOS');
    expect(albumHtml).toContain('Windows');
    expect(albumHtml).toContain('v1.2.0');
    expect(albumHtml).toContain('Powered by ExoRig');

    // Click album card -> loads Project Detail with gallery + downloads
    const cardBtn = findElements(
      tree,
      (el) => el.type === 'button' && el.props['data-testid'] === 'public-album-card-synth-studio',
    )[0];
    expect(cardBtn).toBeDefined();
    (cardBtn.props.onClick as () => void)();
    harness.render();
    await new Promise((r) => setTimeout(r, 10));
    tree = harness.render();

    const detailHtml = renderToStaticMarkup(tree);
    expect(detailHtml).toContain('Fast native client with GPU preview.');
    expect(detailHtml).toContain('SynthStudio-1.2.0-arm64.dmg');
    expect(detailHtml).toContain('19 downloads');
    const dlLink = findElements(
      tree,
      (el) => el.type === 'a' && el.props['data-testid'] === 'public-download-link-rel-mac',
    )[0];
    expect(dlLink).toBeDefined();
    expect(dlLink.props.href).toBe(
      'https://api.exorig.dev/api/v1/public/sites/alice/projects/synth-studio/downloads/rel-mac',
    );
    harness.unmount();
  });

  it('supports ShowcaseManagerPanel profile editing, inline error feedback, and publish toggle', async () => {
    const overview: ShowcaseOverviewResponse = {
      profile: {
        handle: 'alice',
        display_name: 'Alice Labs',
        bio: 'Initial bio',
        public_url: 'https://alice.exorig.dev',
      },
      public_url: 'https://alice.exorig.dev',
      projects: [
        {
          project_id: 'prj-1',
          slug: 'synth-studio',
          published: false,
          title: 'Synth Studio',
          tagline: 'Workbench',
          tags: ['cli'],
          media: [],
          releases: [],
        },
      ],
    };

    const onUpdateProfile = vi.fn().mockRejectedValueOnce(new Error('handle_taken: already claimed'));
    const onSaveProjectShowcase = vi.fn().mockResolvedValue({
      ...overview.projects[0],
      published: true,
    });

    const harness = mountComponent(ShowcaseManagerPanel, {
      projects: [],
      activeProjectId: 'prj-1',
      onFetchOverview: vi.fn().mockResolvedValue(overview),
      onUpdateProfile,
      onSaveProjectShowcase,
    });

    harness.render();
    await new Promise((r) => setTimeout(r, 10));
    let tree = harness.render();

    expect(textContentOf(tree)).toContain('https://alice.exorig.dev');

    // Submit profile rename -> renders inline error feedback
    const profileForm = findElements(
      tree,
      (el) => el.type === 'form' && el.props['data-testid'] === 'showcase-profile-form',
    )[0];
    await (profileForm.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({
      preventDefault: () => {},
    });
    tree = harness.render();
    const profErr = findElements(
      tree,
      (el) => el.props['data-testid'] === 'showcase-profile-error',
    )[0];
    expect(profErr).toBeDefined();
    expect(textContentOf(profErr)).toContain('handle_taken');

    // Toggle Published -> calls onSaveProjectShowcase with published: true
    const pubBtn = findElements(
      tree,
      (el) => el.type === 'button' && el.props['data-testid'] === 'showcase-publish-toggle',
    )[0];
    await (pubBtn.props.onClick as () => Promise<void>)();
    tree = harness.render();
    expect(onSaveProjectShowcase).toHaveBeenCalledWith(
      'prj-1',
      expect.objectContaining({ published: true }),
    );
    expect(textContentOf(tree)).toContain('Published (Public)');
    harness.unmount();
  });

  it('renders Graphical Studio Machine Fleet with distinct SVG Agent Logos, GPU/CPU chips, TTL gauge, Foreman topology & Archived toggle', () => {
    const deadlineFuture = new Date(Date.now() + 120 * 60_000).toISOString();
    const foreman: WorkerRecord = {
      worker_id: 'wrk-foreman-32',
      project_id: 'prj-1',
      name: 'lead-foreman',
      tenant_id: 'tenant-1',
      agent: 'claude-code',
      role: 'foreman',
      state: 'running',
      active_turn: true,
      instance_type: 'c7i.xlarge',
      hourly_rate_usd: 0.18,
      deadline_at: deadlineFuture,
      spec: { os: 'linux', compute: 'cpu-small', display: 'headless', vcpu: 4, memory_gb: 8, ttl_max_minutes: 240 },
      session_id: 's1',
      load_session_supported: true,
      snapshot_seq: 2,
      uptime_minutes: 20,
      gpu_paused: false,
      desktop_available: false,
      region: 'us-east-2',
    };
    const gpuWorker: WorkerRecord = {
      ...foreman,
      worker_id: 'wrk-codex-gpu',
      name: 'render-codex',
      agent: 'codex',
      role: 'worker',
      hourly_rate_usd: 0.81,
      spec: { os: 'windows', compute: 'gpu-l4', display: 'virtual-gui', pricing: 'on-demand', ttl_max_minutes: 240 },
      desktop_available: true,
    };
    const agWorker: WorkerRecord = {
      ...foreman,
      worker_id: 'wrk-ag-cpu',
      name: 'builder-ag',
      agent: 'antigravity',
      role: 'worker',
      active_turn: false,
      hourly_rate_usd: 0.14,
      spec: { os: 'linux', compute: 'cpu-large', display: 'headless', vcpu: 8, memory_gb: 16, pricing: 'spot', ttl_max_minutes: 240 },
    };
    const archivedWorker: WorkerRecord = {
      ...foreman,
      worker_id: 'wrk-stopped-32',
      name: 'old-machine',
      role: 'worker',
      state: 'stopped',
      active_turn: false,
    };

    const harness = mountComponent(WorkersGridPanel, {
      workers: [foreman, gpuWorker, agWorker, archivedWorker],
      credentials: [],
      activeProjectId: 'prj-1',
      hardStopActive: false,
      onOpenDesktop: vi.fn(),
      onSnapshotAndSwitch: vi.fn(),
      onStopWorker: vi.fn(),
      onResumeWorker: vi.fn(),
      onSpawnWorker: vi.fn(),
    });

    const tree = harness.render();
    const html = renderToStaticMarkup(tree);

    // Distinct inline SVG Agent Logos for all 3 agents
    expect(html).toContain('data-testid="agent-logo-claude-code"');
    expect(html).toContain('data-testid="agent-logo-codex"');
    expect(html).toContain('data-testid="agent-logo-antigravity"');

    // Foreman Command Node + SVG Topology Connector Lines
    expect(html).toContain('data-testid="studio-foreman-topology"');
    expect(html).toContain('data-testid="foreman-topology-lines"');

    // GPU Chip vs CPU Chip hardware badges + OS SVG icons
    expect(html).toContain('data-testid="worker-gpu-chip-wrk-codex-gpu"');
    expect(html).toContain('NVIDIA L4 GPU');
    expect(html).toContain('data-testid="worker-cpu-chip-wrk-ag-cpu"');
    expect(html).toContain('8c/16GB');
    expect(html).toContain('data-testid="os-logo-windows"');
    expect(html).toContain('data-testid="os-logo-linux"');

    // Visual TTL Progress Bar
    expect(html).toContain('data-testid="worker-ttl-gauge-wrk-foreman-32"');

    // Archived Machines toggle hides stopped worker by default
    expect(html).not.toContain('old-machine');
    expect(html).toContain('data-testid="archived-machines-toggle"');
    expect(html).toContain('Archived Machines (1)');

    harness.unmount();
  });

  it('preserves typed ShowcaseManagerPanel drafts across parent re-renders, sanitizes fallback slugs, and shows ImageIcon for image media without URL', async () => {
    const overview: ShowcaseOverviewResponse = {
      profile: {
        handle: 'alice',
        display_name: 'Alice Labs',
        bio: 'Initial bio',
        public_url: 'https://alice.exorig.dev',
      },
      public_url: 'https://alice.exorig.dev',
      projects: [
        {
          project_id: 'proj_alpha_01',
          slug: '',
          published: false,
          title: 'Alpha Studio',
          tags: [],
          media: [
            {
              media_id: 'med-img-nourl',
              kind: 'image',
              title: 'Cover Shot',
              s3_key: 'showcase/t1/proj_alpha_01/media/med-img-nourl-cover.png',
              content_type: 'image/png',
              size_bytes: 12345,
              order: 0,
            },
            {
              media_id: 'med-glb',
              kind: 'model',
              title: 'Hero Mesh',
              s3_key: 'showcase/t1/proj_alpha_01/media/med-glb-hero.glb',
              content_type: 'model/gltf-binary',
              size_bytes: 54321,
              order: 1,
            },
          ],
          releases: [],
        },
      ],
    };

    const firstFetch = vi.fn().mockResolvedValue(overview);
    const secondFetch = vi.fn().mockResolvedValue(overview);
    const onUpdateProfile = vi.fn();
    const onSaveProjectShowcase = vi.fn().mockResolvedValue(overview.projects[0]);

    const baseProps = {
      projects: [],
      activeProjectId: 'proj_alpha_01',
      onFetchOverview: firstFetch,
      onUpdateProfile,
      onSaveProjectShowcase,
    };

    const harness = mountComponent(ShowcaseManagerPanel, baseProps);
    harness.render();
    await new Promise((r) => setTimeout(r, 10));
    let tree = harness.render();

    expect(firstFetch).toHaveBeenCalledTimes(1);

    // Verify sanitized fallback slug (no underscores from proj_alpha_01)
    const slugInput = findElements(
      tree,
      (el) => el.type === 'input' && el.props['data-testid'] === 'showcase-project-slug-input',
    )[0];
    expect(slugInput).toBeDefined();
    expect(slugInput.props.value).toBe('proj-alpha-01');

    // Verify image without presigned URL renders ImageIcon (not Box) while model renders Box
    const html = renderToStaticMarkup(tree);
    expect(html).toContain('data-testid="manager-media-image-icon-med-img-nourl"');
    expect(html).not.toContain('data-testid="manager-media-model-icon-med-img-nourl"');
    expect(html).toContain('data-testid="manager-media-model-icon-med-glb"');

    // Type into handle input, then re-render parent with a brand-new onFetchOverview arrow reference
    const handleInput = findElements(
      tree,
      (el) => el.type === 'input' && el.props['data-testid'] === 'showcase-handle-input',
    )[0];
    (handleInput.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'alice-custom' },
    });
    tree = harness.render({
      ...baseProps,
      onFetchOverview: secondFetch,
    });
    await new Promise((r) => setTimeout(r, 10));
    tree = harness.render({
      ...baseProps,
      onFetchOverview: secondFetch,
    });

    // Must NOT re-invoke onFetchOverview and must preserve typed handleDraft!
    expect(firstFetch).toHaveBeenCalledTimes(1);
    expect(secondFetch).toHaveBeenCalledTimes(0);
    const updatedHandleInput = findElements(
      tree,
      (el) => el.type === 'input' && el.props['data-testid'] === 'showcase-handle-input',
    )[0];
    expect(updatedHandleInput.props.value).toBe('alice-custom');
    harness.unmount();
  });
});
