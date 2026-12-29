import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExoRigApiClient } from '../src/api/client';
import { WorkersGridPanel } from '../src/components/WorkersGridPanel';
import type { SpawnWorkerInput, WorkerRecord } from '../src/types/exorig';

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

describe('P0-1 Cloud Foreman Role — Web Console UI & API Client', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('renders Foreman badge on foreman worker cards and submits role=foreman from Spawn modal selector', () => {
    const foremanWorker: WorkerRecord = {
      worker_id: 'wrk-foreman-01',
      project_id: 'prj-1',
      name: 'project-foreman',
      tenant_id: 'tenant-1',
      agent: 'claude-code',
      role: 'foreman',
      state: 'running',
      instance_type: 'c7i.xlarge',
      hourly_rate_usd: 0.18,
      spec: { os: 'linux', compute: 'cpu-small', display: 'headless', machine_preset: '4c8g' },
      session_id: 'sess-f1',
      load_session_supported: true,
      snapshot_seq: 1,
      uptime_minutes: 12,
      gpu_paused: false,
      desktop_available: false,
      region: 'us-east-2',
    };
    const regularWorker: WorkerRecord = {
      ...foremanWorker,
      worker_id: 'wrk-dev-02',
      name: 'dev-worker',
      role: 'worker',
    };

    const onSpawnWorker = vi.fn();
    const harness = mountComponent(WorkersGridPanel, {
      workers: [foremanWorker, regularWorker],
      credentials: [],
      activeProjectId: 'prj-1',
      hardStopActive: false,
      externalOpenSpawn: true,
      onExternalSpawnHandled: vi.fn(),
      onOpenDesktop: vi.fn(),
      onSnapshotAndSwitch: vi.fn(),
      onStopWorker: vi.fn(),
      onResumeWorker: vi.fn(),
      onSpawnWorker,
    });

    let tree = harness.render();
    tree = harness.render();

    // Foreman badge renders on foreman worker card only
    const foremanBadge = findElements(
      tree,
      (el) => el.props['data-testid'] === 'worker-role-badge-wrk-foreman-01',
    )[0];
    expect(foremanBadge).toBeDefined();
    expect(textContentOf(foremanBadge)).toBe('Foreman');
    expect(
      findElements(tree, (el) => el.props['data-testid'] === 'worker-role-badge-wrk-dev-02'),
    ).toHaveLength(0);

    // Spawn modal includes Role: Worker | Foreman selector
    const roleForemanBtn = findElements(
      tree,
      (el) => el.type === 'button' && el.props['data-testid'] === 'spawn-role-foreman',
    )[0];
    expect(roleForemanBtn).toBeDefined();
    (roleForemanBtn.props.onClick as () => void)();
    tree = harness.render();

    const spawnForm = findElements(
      tree,
      (el) => el.type === 'form' && renderToStaticMarkup(el).includes('Launch Machine'),
    )[0];
    (spawnForm.props.onSubmit as (e: { preventDefault: () => void }) => void)({
      preventDefault: () => {},
    });

    expect(onSpawnWorker).toHaveBeenCalledWith(
      expect.objectContaining({
        role: 'foreman',
        project_id: 'prj-1',
      }),
    );
    harness.unmount();
  });

  it('ExoRigApiClient sends role=foreman on spawnWorker and normalizes role from API responses', async () => {
    let sentBody: Record<string, unknown> = {};
    globalThis.fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      sentBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          worker: {
            workerId: 'wrk-f-api',
            name: 'api-foreman',
            agentProfile: 'claude-code',
            role: 'foreman',
            state: 'running',
            machineSpec: { os: 'linux', compute: 'cpu-small', display: 'headless' },
          },
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const client = new ExoRigApiClient({
      baseUrl: 'https://api.exorig.dev',
      accessToken: 'tok-owner',
      tenantId: 'tenant-1',
    });

    const input: SpawnWorkerInput = {
      project_id: 'prj-1',
      name: 'api-foreman',
      agent: 'claude-code',
      role: 'foreman',
      preset: '4c8g',
      provider: 'auto',
      os: 'linux',
      compute: 'cpu-small',
      display: 'headless',
      pricing: 'on-demand',
      scratch_nvme: false,
      ttl_idle_minutes: 20,
      ttl_max_minutes: 240,
    };

    const spawned = await client.spawnWorker(input);
    expect(sentBody.role).toBe('foreman');
    expect(spawned.role).toBe('foreman');
  });
});
