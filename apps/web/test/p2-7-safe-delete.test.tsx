import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, ExoRigApiClient } from '../src/api/client';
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

describe('P2-7 Safe Worker Delete — Unpushed Commits Guard & Verified Cleanup', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('displays inline unpushed commits warning on 409 and calls onDeleteWorker with force=true when confirmed', async () => {
    const runningWorker: WorkerRecord = {
      worker_id: 'wrk-p27-web',
      project_id: 'prj-1',
      name: 'dirty-worker',
      tenant_id: 'tenant-1',
      agent: 'claude-code',
      state: 'running',
      instance_type: 'c7i.xlarge',
      hourly_rate_usd: 0.18,
      spec: { os: 'linux', compute: 'cpu-small', display: 'headless', machine_preset: '4c8g' },
      session_id: 'sess-p27',
      load_session_supported: true,
      snapshot_seq: 1,
      uptime_minutes: 12,
      gpu_paused: false,
      desktop_available: false,
      region: 'us-east-2',
    };

    const onDeleteWorker = vi.fn(async (_workerId: string, opts?: { force?: boolean }) => {
      if (!opts?.force) {
        throw new ApiError(409, 'Unpushed commits present', {
          code: 'unpushed_commits_present',
          details: {
            worker_id: 'wrk-p27-web',
            branch: 'feat/p27-ui',
            count: 2,
            commits: [
              { hash: '111aaaa', short_hash: '111aaaa', subject: 'feat: wire safe delete' },
              { hash: '222bbbb', short_hash: '222bbbb', subject: 'test: add cleanup specs' },
            ],
          },
        });
      }
    });

    const harness = mountComponent(WorkersGridPanel, {
      workers: [runningWorker],
      credentials: [],
      activeProjectId: 'prj-1',
      hardStopActive: false,
      onOpenDesktop: vi.fn(),
      onSnapshotAndSwitch: vi.fn(),
      onDeleteWorker,
      onStopWorker: vi.fn(),
      onResumeWorker: vi.fn(),
      onSpawnWorker: vi.fn(),
    });

    let tree = harness.render();

    // Open More -> click Delete on running worker -> triggers 409 unpushed commits warning
    const moreBtn = findElements(
      tree,
      (el) => el.type === 'button' && el.props['data-testid'] === 'worker-more-toggle-wrk-p27-web',
    )[0];
    (moreBtn.props.onClick as () => void)();
    tree = harness.render();

    const delBtn = findElements(
      tree,
      (el) => el.type === 'button' && el.props['data-testid'] === 'worker-more-delete-wrk-p27-web',
    )[0];
    expect(delBtn).toBeDefined();
    await (delBtn.props.onClick as () => Promise<void>)();
    tree = harness.render();

    const warningBox = findElements(
      tree,
      (el) => el.props['data-testid'] === 'worker-unpushed-delete-warning-wrk-p27-web',
    )[0];
    expect(warningBox).toBeDefined();
    const warnText = textContentOf(warningBox);
    expect(warnText).toContain('2 unpushed commits');
    expect(warnText).toContain('feat/p27-ui');
    expect(warnText).toContain('111aaaa');
    expect(warnText).toContain('feat: wire safe delete');
    expect(warnText).toContain('Force Delete (discard commits)');

    // Click Force Delete (discard commits) -> calls onDeleteWorker with { force: true }
    const forceBtn = findElements(
      tree,
      (el) => el.type === 'button' && el.props['data-testid'] === 'worker-force-delete-wrk-p27-web',
    )[0];
    await (forceBtn.props.onClick as () => Promise<void>)();
    tree = harness.render();

    expect(onDeleteWorker).toHaveBeenNthCalledWith(1, 'wrk-p27-web');
    expect(onDeleteWorker).toHaveBeenNthCalledWith(2, 'wrk-p27-web', { force: true });
    expect(
      findElements(
        tree,
        (el) => el.props['data-testid'] === 'worker-unpushed-delete-warning-wrk-p27-web',
      ),
    ).toHaveLength(0);
    harness.unmount();
  });

  it('ExoRigApiClient.deleteWorker exposes ApiError details on 409 and sends ?force=true when forced', async () => {
    const calledUrls: string[] = [];
    globalThis.fetch = vi.fn(async (url: RequestInfo | URL) => {
      const u = String(url);
      calledUrls.push(u);
      if (!u.includes('force=true')) {
        return new Response(
          JSON.stringify({
            error: 'unpushed_commits_present',
            message: 'Unpushed commits present',
            details: {
              worker_id: 'wrk-1',
              branch: 'feat/x',
              count: 1,
              commits: [{ hash: 'abc1234', short_hash: 'abc1234', subject: 'wip' }],
            },
          }),
          { status: 409, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          status: 'deleted',
          worker_id: 'wrk-1',
          force: true,
          cleanup_verified: true,
          instance_state: 'terminated',
          deleted_volume_ids: ['vol-abc'],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const client = new ExoRigApiClient({
      baseUrl: 'https://api.exorig.dev',
      accessToken: 'tok',
      tenantId: 'tenant-1',
    });

    let caught: unknown;
    try {
      await client.deleteWorker('wrk-1');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ApiError);
    const apiErr = caught as ApiError;
    expect(apiErr.status).toBe(409);
    expect(apiErr.code).toBe('unpushed_commits_present');
    expect((apiErr.details as { count: number }).count).toBe(1);

    const res = await client.deleteWorker('wrk-1', { force: true });
    expect(calledUrls[1]).toBe('https://api.exorig.dev/api/v1/workers/wrk-1?force=true');
    expect(res.cleanup_verified).toBe(true);
    expect(res.deleted_volume_ids).toEqual(['vol-abc']);
  });
});
