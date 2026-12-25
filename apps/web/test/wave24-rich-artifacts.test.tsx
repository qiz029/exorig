import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExoRigApiClient } from '../src/api/client';
import { WorkersGridPanel } from '../src/components/WorkersGridPanel';
import { ArtifactMediaLightbox } from '../src/components/artifacts/ArtifactMediaLightbox';
import { ImageCompareModal } from '../src/components/artifacts/ImageCompareModal';
import { Model3DViewer } from '../src/components/artifacts/Model3DViewer';
import { ReportArtifactCard } from '../src/components/artifacts/ReportArtifactCard';
import type { WorkerArtifact, WorkerRecord } from '../src/types/exorig';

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

const SAMPLE_WORKER: WorkerRecord = {
  worker_id: 'wrk-w24',
  name: 'visual-qa-01',
  tenant_id: 'tenant-1',
  agent: 'claude-code',
  state: 'running',
  instance_type: 'g6.2xlarge',
  hourly_rate_usd: 0.98,
  spec: {
    os: 'linux',
    compute: 'gpu-l4',
    display: 'headless',
    scratch_nvme: true,
    pricing: 'spot',
    image_id: '',
    ttl_idle_minutes: 20,
    ttl_max_minutes: 240,
  },
  session_id: 'ses-w24',
  load_session_supported: true,
  snapshot_seq: 2,
  uptime_minutes: 8,
  gpu_paused: false,
  desktop_available: false,
  region: 'us-east-2',
};

const SAMPLE_ARTIFACTS: WorkerArtifact[] = [
  {
    key: 'tenants/t1/workers/wrk-w24/before.png',
    filename: 'before.png',
    content_type: 'image/png',
    size_bytes: 24000,
    preview_url: 'https://s3.example/before.png',
  },
  {
    key: 'tenants/t1/workers/wrk-w24/after.png',
    filename: 'after.png',
    content_type: 'image/png',
    size_bytes: 25100,
    preview_url: 'https://s3.example/after.png',
  },
  {
    key: 'tenants/t1/workers/wrk-w24/turntable.mp4',
    filename: 'turntable.mp4',
    content_type: 'video/mp4',
    size_bytes: 512000,
    preview_url: 'https://s3.example/turntable.mp4',
  },
  {
    key: 'tenants/t1/workers/wrk-w24/preview.glb',
    filename: 'preview.glb',
    content_type: 'model/gltf-binary',
    size_bytes: 102400,
    preview_url: 'https://s3.example/preview.glb',
  },
  {
    key: 'tenants/t1/workers/wrk-w24/qa-report.json',
    filename: 'qa-report.json',
    content_type: 'application/json',
    size_bytes: 1800,
    preview_url: 'https://s3.example/qa-report.json',
  },
];

describe('Wave 24 Rich Media, 3D Viewer, Image Compare, Report Cards & Dir Pull', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('renders MP4 video lightbox with playback speed pills (0.5x, 1x, 2x) and frame step buttons (-1f/+1f)', () => {
    const onClose = vi.fn();
    const mp4 = SAMPLE_ARTIFACTS[2];
    const harness = mountComponent(ArtifactMediaLightbox, { artifact: mp4, onClose });
    let tree = harness.render();

    const videoEl = findElements(tree, (el) => el.type === 'video')[0];
    expect(videoEl).toBeDefined();
    expect(videoEl.props.src).toBe('https://s3.example/turntable.mp4');
    expect(videoEl.props.controls).toBe(true);
    expect(videoEl.props.playsInline).toBe(true);

    const speedButtons = findElements(
      tree,
      (el) => el.type === 'button' && ['0.5x', '1x', '2x'].includes(textContentOf(el).trim()),
    );
    expect(speedButtons).toHaveLength(3);
    expect(speedButtons[1].props['aria-pressed']).toBe(true);

    (speedButtons[2].props.onClick as () => void)();
    tree = harness.render();
    const speed2x = findElements(
      tree,
      (el) => el.type === 'button' && textContentOf(el).trim() === '2x',
    )[0];
    expect(speed2x.props['aria-pressed']).toBe(true);

    const prevFrame = findElements(
      tree,
      (el) => el.type === 'button' && el.props['aria-label'] === 'Step back one frame',
    )[0];
    const nextFrame = findElements(
      tree,
      (el) => el.type === 'button' && el.props['aria-label'] === 'Step forward one frame',
    )[0];
    expect(prevFrame).toBeDefined();
    expect(nextFrame).toBeDefined();
    harness.unmount();
  });

  it('renders .glb 3D viewer toolbar and degrades gracefully when WebGL is unavailable in jsdom', () => {
    const harness = mountComponent(Model3DViewer, {
      url: 'https://s3.example/preview.glb',
      filename: 'preview.glb',
    });
    let tree = harness.render();
    // Re-render after useEffect sets graceful WebGL-unavailable fallback state
    tree = harness.render();

    const wireframeBtn = findElements(
      tree,
      (el) => el.type === 'button' && textContentOf(el).includes('Wireframe'),
    )[0];
    const autoRotateBtn = findElements(
      tree,
      (el) => el.type === 'button' && textContentOf(el).includes('Auto-Rotate'),
    )[0];
    const resetBtn = findElements(
      tree,
      (el) => el.type === 'button' && textContentOf(el).includes('Reset View'),
    )[0];
    expect(wireframeBtn).toBeDefined();
    expect(autoRotateBtn).toBeDefined();
    expect(resetBtn).toBeDefined();
    expect(wireframeBtn.props['aria-pressed']).toBe(false);

    (wireframeBtn.props.onClick as () => void)();
    tree = harness.render();
    const wireframeActive = findElements(
      tree,
      (el) => el.type === 'button' && textContentOf(el).includes('Wireframe'),
    )[0];
    expect(wireframeActive.props['aria-pressed']).toBe(true);

    const fallback = findElements(tree, (el) => el.props['data-testid'] === 'model-3d-fallback')[0];
    expect(fallback).toBeDefined();
    expect(textContentOf(fallback)).toContain('WebGL is unavailable');
    harness.unmount();
  });

  it('supports Before/After split slider, Side-by-Side toggle, and swap in ImageCompareModal', () => {
    const onClose = vi.fn();
    const harness = mountComponent(ImageCompareModal, {
      before: SAMPLE_ARTIFACTS[0],
      after: SAMPLE_ARTIFACTS[1],
      onClose,
    });
    let tree = harness.render();

    const slider = findElements(
      tree,
      (el) => el.type === 'input' && el.props.type === 'range',
    )[0];
    expect(slider).toBeDefined();
    expect(slider.props.value).toBe(50);

    (slider.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: '75' },
    });
    tree = harness.render();

    const afterLayer = findElements(
      tree,
      (el) => el.props['data-testid'] === 'image-compare-after-layer',
    )[0];
    expect((afterLayer.props.style as { clipPath: string }).clipPath).toBe('inset(0 0 0 75%)');

    const sideBySideBtn = findElements(
      tree,
      (el) => el.type === 'button' && textContentOf(el).includes('Side-by-Side'),
    )[0];
    (sideBySideBtn.props.onClick as () => void)();
    tree = harness.render();
    expect(
      findElements(tree, (el) => el.props['data-testid'] === 'image-compare-side-by-side'),
    ).toHaveLength(1);
    harness.unmount();
  });

  it('renders structured JSON QA reports as KPI cards and falls back cleanly for arbitrary JSON', async () => {
    const structuredPayload = {
      schema_version: '1.0',
      status: 'pass',
      title: 'Frame Budget & Regression Sentinel',
      summary: 'All automated budgets satisfied.',
      generated_at: '2026-12-24T19:45:00Z',
      metrics: [
        {
          name: 'Average Frame Rate',
          value: 60.2,
          unit: 'fps',
          budget: '>= 60 fps',
          delta: '+1.4',
          status: 'pass',
        },
        {
          name: 'Frame Time P99',
          value: 14.8,
          unit: 'ms',
          budget: '<= 16.6 ms',
          delta: '-0.6 ms',
          status: 'pass',
        },
      ],
    };

    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => structuredPayload,
    }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const harness = mountComponent(ReportArtifactCard, {
      url: 'https://s3.example/qa-report.json',
      filename: 'qa-report.json',
    });
    harness.render();
    await new Promise((r) => setTimeout(r, 10));
    const tree = harness.render();

    const statusPill = findElements(tree, (el) => el.props['data-testid'] === 'report-status-pill')[0];
    expect(statusPill).toBeDefined();
    expect(textContentOf(statusPill).toLowerCase()).toContain('pass');

    const kpi0 = findElements(tree, (el) => el.props['data-testid'] === 'report-kpi-0')[0];
    expect(kpi0).toBeDefined();
    expect(textContentOf(kpi0)).toContain('Average Frame Rate');
    expect(textContentOf(kpi0)).toContain('60.2');
    expect(textContentOf(kpi0)).toContain('+1.4');
    expect(textContentOf(kpi0)).toContain('Budget: >= 60 fps');
    harness.unmount();

    // Arbitrary JSON falls back cleanly to formatted JSON <pre>
    const rawHarness = mountComponent(ReportArtifactCard, {
      initialData: { custom_key: 'custom_val', count: 3 },
      filename: 'arbitrary.json',
    });
    const rawTree = rawHarness.render();
    const rawEl = findElements(rawTree, (el) => el.props['data-testid'] === 'report-artifact-raw')[0];
    expect(rawEl).toBeDefined();
    expect(textContentOf(rawEl)).toContain('"custom_key": "custom_val"');
    rawHarness.unmount();
  });

  it('wires WorkersGridPanel folder pull, rich artifact cards, compare trigger, and ExoRigApiClient pullWorkerArtifactsDir', async () => {
    const onPullArtifactsDir = vi.fn(async (_workerId: string, dir: string) => ({
      worker_id: 'wrk-w24',
      dir,
      uploaded: [
        {
          key: 'tenants/t1/workers/wrk-w24/pulled.glb',
          filename: 'pulled.glb',
          size_bytes: 4096,
          content_type: 'model/gltf-binary',
          preview_url: 'https://s3.example/pulled.glb',
        },
      ],
      errors: [],
    }));
    const onListArtifacts = vi.fn(async () => ({
      worker_id: 'wrk-w24',
      artifacts: SAMPLE_ARTIFACTS,
    }));

    const harness = mountComponent(WorkersGridPanel, {
      workers: [SAMPLE_WORKER],
      credentials: [],
      hardStopActive: false,
      onOpenDesktop: vi.fn(),
      onSnapshotAndSwitch: vi.fn(),
      onListArtifacts,
      onPullArtifact: vi.fn(),
      onPullArtifactsDir,
      onStopWorker: vi.fn(),
      onResumeWorker: vi.fn(),
      onSpawnWorker: vi.fn(),
    });

    let tree = harness.render();
    const artifactsToggle = findElements(
      tree,
      (el) => el.type === 'button' && textContentOf(el).trim() === 'Artifacts',
    )[0];
    (artifactsToggle.props.onClick as () => void)();
    tree = harness.render();
    await new Promise((r) => setTimeout(r, 10));
    tree = harness.render();

    expect(textContentOf(tree)).toContain('Play Video');
    expect(textContentOf(tree)).toContain('Inspect 3D');
    expect(textContentOf(tree)).toContain('View Report');
    expect(textContentOf(tree)).toContain('Compare');

    // Switch Pull bar to Folder mode and submit directory pull
    const folderBtn = findElements(
      tree,
      (el) => el.type === 'button' && textContentOf(el).trim() === 'Folder',
    )[0];
    (folderBtn.props.onClick as () => void)();
    tree = harness.render();

    const folderInput = findElements(
      tree,
      (el) => el.type === 'input' && String(el.props['aria-label'] ?? '').includes('Pull folder'),
    )[0];
    expect(folderInput).toBeDefined();
    (folderInput.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: '/workspace/qa-out' },
    });
    tree = harness.render();

    const pullForm = findElements(
      tree,
      (el) => el.type === 'form' && textContentOf(el).includes('Pull Folder'),
    )[0];
    await (pullForm.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({
      preventDefault: () => {},
    });
    expect(onPullArtifactsDir).toHaveBeenCalledWith('wrk-w24', '/workspace/qa-out');
    harness.unmount();

    // Verify ExoRigApiClient.pullWorkerArtifactsDir and spawnWorker auto_collect_artifacts_dir wire serialization
    let capturedUrl = '';
    let capturedBody: Record<string, unknown> = {};
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedBody = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (capturedUrl.endsWith('/artifacts/pull-dir')) {
        const bodyObj = {
          worker_id: 'wrk-w24',
          dir: '/workspace/qa-out',
          uploaded: [
            {
              key: 'tenants/t1/workers/wrk-w24/mesh.glb',
              filename: 'mesh.glb',
              size_bytes: 2048,
              content_type: 'model/gltf-binary',
              preview_url: 'https://s3.example/mesh.glb',
            },
          ],
        };
        return {
          ok: true,
          status: 200,
          json: async () => bodyObj,
          text: async () => JSON.stringify(bodyObj),
        };
      }
      const workerObj = {
        worker: {
          workerId: 'wrk-w24',
          agentProfile: 'claude-code',
          state: 'running',
          autoCollectArtifactsDir: capturedBody.auto_collect_artifacts_dir,
        },
      };
      return {
        ok: true,
        status: 200,
        json: async () => workerObj,
        text: async () => JSON.stringify(workerObj),
      };
    }) as unknown as typeof fetch;

    const client = new ExoRigApiClient({
      baseUrl: 'https://api.example.invalid',
      accessToken: 'tok-test',
      tenantId: 'tenant-1',
    });

    const pulledDir = await client.pullWorkerArtifactsDir('wrk-w24', {
      dir: '/workspace/qa-out',
      extensions: ['.glb', '.mp4'],
      max_files: 30,
    });
    expect(capturedUrl).toContain('/api/v1/workers/wrk-w24/artifacts/pull-dir');
    expect(capturedBody).toEqual({
      dir: '/workspace/qa-out',
      extensions: ['.glb', '.mp4'],
      max_files: 30,
    });
    expect(pulledDir.uploaded).toHaveLength(1);
    expect(pulledDir.uploaded[0].content_type).toBe('model/gltf-binary');

    const spawned = await client.spawnWorker({
      name: 'qa-worker',
      agent: 'claude-code',
      preset: 'gpu-render',
      provider: 'auto',
      os: 'linux',
      compute: 'gpu-l4',
      display: 'headless',
      pricing: 'spot',
      scratch_nvme: true,
      ttl_idle_minutes: 20,
      ttl_max_minutes: 240,
      auto_collect_artifacts_dir: '/workspace/qa-out',
    });
    expect(capturedBody.auto_collect_artifacts_dir).toBe('/workspace/qa-out');
    expect(capturedBody.autoCollectArtifactsDir).toBe('/workspace/qa-out');
    expect(spawned.auto_collect_artifacts_dir).toBe('/workspace/qa-out');
  });
});
