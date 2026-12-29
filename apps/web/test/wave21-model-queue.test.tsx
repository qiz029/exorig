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

describe('Wave 21 Model & Effort Selectors, Auto-Push, and Prompt Queue UX', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('selects Model, Reasoning Effort, and Auto-Push options in + New Agent modal and submits them on spawn', () => {
    const onSpawnWorker = vi.fn();
    const harness = mountComponent(WorkersGridPanel, {
      workers: [],
      credentials: [],
      activeProjectId: 'prj-1',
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
      hardStopActive: false,
      externalOpenSpawn: false,
      onOpenDesktop: () => {},
      onSnapshotAndSwitch: () => {},
      onStopWorker: () => {},
      onResumeWorker: () => {},
      onSpawnWorker,
    });

    // Pick model claude-opus-4-7
    const modelSelect = findElements(
      tree,
      (el) => el.type === 'select' && el.props['aria-label'] === 'Model',
    )[0];
    expect(modelSelect).toBeDefined();
    (modelSelect.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'claude-opus-4-7' },
    });
    tree = harness.render();

    // Pick Reasoning Effort = High
    const highBtn = findElements(
      tree,
      (el) => el.type === 'button' && textContentOf(el).trim() === 'High',
    )[0];
    expect(highBtn).toBeDefined();
    (highBtn.props.onClick as () => void)();
    tree = harness.render();

    // Expand Advanced -> fill Auto-Push Branch + Committed changes only
    const advBtn = findElements(
      tree,
      (el) => el.type === 'button' && textContentOf(el).includes('Advanced compute'),
    )[0];
    (advBtn.props.onClick as () => void)();
    tree = harness.render();

    const autoPushInput = findElements(
      tree,
      (el) => el.type === 'input' && el.props['aria-label'] === 'Auto-Push Branch',
    )[0];
    expect(autoPushInput).toBeDefined();
    (autoPushInput.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'exorig/w21-auto' },
    });
    tree = harness.render();

    const committedOnlyCheckbox = findElements(
      tree,
      (el) => el.type === 'input' && el.props.type === 'checkbox',
    ).pop();
    expect(committedOnlyCheckbox).toBeDefined();
    (committedOnlyCheckbox!.props.onChange as (e: { target: { checked: boolean } }) => void)({
      target: { checked: true },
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
        agent: 'claude-code',
        model: 'claude-opus-4-7',
        effort: 'high',
        auto_push_branch: 'exorig/w21-auto',
        auto_push_committed_only: true,
      }),
    );
    harness.unmount();
  });

  it('displays model/effort badge, N queued badge, and allows enqueuing and clearing prompts on active worker cards', async () => {
    const worker: WorkerRecord = {
      worker_id: 'wrk-q1',
      project_id: 'prj-1',
      name: 'queue-worker',
      tenant_id: 'tenant-1',
      agent: 'claude-code',
      model: 'claude-opus-4-7',
      effort: 'high',
      state: 'running',
      instance_type: 'modal-cpu-4',
      hourly_rate_usd: 0.18,
      spec: { os: 'linux', compute: 'cpu-small', display: 'headless', machine_preset: 'code-cpu' },
      session_id: 'sess-q1',
      load_session_supported: true,
      snapshot_seq: 2,
      uptime_minutes: 10,
      gpu_paused: false,
      desktop_available: false,
      region: 'us-east-2',
      prompt_queue: [
        { id: 'q-1', prompt: 'Implement module A' },
        { id: 'q-2', prompt: 'Run full test suite' },
      ],
    };

    const onQueuePrompt = vi.fn().mockResolvedValue(undefined);
    const onClearQueue = vi.fn().mockResolvedValue(undefined);

    const harness = mountComponent(WorkersGridPanel, {
      workers: [worker],
      credentials: [],
      activeProjectId: 'prj-1',
      hardStopActive: false,
      onOpenDesktop: () => {},
      onSnapshotAndSwitch: () => {},
      onQueuePrompt,
      onClearQueue,
      onStopWorker: () => {},
      onResumeWorker: () => {},
      onSpawnWorker: () => {},
    });

    let tree = harness.render();
    const initialText = textContentOf(tree);
    expect(initialText).toContain('claude-opus-4-7 · high');
    expect(initialText).toContain('2 queued');

    // Open More popover, then Queue drawer
    const moreBtn = findElements(
      tree,
      (el) => el.type === 'button' && el.props['data-testid'] === 'worker-more-toggle-wrk-q1',
    )[0];
    expect(moreBtn).toBeDefined();
    (moreBtn.props.onClick as () => void)();
    tree = harness.render();

    const queueBtn = findElements(
      tree,
      (el) => el.type === 'button' && textContentOf(el).trim() === 'Queue (2)',
    )[0];
    expect(queueBtn).toBeDefined();
    (queueBtn.props.onClick as () => void)();
    tree = harness.render();

    const queueInput = findElements(
      tree,
      (el) => el.type === 'input' && el.props['aria-label'] === 'Queue prompt for queue-worker',
    )[0];
    expect(queueInput).toBeDefined();
    (queueInput.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'Push clean branch' },
    });
    tree = harness.render();

    const queueForm = findElements(
      tree,
      (el) => el.type === 'form' && textContentOf(el).includes('Enqueue'),
    )[0];
    await (queueForm.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({
      preventDefault: () => {},
    });
    expect(onQueuePrompt).toHaveBeenCalledWith('wrk-q1', 'Push clean branch');

    const clearBtn = findElements(
      tree,
      (el) => el.type === 'button' && textContentOf(el).trim() === 'Clear Queue',
    )[0];
    expect(clearBtn).toBeDefined();
    await (clearBtn.props.onClick as () => Promise<void>)();
    expect(onClearQueue).toHaveBeenCalledWith('wrk-q1');

    harness.unmount();
  });

  it('sends Wave 21 model, effort, auto_push_branch, and queue API calls from ExoRigApiClient', async () => {
    const requests: Array<{ url: string; method: string; body?: string }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      requests.push({ url, method, body: typeof init?.body === 'string' ? init.body : undefined });
      if (url.endsWith('/api/v1/workers/wrk-1/queue') && method === 'POST') {
        return new Response(
          JSON.stringify({
            worker_id: 'wrk-1',
            queued: 1,
            queue: [{ id: 'q1', prompt: 'Step 1', queuedAt: '2026-12-24T17:20:00Z' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/v1/workers/wrk-1/queue') && method === 'DELETE') {
        return new Response(
          JSON.stringify({ worker_id: 'wrk-1', cleared: 1, queue: [] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          worker: {
            id: 'wrk-1',
            state: 'booting',
            agentProfile: 'claude-code',
            model: 'claude-opus-4-7',
            effort: 'high',
            autoPushBranch: 'exorig/auto',
            autoPushCommittedOnly: true,
            promptQueue: [{ id: 'q1', prompt: 'Step 1', queuedAt: '2026-12-24T17:20:00Z' }],
          },
        }),
        { status: 202, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    const client = new ExoRigApiClient({ baseUrl: 'https://api.exorig.dev', accessToken: 'tok' });
    const created = await client.spawnWorker({
      name: 'w21-agent',
      agent: 'claude-code',
      model: 'claude-opus-4-7',
      effort: 'high',
      auto_push_branch: 'exorig/auto',
      auto_push_committed_only: true,
      preset: 'code-cpu',
      provider: 'auto',
      os: 'linux',
      compute: 'cpu-small',
      display: 'headless',
      pricing: 'spot',
      scratch_nvme: false,
      ttl_idle_minutes: 20,
      ttl_max_minutes: 240,
    });
    expect(created.model).toBe('claude-opus-4-7');
    expect(created.effort).toBe('high');
    expect(created.auto_push_branch).toBe('exorig/auto');
    expect(created.auto_push_committed_only).toBe(true);
    expect(created.prompt_queue).toHaveLength(1);

    const qAdd = await client.queueWorkerPrompts('wrk-1', ['Step 1']);
    expect(qAdd.queued).toBe(1);
    const qClear = await client.clearWorkerQueue('wrk-1');
    expect(qClear.cleared).toBe(1);
  });
});
