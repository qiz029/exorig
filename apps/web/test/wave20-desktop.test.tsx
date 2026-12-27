import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExoRigApiClient } from '../src/api/client';
import { DcvStreamModal } from '../src/components/DcvStreamModal';
import { WorkersGridPanel } from '../src/components/WorkersGridPanel';
import type { DisplayStreamTicket, WorkerRecord } from '../src/types/exorig';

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

const WIN_DESKTOP_WORKER: WorkerRecord = {
  worker_id: 'wrk-win-desktop',
  project_id: 'prj-1',
  name: 'win-desktop-01',
  tenant_id: 'tenant-1',
  agent: 'claude-code',
  state: 'running',
  instance_type: 'g6.xlarge',
  hourly_rate_usd: 1.35,
  spec: {
    os: 'windows',
    compute: 'gpu-l4',
    display: 'virtual-gui',
    machine_preset: 'desktop-gpu',
  },
  session_id: 'sess-win-1',
  load_session_supported: true,
  snapshot_seq: 1,
  uptime_minutes: 12,
  gpu_paused: false,
  desktop_available: true,
  region: 'us-east-2',
};

describe('Wave 20 Live Open Desktop Browser Flow & Persistent Windows UX', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('calls POST /api/v1/workers/:id/desktop-session via requestDesktopSession and getDcvSession', async () => {
    const calls: Array<{ url: string; method: string }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), method: init?.method ?? 'GET' });
      return new Response(
        JSON.stringify({
          url: 'https://api.exorig.dev/dcv/tkt-abc/',
          username: 'Administrator',
          password: 'WinPass-123!',
          expires_at: '2026-12-24T23:45:00Z',
          protocol: 'remote-desktop',
          machine_id: 'i-0abc123',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    const client = new ExoRigApiClient({ baseUrl: 'https://api.exorig.dev', accessToken: 'tok-test' });
    const sess = await client.requestDesktopSession('wrk-win-desktop');
    expect(calls[0]).toEqual({
      url: 'https://api.exorig.dev/api/v1/workers/wrk-win-desktop/desktop-session',
      method: 'POST',
    });
    expect(sess.stream_url).toBe('https://api.exorig.dev/dcv/tkt-abc/');
    expect(sess.url).toBe('https://api.exorig.dev/dcv/tkt-abc/');
    expect(sess.username).toBe('Administrator');
    expect(sess.password).toBe('WinPass-123!');
    expect(sess.expires_at).toBe('2026-12-24T23:45:00Z');
    expect(sess.machine_id).toBe('i-0abc123');

    const aliasSess = await client.getDcvSession('wrk-win-desktop');
    expect(aliasSess.stream_url).toBe('https://api.exorig.dev/dcv/tkt-abc/');
  });

  it('renders DcvStreamModal with Launch Remote Desktop (New Tab), masked/revealable password, copyable username, and persistent 150 GB Windows disk copy', () => {
    const futureExpiry = new Date(Date.now() + 25 * 60 * 1000).toISOString();
    const ticket: DisplayStreamTicket = {
      worker_id: WIN_DESKTOP_WORKER.worker_id,
      machine_id: 'i-0abc123',
      stream_url: 'https://api.exorig.dev/dcv/tkt-live/',
      url: 'https://api.exorig.dev/dcv/tkt-live/',
      username: 'Administrator',
      password: 'SecretDesktopPassword!',
      protocol: 'remote-desktop',
      expires_at: futureExpiry,
      max_bitrate_kbps: 12000,
      session_mode: 'virtual-gui',
    };

    const harness = mountComponent(DcvStreamModal, {
      worker: WIN_DESKTOP_WORKER,
      ticket,
      onClose: () => {},
    });

    let tree = harness.render();
    const text = textContentOf(tree);
    expect(text).toContain('Launch Remote Desktop (New Tab)');
    expect(text).toContain('Administrator');
    expect(text).toContain('••••••••••••••');
    expect(text).not.toContain('SecretDesktopPassword!');
    expect(text).toContain(
      'Persistent Windows disk (150 GB): Stopping this machine pauses GPU billing ($0/h) while keeping all installed apps and files intact for your next Resume.',
    );

    // Verify new-tab launch link href & security attrs
    const launchLink = findElements(
      tree,
      (el) => el.type === 'a' && textContentOf(el).includes('Launch Remote Desktop (New Tab)'),
    )[0];
    expect(launchLink).toBeDefined();
    expect(launchLink.props.href).toBe('https://api.exorig.dev/dcv/tkt-live/');
    expect(launchLink.props.target).toBe('_blank');
    expect(launchLink.props.rel).toBe('noopener noreferrer');

    // Reveal password toggle
    const revealBtn = findElements(
      tree,
      (el) => el.type === 'button' && el.props['aria-label'] === 'Reveal password',
    )[0];
    expect(revealBtn).toBeDefined();
    (revealBtn.props.onClick as () => void)();
    tree = harness.render();
    expect(textContentOf(tree)).toContain('SecretDesktopPassword!');

    harness.unmount();
  });

  it('shows Open Desktop on running Desktop GPU workers and persistent 150 GB disk hint on Desktop GPU preset card', () => {
    const onOpenDesktop = vi.fn();
    const harness = mountComponent(WorkersGridPanel, {
      workers: [WIN_DESKTOP_WORKER],
      credentials: [],
      activeProjectId: 'prj-1',
      hardStopActive: false,
      externalOpenSpawn: true,
      onOpenDesktop,
      onSnapshotAndSwitch: () => {},
      onStopWorker: () => {},
      onResumeWorker: () => {},
      onSpawnWorker: () => {},
    });

    harness.render();
    const tree = harness.render({
      workers: [WIN_DESKTOP_WORKER],
      credentials: [],
      activeProjectId: 'prj-1',
      hardStopActive: false,
      externalOpenSpawn: false,
      onOpenDesktop,
      onSnapshotAndSwitch: () => {},
      onStopWorker: () => {},
      onResumeWorker: () => {},
      onSpawnWorker: () => {},
    });

    const openBtn = findElements(
      tree,
      (el) => el.type === 'button' && textContentOf(el).trim() === 'Open Desktop',
    )[0];
    expect(openBtn).toBeDefined();
    expect(openBtn.props.disabled).toBe(false);
    (openBtn.props.onClick as () => void)();
    expect(onOpenDesktop).toHaveBeenCalledWith(WIN_DESKTOP_WORKER);

    // Preset card hint inside + New Agent modal
    const modalHtml = renderToStaticMarkup(tree);
    expect(modalHtml).toContain('Persistent 150 GB disk · Stop pauses GPU billing while keeping installed apps');

    harness.unmount();
  });

  it('defaults pricing to on-demand when selecting Desktop GPU preset or initializing with defaultPreset=desktop-gpu', () => {
    const onSpawnWorker = vi.fn();
    const harness = mountComponent(WorkersGridPanel, {
      workers: [],
      credentials: [],
      activeProjectId: 'prj-1',
      defaultPreset: 'code-cpu',
      hardStopActive: false,
      externalOpenSpawn: true,
      onOpenDesktop: () => {},
      onSnapshotAndSwitch: () => {},
      onStopWorker: () => {},
      onResumeWorker: () => {},
      onSpawnWorker,
    });

    harness.render();
    let tree = harness.render({
      workers: [],
      credentials: [],
      activeProjectId: 'prj-1',
      defaultPreset: 'code-cpu',
      hardStopActive: false,
      externalOpenSpawn: false,
      onOpenDesktop: () => {},
      onSnapshotAndSwitch: () => {},
      onStopWorker: () => {},
      onResumeWorker: () => {},
      onSpawnWorker,
    });

    // Click Windows GPU 8c32g preset card -> switches pricing to on-demand
    const desktopCardBtn = findElements(
      tree,
      (el) => el.type === 'button' && textContentOf(el).includes('Windows GPU 8c32g'),
    )[0];
    expect(desktopCardBtn).toBeDefined();
    (desktopCardBtn.props.onClick as () => void)();
    tree = harness.render();

    const spawnForm = findElements(
      tree,
      (el) => el.type === 'form' && textContentOf(el).includes('Launch Machine'),
    )[0];
    (spawnForm.props.onSubmit as (e: { preventDefault: () => void }) => void)({
      preventDefault: () => {},
    });

    expect(onSpawnWorker).toHaveBeenCalledWith(
      expect.objectContaining({
        preset: 'win-gpu-8c32g',
        os: 'windows',
        display: 'virtual-gui',
        pricing: 'on-demand',
      }),
    );
    harness.unmount();

    // Also verify defaultPreset='desktop-gpu' initializes pricing='on-demand'
    const onSpawnDefault = vi.fn();
    const defaultHarness = mountComponent(WorkersGridPanel, {
      workers: [],
      credentials: [],
      activeProjectId: 'prj-1',
      defaultPreset: 'desktop-gpu',
      hardStopActive: false,
      externalOpenSpawn: true,
      onOpenDesktop: () => {},
      onSnapshotAndSwitch: () => {},
      onStopWorker: () => {},
      onResumeWorker: () => {},
      onSpawnWorker: onSpawnDefault,
    });
    defaultHarness.render();
    const defaultTree = defaultHarness.render({
      workers: [],
      credentials: [],
      activeProjectId: 'prj-1',
      defaultPreset: 'desktop-gpu',
      hardStopActive: false,
      externalOpenSpawn: false,
      onOpenDesktop: () => {},
      onSnapshotAndSwitch: () => {},
      onStopWorker: () => {},
      onResumeWorker: () => {},
      onSpawnWorker: onSpawnDefault,
    });
    const defaultForm = findElements(
      defaultTree,
      (el) => el.type === 'form' && textContentOf(el).includes('Launch Machine'),
    )[0];
    (defaultForm.props.onSubmit as (e: { preventDefault: () => void }) => void)({
      preventDefault: () => {},
    });
    expect(onSpawnDefault).toHaveBeenCalledWith(
      expect.objectContaining({
        preset: 'desktop-gpu',
        pricing: 'on-demand',
      }),
    );
    defaultHarness.unmount();
  });
});
