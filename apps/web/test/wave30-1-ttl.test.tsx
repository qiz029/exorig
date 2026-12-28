import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExoRigApiClient } from '../src/api/client';
import { WorkersGridPanel } from '../src/components/WorkersGridPanel';
import type { WorkerRecord } from '../src/types/exorig';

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

describe('Wave 30.1 Worker TTL Badge & +2h Dynamic Extend', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('renders amber low-TTL badge (<=15m) and invokes onExtendWorkerTtl(+120m) on +2h button click', async () => {
    const lowDeadline = new Date(Date.now() + 10 * 60_000).toISOString();
    const worker: WorkerRecord = {
      worker_id: 'wrk-ttl-ui',
      project_id: 'prj-1',
      name: 'agent-ttl',
      tenant_id: 'tenant-1',
      agent: 'claude-code',
      state: 'running',
      instance_type: 'c7i.2xlarge',
      hourly_rate_usd: 0.36,
      deadline_at: lowDeadline,
      ttl_warning_sent_at: new Date().toISOString(),
      spec: {
        os: 'linux',
        compute: 'cpu-large',
        display: 'headless',
        pricing: 'on-demand',
        scratch_nvme: false,
        ttl_idle_minutes: 20,
        ttl_max_minutes: 240,
      },
      session_id: 'sess-ttl',
      load_session_supported: true,
      snapshot_seq: 1,
      uptime_minutes: 230,
      gpu_paused: false,
      desktop_available: false,
      region: 'us-east-2',
    };

    const onExtendWorkerTtl = vi.fn(async () => {});
    const harness = mountComponent(WorkersGridPanel, {
      workers: [worker],
      credentials: [],
      activeProjectId: 'prj-1',
      hardStopActive: false,
      onOpenDesktop: vi.fn(),
      onSnapshotAndSwitch: vi.fn(),
      onStopWorker: vi.fn(),
      onResumeWorker: vi.fn(),
      onSpawnWorker: vi.fn(),
      onExtendWorkerTtl,
    });

    const tree = harness.render();
    const badge = findElements(
      tree,
      (el) => el.props['data-testid'] === 'worker-ttl-badge-wrk-ttl-ui',
    )[0];
    expect(badge).toBeDefined();
    expect(String(badge.props.className)).toContain('amber');
    expect(textContentOf(badge)).toContain('left');

    const extendBtn = findElements(
      tree,
      (el) => el.props['data-testid'] === 'worker-extend-ttl-wrk-ttl-ui',
    )[0];
    expect(extendBtn).toBeDefined();
    expect(textContentOf(extendBtn)).toBe('+2h');
    (extendBtn.props.onClick as () => void)();
    expect(onExtendWorkerTtl).toHaveBeenCalledWith('wrk-ttl-ui', 120);
    harness.unmount();
  });

  it('wires ExoRigApiClient.extendWorkerTtl and getWorkerTtl (with active_task_leases)', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/extend')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            worker_id: 'wrk-ttl-ui',
            deadline_at: '2026-12-28T08:00:00Z',
            ttl_max_minutes: 360,
            ttl_idle_minutes: 20,
            remaining_seconds: 7200,
            remaining_minutes: 120,
            warning_sent: false,
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          worker_id: 'wrk-ttl-ui',
          deadline_at: '2026-12-28T06:00:00Z',
          ttl_max_minutes: 240,
          ttl_idle_minutes: 20,
          remaining_seconds: 600,
          remaining_minutes: 10,
          warning_sent: true,
          active_task_leases: [
            {
              task_id: 'tsk-1',
              title: 'Run checks',
              round: 1,
              lease_expires_at: '2026-12-28T05:55:00Z',
              remaining_seconds: 300,
            },
          ],
        }),
      };
    }) as unknown as typeof fetch;

    const client = new ExoRigApiClient({
      baseUrl: 'https://api.example.invalid',
      accessToken: 'tok-301',
      tenantId: 'tenant-301',
    });

    const ttl = await client.getWorkerTtl('wrk-ttl-ui');
    expect(ttl.remaining_minutes).toBe(10);
    expect(ttl.active_task_leases?.[0]?.task_id).toBe('tsk-1');

    const ext = await client.extendWorkerTtl('wrk-ttl-ui', { add_minutes: 120 });
    expect(ext.ttl_max_minutes).toBe(360);
    expect(ext.warning_sent).toBe(false);
  });
});
