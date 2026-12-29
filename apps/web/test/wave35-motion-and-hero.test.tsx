import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { CommandPalette } from '../src/components/CommandPalette';
import { LandingPage } from '../src/components/LandingPage';
import {
  DURATION_FAST,
  DURATION_MENU,
  DURATION_PANEL,
  DURATION_PILL,
  EXORIG_EASE,
  EXORIG_PILL_SPRING,
  EXORIG_SPRING,
  STAGGER_ITEM,
  ScaleBar,
  SpotlightCard,
} from '../src/components/MotionPrimitives';
import { PublicShowcaseApp } from '../src/components/PublicShowcaseApp';
import { WorkersGridPanel } from '../src/components/WorkersGridPanel';
import type { PublicSiteResponse, WorkerRecord } from '../src/types/exorig';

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
    let idIdx = 0;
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
      useMemo: (factory: () => unknown) => factory(),
      useCallback: (fn: unknown) => fn,
      useRef: (init: unknown) => {
        const idx = stateIdx++;
        if (!(idx in stateSlots)) {
          stateSlots[idx] = { current: init };
        }
        return stateSlots[idx];
      },
      useId: () => `w35-id-${idIdx++}`,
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

describe('Wave 35 — Animated Hero Fleet Theater & Full Continuity Motion System', () => {
  it('exports exact continuity motion tokens and GPU transform-only ScaleBar & SpotlightCard primitives', () => {
    expect(EXORIG_EASE).toEqual([0.32, 0.72, 0, 1]);
    expect(EXORIG_SPRING).toMatchObject({ type: 'spring', stiffness: 420, damping: 34, mass: 0.85 });
    expect(EXORIG_PILL_SPRING).toMatchObject({ type: 'spring', stiffness: 500, damping: 36, mass: 0.72 });
    expect(DURATION_PANEL).toBe(0.3);
    expect(DURATION_MENU).toBe(0.22);
    expect(DURATION_PILL).toBe(0.26);
    expect(DURATION_FAST).toBe(0.16);
    expect(STAGGER_ITEM).toBe(0.03);

    const scaleHtml = renderToStaticMarkup(
      <ScaleBar ratio={0.62} data-testid="gpu-scale-bar" />,
    );
    expect(scaleHtml).toContain('data-testid="gpu-scale-bar"');
    expect(scaleHtml).toContain('data-scale-bar="true"');
    expect(scaleHtml).toContain('transform-origin:left center');
    expect(scaleHtml).toContain('scaleX(0.62)');

    const spotHtml = renderToStaticMarkup(
      <SpotlightCard data-testid="spot-card">
        <span>Hello</span>
      </SpotlightCard>,
    );
    expect(spotHtml).toContain('data-testid="spot-card"');
    expect(spotHtml).toContain('exorig-spotlight-card');
  });

  it('renders LandingPage Hero Fleet Theater with click-to-focus machine nodes, live logs, Spotlight Bento cards, Proof Metrics & Spot/On-Demand pricing toggle', () => {
    const harness = mountComponent(LandingPage, {});
    let tree = harness.render();
    let html = renderToStaticMarkup(tree);

    expect(html).toContain('data-testid="hero-fleet-theater"');
    expect(html).toContain('data-testid="one-man-army-diagram"');
    expect(html).toContain('/landing/hero-studio-world.webp');
    expect(html).toContain('/landing/asset-turntable.webp');
    expect(html).toContain('/landing/gpu-shader-vfx.webp');
    expect(html).toContain('/landing/showcase-storefront.webp');
    expect(html).toContain('exorig-perspective-grid');
    expect(html).toContain('exorig-beam-flow');
    expect(html).toContain('exorig-spotlight-card');
    expect(html).toContain('data-testid="landing-proof-metrics"');
    expect(html).toContain('43s');
    expect(html).toContain('77%');
    expect(html).toContain('GPU 0.06ms');
    expect(html).toContain('data-testid="pricing-active-rate-gpu-4c16g"');
    expect(html).toContain('$0.32/h');

    // Toggle interactive Wireframe mode on 3D Boss Knight asset turntable
    const wireframeBtn = findElements(
      tree,
      (el) => el.type === 'button' && el.props['data-testid'] === 'asset-view-wireframe',
    )[0];
    expect(wireframeBtn).toBeDefined();
    (wireframeBtn.props.onClick as () => void)();
    tree = harness.render();
    html = renderToStaticMarkup(tree);
    expect(html).toContain('exorig-wireframe-mesh');
    expect(html).toContain('opacity-90');

    // Click second machine node (Codex) -> updates live telemetry callout chip
    const codexNodeBtn = findElements(
      tree,
      (el) => el.type === 'button' && el.props['data-testid'] === 'hero-focus-node-node-codex',
    )[0];
    expect(codexNodeBtn).toBeDefined();
    (codexNodeBtn.props.onClick as () => void)();
    tree = harness.render();
    html = renderToStaticMarkup(tree);
    expect(html).toContain('Spot 43s heal');

    // Toggle pricing mode to On-Demand -> updates active rate pill for gpu-4c16g to $0.81/h
    const odBtn = findElements(
      tree,
      (el) => el.type === 'button' && el.props['data-testid'] === 'pricing-mode-ondemand',
    )[0];
    expect(odBtn).toBeDefined();
    (odBtn.props.onClick as () => void)();
    tree = harness.render();
    const activeRateSpan = findElements(
      tree,
      (el) => el.props['data-testid'] === 'pricing-active-rate-gpu-4c16g',
    )[0];
    expect(activeRateSpan).toBeDefined();
    expect(renderToStaticMarkup(activeRateSpan)).toContain('$0.81/h');

    harness.unmount();
  });

  it('wraps root app in MotionConfig reducedMotion="user" and defines prefers-reduced-motion CSS rules', () => {
    const webRoot = path.resolve(__dirname, '..');
    const mainSrc = fs.readFileSync(path.join(webRoot, 'src', 'main.tsx'), 'utf8');
    expect(mainSrc).toContain('MotionConfig');
    expect(mainSrc).toContain('reducedMotion="user"');

    const css = fs.readFileSync(path.join(webRoot, 'src', 'index.css'), 'utf8');
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');
    expect(css).toContain('.exorig-spotlight-card');
    expect(css).toContain('.exorig-beam-flow');
    expect(css).toContain('.exorig-perspective-grid');
  });

  it('renders GPU ScaleBar TTL gauge in WorkersGridPanel and Continuity CommandPalette + PublicShowcaseApp cleanly', () => {
    const worker: WorkerRecord = {
      worker_id: 'wrk-w35-1',
      project_id: 'prj-1',
      name: 'claude-gpu',
      tenant_id: 't1',
      agent: 'claude-code',
      state: 'running',
      deadline_at: new Date(Date.now() + 120 * 60_000).toISOString(),
      spec: { os: 'linux', compute: 'gpu-l4', display: 'headless', ttl_max_minutes: 240 },
      session_id: 's1',
      load_session_supported: true,
      snapshot_seq: 1,
      uptime_minutes: 10,
      gpu_paused: false,
      desktop_available: false,
      hourly_rate_usd: 0.32,
      region: 'us-east-2',
    };

    const workersHtml = renderToStaticMarkup(
      <WorkersGridPanel
        workers={[worker]}
        credentials={[]}
        activeProjectId="prj-1"
        hardStopActive={false}
        onOpenDesktop={vi.fn()}
        onSnapshotAndSwitch={vi.fn()}
        onStopWorker={vi.fn()}
        onResumeWorker={vi.fn()}
        onSpawnWorker={vi.fn()}
      />,
    );
    expect(workersHtml).toContain('data-testid="worker-ttl-gauge-wrk-w35-1"');
    expect(workersHtml).toContain('data-scale-bar="true"');
    expect(workersHtml).toContain('scaleX(');

    const cmdHtml = renderToStaticMarkup(
      <CommandPalette
        open={true}
        onOpenChange={vi.fn()}
        onNavigateTab={vi.fn()}
        onOpenDocs={vi.fn()}
        onSpawnMachine={vi.fn()}
        onNewProject={vi.fn()}
        onCopyCliInstall={vi.fn()}
        workers={[worker]}
        onInspectWorker={vi.fn()}
      />,
    );
    expect(cmdHtml).toContain('data-testid="command-palette"');
    expect(cmdHtml).toContain('Inspect claude-gpu');

    const site: PublicSiteResponse = {
      profile: {
        handle: 'alice',
        display_name: 'Alice Labs',
        public_url: 'https://alice.exorig.dev',
      },
      projects: [
        {
          slug: 'aurora',
          title: 'Aurora',
          tags: ['cli'],
          platforms: ['macos'],
          media_count: 1,
          release_count: 1,
        },
      ],
    };
    const showcaseHtml = renderToStaticMarkup(
      <PublicShowcaseApp handle="alice" initialSite={site} />,
    );
    expect(showcaseHtml).toContain('data-testid="public-album-card-aurora"');
    expect(showcaseHtml).toContain('Aurora');
  });
});
