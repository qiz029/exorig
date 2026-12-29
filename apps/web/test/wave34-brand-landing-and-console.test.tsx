import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { AuthProvider } from '../src/auth/AuthContext';
import { CommandPalette } from '../src/components/CommandPalette';
import { LandingPage } from '../src/components/LandingPage';
import { LoginScreen } from '../src/components/LoginScreen';
import type { WorkerRecord } from '../src/types/exorig';
import { resolveLandingRoute, resolvePublicShowcaseRoute } from '../src/utils/hostRouting';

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
      useRef: (init: unknown) => {
        const idx = stateIdx++;
        if (!(idx in stateSlots)) {
          stateSlots[idx] = { current: init };
        }
        return stateSlots[idx];
      },
      useId: () => `test-id-${idIdx++}`,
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

describe('Wave 34 — Product & Brand Polish (Landing Page, Brand Mark, Split Login, Command Palette)', () => {
  it('routes 3-way hosts cleanly: exorig.dev -> Landing, app.exorig.dev -> Console, <handle>.exorig.dev -> Showcase', () => {
    // Landing routes
    expect(resolveLandingRoute('exorig.dev', '/')).toBe(true);
    expect(resolveLandingRoute('www.exorig.dev', '/')).toBe(true);
    expect(resolveLandingRoute('app.exorig.dev', '/landing')).toBe(true);
    expect(resolveLandingRoute('localhost', '/landing')).toBe(true);

    // Auth & callback routes stay on Console even on apex domain
    expect(resolveLandingRoute('exorig.dev', '/auth/callback')).toBe(false);
    expect(resolveLandingRoute('exorig.dev', '/cli-auth')).toBe(false);
    expect(resolveLandingRoute('exorig.dev', '/invite')).toBe(false);
    expect(resolveLandingRoute('exorig.dev', '/github/callback')).toBe(false);
    expect(resolveLandingRoute('exorig.dev', '/docs')).toBe(false);
    expect(resolveLandingRoute('exorig.dev', '/u/alice')).toBe(false);

    // Console hosts do NOT enter Landing or Showcase on /
    expect(resolveLandingRoute('app.exorig.dev', '/')).toBe(false);
    expect(resolveLandingRoute('localhost', '/')).toBe(false);
    expect(resolvePublicShowcaseRoute('app.exorig.dev', '/')).toBeNull();
    expect(resolvePublicShowcaseRoute('exorig.dev', '/')).toBeNull();

    // Subdomain showcase host enters Public Showcase
    expect(resolvePublicShowcaseRoute('alice.exorig.dev', '/')).toEqual({
      mode: 'showcase',
      handle: 'alice',
      basePath: '',
    });
    expect(resolveLandingRoute('alice.exorig.dev', '/')).toBe(false);
  });

  it('renders LandingPage with ExoRigWordmark, interactive Hero fleet tabs, CLI install bar, Bento grid, Pricing tiers & Open Console CTA', () => {
    const harness = mountComponent(LandingPage, {});
    let tree = harness.render();
    let html = renderToStaticMarkup(tree);

    expect(html).toContain('data-testid="exorig-landing-page"');
    expect(html).toContain('data-testid="exorig-wordmark"');
    expect(html).toContain('data-testid="exorig-mark"');
    expect(html).toContain('One Founder.');
    expect(html).toContain('An Army of AI Game Devs.');
    expect(html).toContain('curl -fsSL https://exorig.dev/install.sh | sh');
    expect(html).toContain('data-testid="one-man-army-diagram"');
    expect(html).toContain('data-testid="landing-bento-grid"');
    expect(html).toContain('Cloud Foreman');
    expect(html).toContain('Self-Healing AWS Spot');
    expect(html).toContain('Zero-Leak Git');
    expect(html).toContain('data-testid="landing-pricing-table"');
    expect(html).toContain('gpu-4c16g');
    expect(html).toContain('$0.07/h');
    expect(html).toContain('$0.32/h');
    expect(html).toContain('Open Console');
    expect(html).toContain('/landing/hero-studio-world.webp');

    // Switch interactive Hero scenario tab -> Self-Healing Spot
    const spotTab = findElements(
      tree,
      (el) => el.type === 'button' && el.props['data-testid'] === 'hero-scenario-tab-spot',
    )[0];
    expect(spotTab).toBeDefined();
    (spotTab.props.onClick as () => void)();
    tree = harness.render();
    html = renderToStaticMarkup(tree);
    expect(html).toContain('Self-healed Spot EC2 in 43s');

    // Switch interactive Hero scenario tab -> Public Showcase
    const showcaseTab = findElements(
      tree,
      (el) => el.type === 'button' && el.props['data-testid'] === 'hero-scenario-tab-showcase',
    )[0];
    (showcaseTab.props.onClick as () => void)();
    tree = harness.render();
    html = renderToStaticMarkup(tree);
    expect(html).toContain('draft_only');

    harness.unmount();
  });

  it('renders split-screen LoginScreen with ExoRigMark, brand highlights, and auth controls', () => {
    const html = renderToStaticMarkup(
      <AuthProvider>
        <LoginScreen />
      </AuthProvider>,
    );
    expect(html).toContain('data-testid="login-screen"');
    expect(html).toContain('data-testid="login-brand-panel"');
    expect(html).toContain('data-testid="exorig-mark"');
    expect(html).toContain('Your autonomous engineering fleet, always on.');
    expect(html).toContain('Self-healing Spot');
    expect(html).toContain('Zero-leak Git');
    expect(html).toContain('Install CLI &amp; Docs');
  });

  it('opens CommandPalette on Cmd+K, filters commands, and navigates views', () => {
    const listeners: Record<string, Array<(e: unknown) => void>> = {};
    const origWindow = globalThis.window;
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        addEventListener: (ev: string, fn: (e: unknown) => void) => {
          (listeners[ev] ??= []).push(fn);
        },
        removeEventListener: (ev: string, fn: (e: unknown) => void) => {
          listeners[ev] = (listeners[ev] ?? []).filter((f) => f !== fn);
        },
      },
    });

    try {
      const onOpenChange = vi.fn();
      const onNavigateTab = vi.fn();
      const onInspectWorker = vi.fn();
      const worker: WorkerRecord = {
        worker_id: 'wrk-cmd-1',
        project_id: 'prj-1',
        name: 'gpu-shader-worker',
        tenant_id: 't1',
        agent: 'claude-code',
        state: 'running',
        spec: { os: 'linux', compute: 'gpu-l4', display: 'headless' },
        session_id: 's1',
        load_session_supported: true,
        snapshot_seq: 1,
        uptime_minutes: 5,
        gpu_paused: false,
        desktop_available: false,
        hourly_rate_usd: 0.32,
        region: 'us-east-2',
      };

      const baseProps = {
        open: false,
        onOpenChange,
        onNavigateTab,
        onOpenDocs: vi.fn(),
        onSpawnMachine: vi.fn(),
        onNewProject: vi.fn(),
        onCopyCliInstall: vi.fn(),
        workers: [worker],
        onInspectWorker,
      };

      const harness = mountComponent(CommandPalette, baseProps);
      harness.render();

      // Trigger Cmd+K -> calls onOpenChange(true)
      const preventDefault = vi.fn();
      for (const fn of listeners.keydown ?? []) {
        fn({ metaKey: true, ctrlKey: false, key: 'k', preventDefault });
      }
      expect(preventDefault).toHaveBeenCalled();
      expect(onOpenChange).toHaveBeenCalledWith(true);

      // Render open palette and filter for "showcase"
      let tree = harness.render({ ...baseProps, open: true });
      const input = findElements(
        tree,
        (el) => el.type === 'input' && el.props['data-testid'] === 'command-palette-input',
      )[0];
      expect(input).toBeDefined();
      (input.props.onChange as (e: { target: { value: string } }) => void)({
        target: { value: 'showcase' },
      });
      tree = harness.render({ ...baseProps, open: true });

      const showcaseItem = findElements(
        tree,
        (el) => el.type === 'button' && el.props['data-testid'] === 'command-item-view-showcase',
      )[0];
      expect(showcaseItem).toBeDefined();
      (showcaseItem.props.onClick as () => void)();
      expect(onNavigateTab).toHaveBeenCalledWith('showcase');

      // Filter for active machine and click it
      (input.props.onChange as (e: { target: { value: string } }) => void)({
        target: { value: 'gpu-shader' },
      });
      tree = harness.render({ ...baseProps, open: true });
      const workerItem = findElements(
        tree,
        (el) => el.type === 'button' && el.props['data-testid'] === 'command-item-worker-wrk-cmd-1',
      )[0];
      expect(workerItem).toBeDefined();
      (workerItem.props.onClick as () => void)();
      expect(onInspectWorker).toHaveBeenCalledWith('wrk-cmd-1');

      harness.unmount();
    } finally {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: origWindow,
      });
    }
  });

  it('ships favicon.svg, site.webmanifest, and OpenGraph + Twitter meta tags in index.html', () => {
    const webRoot = path.resolve(__dirname, '..');
    const html = fs.readFileSync(path.join(webRoot, 'index.html'), 'utf8');
    expect(html).toContain('href="/favicon.svg"');
    expect(html).toContain('href="/site.webmanifest"');
    expect(html).toContain('property="og:image" content="https://exorig.dev/og-image.png"');
    expect(html).toContain('name="twitter:card" content="summary_large_image"');
    expect(html).toContain('name="theme-color" content="#07090D"');

    expect(fs.existsSync(path.join(webRoot, 'public', 'favicon.svg'))).toBe(true);
    const manifest = JSON.parse(
      fs.readFileSync(path.join(webRoot, 'public', 'site.webmanifest'), 'utf8'),
    ) as { name: string; theme_color: string };
    expect(manifest.name).toBe('ExoRig');
    expect(manifest.theme_color).toBe('#07090D');
  });
});
