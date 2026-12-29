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

const ACTIVE_WORKER: WorkerRecord = {
  worker_id: 'wrk-w27',
  name: 'live-collab-01',
  tenant_id: 'tenant-1',
  agent: 'claude-code',
  actual_provider: 'aws-ec2',
  state: 'running',
  instance_type: 'c7i.2xlarge',
  hourly_rate_usd: 0.357,
  last_push_status: 'no_changes',
  last_pushed_branch: 'exorig/w27',
  active_turn: true,
  active_prompt: {
    prompt: 'Refactor auth middleware and run integration suite',
    preview: 'Refactor auth middleware',
    elapsed_sec: 95,
  },
  prompt_queue: [{ id: 'q1', prompt: 'Open PR after tests pass' }],
  spec: {
    os: 'linux',
    compute: 'cpu-large',
    display: 'headless',
    scratch_nvme: false,
    pricing: 'on-demand',
    image_id: '',
    vcpu: 8,
    memory_gb: 16,
    ttl_idle_minutes: 20,
    ttl_max_minutes: 240,
  },
  session_id: 'ses-w27',
  load_session_supported: true,
  snapshot_seq: 4,
  uptime_minutes: 22,
  gpu_paused: false,
  desktop_available: false,
  region: 'us-east-2',
};

describe('Wave 27 Live Collaboration — Interrupt, Steer, Active Prompt, Push Status, Merge Main & SSE', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('renders Interrupt, Steer, active running prompt, accurate push status badge, and Fetch / Merge main controls', async () => {
    const onInterruptWorker = vi.fn(async () => ({
      worker_id: 'wrk-w27',
      interrupted: true,
      active_turn: false,
      queue_depth: 1,
    }));
    const onSteerWorker = vi.fn(async () => ({
      worker_id: 'wrk-w27',
      steered: true,
      interrupted: true,
    }));
    const onSyncWorker = vi.fn(async () => ({
      ok: true,
      worker_id: 'wrk-w27',
      mode: 'merge',
      head_before: '1111111aaaa',
      head_after: '2222222bbbb',
      merged: true,
      conflict: false,
      message: 'Merged origin/main',
    }));

    const harness = mountComponent(WorkersGridPanel, {
      workers: [ACTIVE_WORKER],
      credentials: [],
      hardStopActive: false,
      onOpenDesktop: vi.fn(),
      onSnapshotAndSwitch: vi.fn(),
      onInterruptWorker,
      onSteerWorker,
      onSyncWorker,
      onQueuePrompt: vi.fn(),
      onStopWorker: vi.fn(),
      onResumeWorker: vi.fn(),
      onSpawnWorker: vi.fn(),
    });

    let tree = harness.render();
    const pushBadge = findElements(
      tree,
      (el) => el.props['data-testid'] === 'worker-push-status-wrk-w27',
    )[0];
    expect(pushBadge).toBeDefined();
    expect(textContentOf(pushBadge)).toContain('Up to date');

    const activePromptBanner = findElements(
      tree,
      (el) => el.props['data-testid'] === 'worker-active-prompt-wrk-w27',
    )[0];
    expect(activePromptBanner).toBeDefined();
    expect(textContentOf(activePromptBanner)).toContain('Running (1m 35s)');
    expect(textContentOf(activePromptBanner)).toContain('Refactor auth middleware');

    // Open More popover, then click Interrupt
    const moreToggle = findElements(
      tree,
      (el) => el.type === 'button' && el.props['data-testid'] === 'worker-more-toggle-wrk-w27',
    )[0];
    expect(moreToggle).toBeDefined();
    (moreToggle.props.onClick as () => void)();
    tree = harness.render();

    const interruptBtn = findElements(
      tree,
      (el) => el.type === 'button' && textContentOf(el).includes('Interrupt'),
    )[0];
    await (interruptBtn.props.onClick as () => Promise<void>)();
    tree = harness.render();
    expect(onInterruptWorker).toHaveBeenCalledWith('wrk-w27');
    expect(textContentOf(tree)).toContain('Interrupted active turn cleanly');

    // Open Message / Steer inline drawer & submit Steer
    const steerToggle = findElements(
      tree,
      (el) => el.type === 'button' && el.props['data-testid'] === 'worker-message-toggle-wrk-w27',
    )[0];
    expect(steerToggle).toBeDefined();
    (steerToggle.props.onClick as () => void)();
    tree = harness.render();

    const steerInput = findElements(
      tree,
      (el) => el.type === 'input' && String(el.props['aria-label'] ?? '').includes('Steer prompt'),
    )[0];
    (steerInput.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'Fix flaky auth test first' },
    });
    tree = harness.render();

    const steerForm = findElements(
      tree,
      (el) => el.props['data-testid'] === 'worker-steer-form-wrk-w27',
    )[0];
    await (steerForm.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({
      preventDefault: () => {},
    });
    expect(onSteerWorker).toHaveBeenCalledWith('wrk-w27', 'Fix flaky auth test first');

    // More popover is still open — click Merge main
    const mergeBtn = findElements(
      tree,
      (el) => el.type === 'button' && textContentOf(el).trim() === 'Merge main',
    )[0];
    await (mergeBtn.props.onClick as () => Promise<void>)();
    tree = harness.render();
    expect(onSyncWorker).toHaveBeenCalledWith('wrk-w27', 'merge');
    expect(textContentOf(tree)).toContain('1111111 -> 2222222');
    harness.unmount();
  });

  it('wires ExoRigApiClient interruptWorker, steerWorker, syncWorker mode/ref, and subscribeEvents SSE stream', async () => {
    const calls: Array<{ url: string; body?: Record<string, unknown> }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      calls.push({ url, body });

      if (url.endsWith('/api/v1/events')) {
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(': ping\n\n'));
            controller.enqueue(
              encoder.encode(
                'event: turn_completed\ndata: {"type":"turn_completed","worker_id":"wrk-w27","summary":"Green build"}\n\n',
              ),
            );
            controller.close();
          },
        });
        return { ok: true, status: 200, body: stream };
      }
      if (url.endsWith('/interrupt')) {
        const obj = { worker_id: 'wrk-w27', interrupted: true, active_turn: false, queue_depth: 0 };
        return { ok: true, status: 200, json: async () => obj, text: async () => JSON.stringify(obj) };
      }
      if (url.endsWith('/steer')) {
        const obj = { worker_id: 'wrk-w27', steered: true, interrupted: true, stop_reason: 'end_turn' };
        return { ok: true, status: 200, json: async () => obj, text: async () => JSON.stringify(obj) };
      }
      const syncObj = {
        ok: true,
        worker_id: 'wrk-w27',
        mode: 'rebase',
        rebased: true,
        head_before: 'aaa1111',
        head_after: 'bbb2222',
      };
      return { ok: true, status: 200, json: async () => syncObj, text: async () => JSON.stringify(syncObj) };
    }) as unknown as typeof fetch;

    const client = new ExoRigApiClient({
      baseUrl: 'https://api.example.invalid',
      accessToken: 'tok-w27',
      tenantId: 'tenant-1',
    });

    const intRes = await client.interruptWorker('wrk-w27');
    expect(intRes.interrupted).toBe(true);

    const steerRes = await client.steerWorker('wrk-w27', 'Prioritize tests', { effort: 'high' });
    expect(steerRes.steered).toBe(true);

    const syncRes = await client.syncWorker('wrk-w27', { mode: 'rebase', ref: 'main' });
    expect(syncRes.rebased).toBe(true);
    expect(calls[2].body).toEqual({ mode: 'rebase', ref: 'main' });

    const received: Array<{ type: string; worker_id?: string; summary?: string }> = [];
    const unsubscribe = client.subscribeEvents((ev) => {
      received.push({ type: ev.type, worker_id: ev.worker_id, summary: ev.summary });
    });
    await new Promise((r) => setTimeout(r, 20));
    unsubscribe();

    expect(received).toEqual([
      { type: 'turn_completed', worker_id: 'wrk-w27', summary: 'Green build' },
    ]);
  });
});
