import React from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExoRigApiClient } from '../src/api/client';
import { DocsPage } from '../src/components/DocsPage';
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

describe('P0-3 Safe Push Defaults — Web Console, API Client & Migration Docs', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('defaults manual Push to committed_only=true, create_pr=false and allows opting into Open PR via More', async () => {
    const worker: WorkerRecord = {
      worker_id: 'wrk-p03-web',
      project_id: 'prj-1',
      name: 'safe-dev',
      tenant_id: 'tenant-1',
      agent: 'claude-code',
      state: 'running',
      instance_type: 'c7i.xlarge',
      hourly_rate_usd: 0.18,
      spec: { os: 'linux', compute: 'cpu-small', display: 'headless', machine_preset: '4c8g' },
      session_id: 'sess-p03',
      load_session_supported: true,
      snapshot_seq: 1,
      uptime_minutes: 5,
      gpu_paused: false,
      desktop_available: false,
      region: 'us-east-2',
    };

    const onPushWorker = vi.fn().mockResolvedValue({
      status: 'pushed',
      branch: 'exorig/wrk-p03-web',
      target_branch: 'exorig/wrk-p03-web',
      commits_to_push: 2,
      uncommitted_files_count: 0,
      create_pr: false,
    });

    const harness = mountComponent(WorkersGridPanel, {
      workers: [worker],
      credentials: [],
      activeProjectId: 'prj-1',
      hardStopActive: false,
      onOpenDesktop: vi.fn(),
      onSnapshotAndSwitch: vi.fn(),
      onPushWorker,
      onStopWorker: vi.fn(),
      onResumeWorker: vi.fn(),
      onSpawnWorker: vi.fn(),
    });

    let tree = harness.render();

    // Default Push sends safe flags: committed_only=true, create_pr=false
    const pushBtn = findElements(
      tree,
      (el) => el.type === 'button' && textContentOf(el).trim() === 'Push',
    )[0];
    expect(pushBtn).toBeDefined();
    await (pushBtn.props.onClick as () => Promise<void>)();
    expect(onPushWorker).toHaveBeenCalledWith('wrk-p03-web', {
      committed_only: true,
      create_pr: false,
    });

    // Open More -> toggle Open PR on push -> Push now opts into create_pr=true
    const moreBtn = findElements(
      tree,
      (el) => el.type === 'button' && el.props['data-testid'] === 'worker-more-toggle-wrk-p03-web',
    )[0];
    (moreBtn.props.onClick as () => void)();
    tree = harness.render();

    const prCheckbox = findElements(
      tree,
      (el) => el.type === 'input' && el.props['data-testid'] === 'worker-push-pr-toggle-wrk-p03-web',
    )[0];
    expect(prCheckbox).toBeDefined();
    expect(prCheckbox.props.checked).toBe(false);
    (prCheckbox.props.onChange as (e: { target: { checked: boolean } }) => void)({
      target: { checked: true },
    });
    tree = harness.render();

    const pushPrBtn = findElements(
      tree,
      (el) => el.type === 'button' && textContentOf(el).trim() === 'Push + PR',
    )[0];
    expect(pushPrBtn).toBeDefined();
    await (pushPrBtn.props.onClick as () => Promise<void>)();
    expect(onPushWorker).toHaveBeenLastCalledWith('wrk-p03-web', {
      committed_only: true,
      create_pr: true,
    });

    harness.unmount();
  });

  it('defaults Spawn modal Auto-Push Committed Only ON and Auto-open PR OFF', () => {
    const onSpawnWorker = vi.fn();
    const harness = mountComponent(WorkersGridPanel, {
      workers: [],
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

    const advBtn = findElements(
      tree,
      (el) => el.type === 'button' && textContentOf(el).includes('Advanced compute'),
    )[0];
    (advBtn.props.onClick as () => void)();
    tree = harness.render();

    const branchInput = findElements(
      tree,
      (el) => el.type === 'input' && el.props['aria-label'] === 'Auto-Push Branch',
    )[0];
    const committedCheckbox = findElements(
      tree,
      (el) => el.type === 'input' && el.props['data-testid'] === 'spawn-auto-push-committed-only',
    )[0];
    const createPrCheckbox = findElements(
      tree,
      (el) => el.type === 'input' && el.props['data-testid'] === 'spawn-auto-push-create-pr',
    )[0];

    expect(committedCheckbox.props.checked).toBe(true);
    expect(createPrCheckbox.props.checked).toBe(false);

    (branchInput.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'exorig/safe-auto' },
    });
    tree = harness.render();

    const form = findElements(
      tree,
      (el) => el.type === 'form' && textContentOf(el).includes('Launch Machine'),
    )[0];
    (form.props.onSubmit as (e: { preventDefault: () => void }) => void)({
      preventDefault: () => {},
    });

    expect(onSpawnWorker).toHaveBeenCalledWith(
      expect.objectContaining({
        auto_push_branch: 'exorig/safe-auto',
        auto_push_committed_only: true,
        auto_push_create_pr: false,
      }),
    );
    harness.unmount();
  });

  it('ExoRigApiClient.pushWorker defaults to committed_only=true, include_dirty=false, create_pr=false and parses dry_run summary', async () => {
    let sentBody: Record<string, unknown> = {};
    globalThis.fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      sentBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          status: 'dry_run',
          dry_run: true,
          target_branch: 'feat/p03',
          branch: 'feat/p03',
          commits_to_push: 2,
          uncommitted_files_count: 1,
          include_dirty: false,
          create_pr: false,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const client = new ExoRigApiClient({
      baseUrl: 'https://api.exorig.dev',
      accessToken: 'tok',
      tenantId: 'tenant-1',
    });

    const res = await client.pushWorker('wrk-1', { dry_run: true });
    expect(sentBody.committed_only).toBe(true);
    expect(sentBody.include_dirty).toBe(false);
    expect(sentBody.create_pr).toBe(false);
    expect(sentBody.dry_run).toBe(true);
    expect(res.target_branch).toBe('feat/p03');
    expect(res.commits_to_push).toBe(2);
    expect(res.uncommitted_files_count).toBe(1);
    expect(res.dry_run).toBe(true);
  });

  it('documents P0-3 migration from old push behavior in llms.txt, skill.md, and DocsPage', () => {
    const llms = readFileSync(resolve(__dirname, '../public/llms.txt'), 'utf-8');
    const skill = readFileSync(resolve(__dirname, '../public/skill.md'), 'utf-8');
    const docsHtml = renderToStaticMarkup(
      React.createElement(DocsPage, { isAuthenticated: true, onBackToConsole: () => {} }),
    );
    expect(llms).toContain('exorig worker push <id> --include-dirty --pr');
    expect(skill).toContain('exorig worker push <id> --include-dirty --pr');
    expect(docsHtml).toContain('--include-dirty --pr');
  });
});
