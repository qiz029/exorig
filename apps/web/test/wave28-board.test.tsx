import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExoRigApiClient } from '../src/api/client';
import { BoardPanel } from '../src/components/BoardPanel';
import type { AccountOverviewResponse, BoardEvent, BoardStateResponse } from '../src/types/exorig';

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

const SAMPLE_BOARD_STATE: BoardStateResponse = {
  project_id: 'prj-board',
  head_seq: 12,
  current_round: 2,
  round_state: { round: 2, paused: false, budget_usd: 50, spent_usd: 6.5 },
  counts: { open: 1, in_progress: 1, pending_review: 1, approved: 3, rejected: 0, cancelled: 0 },
  open_tasks: [
    {
      task_id: 'tsk-open',
      title: 'Add CLI flag',
      description: 'Wire --round',
      status: 'open',
      round: 2,
      base_revision: 'rev-10',
      lock_paths: ['assets/scene.bin'],
    },
  ],
  in_progress_tasks: [
    {
      task_id: 'tsk-prog',
      title: 'Implement store',
      status: 'claimed',
      owner_worker_id: 'wrk-101',
      lease_expires_at: '2026-12-27T15:30:00Z',
    },
  ],
  pending_review_tasks: [
    {
      task_id: 'tsk-rev',
      title: 'Build BoardPanel',
      status: 'submitted',
      branch: 'exorig/board-ui',
      base_revision: 'rev-10',
      submitted_revision: 'rev-12',
      summary: 'Implemented 3-column board + event feed',
      artifact_urls: ['https://s3.example/board-preview.png'],
    },
  ],
  active_locks: [
    {
      path: 'assets/scene.bin',
      owner_worker_id: 'wrk-101',
      task_id: 'tsk-prog',
      lease_expires_at: '2026-12-27T15:30:00Z',
    },
  ],
};

const SAMPLE_EVENTS: BoardEvent[] = [
  {
    seq: 11,
    timestamp: '2026-12-27T14:20:00Z',
    type: 'task.submitted',
    actor_id: 'wrk-102',
    actor_role: 'worker',
    task_id: 'tsk-rev',
    summary: 'Ready for review',
  },
];

const SAMPLE_OVERVIEW: AccountOverviewResponse = {
  tenant_id: 'tenant-w28',
  max_concurrent_machines: 100,
  running_machines: 3,
  budget_usd_monthly: 500,
  spent_usd_monthly: 24.5,
  hard_stop_triggered: false,
  projects: [
    {
      project_id: 'prj-board',
      name: 'Core Platform',
      current_round: 2,
      paused: false,
      round_budget_usd: 50,
      round_spent_usd: 6.5,
      running_workers: 2,
      open_tasks: 1,
      in_progress_tasks: 1,
      pending_review_tasks: 1,
      head_seq: 12,
    },
  ],
};

describe('Wave 28 Project Coordination Board & Account Overview', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('renders 3-column projected tasks, numeric-safe round budget, Approve/Reject review, New Task modal, Event Feed, and Account Overview', async () => {
    const onFetchBoardState = vi.fn(async () => SAMPLE_BOARD_STATE);
    const onFetchBoardEvents = vi.fn(async () => ({ events: SAMPLE_EVENTS, head_seq: 12 }));
    const onPostBoardNote = vi.fn(async (_pid: string, message: string) => ({
      seq: 13,
      timestamp: '2026-12-27T14:25:00Z',
      type: 'note',
      actor_id: 'owner@example.com',
      actor_role: 'owner' as const,
      message,
    }));
    const onCreateTask = vi.fn(async (_pid: string, input: { title: string }) => ({
      task_id: 'tsk-new',
      title: input.title,
      status: 'open',
    }));
    const onReviewTask = vi.fn(async (_pid: string, taskId: string, decision: string) => ({
      task_id: taskId,
      title: taskId,
      status: decision,
    }));
    const onManageRound = vi.fn(async () => {});
    const onReleaseLock = vi.fn(async () => {});
    const onFetchAccountOverview = vi.fn(async () => SAMPLE_OVERVIEW);

    const harness = mountComponent(BoardPanel, {
      projectId: 'prj-board',
      projectName: 'Core Platform',
      onFetchBoardState,
      onFetchBoardEvents,
      onPostBoardNote,
      onCreateTask,
      onReviewTask,
      onManageRound,
      onReleaseLock,
      onFetchAccountOverview,
    });

    harness.render();
    await new Promise((r) => setTimeout(r, 15));
    let tree = harness.render();

    const fullText = textContentOf(tree);
    expect(fullText).toContain('Round #2 · Active');
    expect(fullText).toContain('Add CLI flag');
    expect(fullText).toContain('wrk-101');
    expect(fullText).toContain('Build BoardPanel');
    expect(fullText).toContain('Artifact #1');
    expect(fullText).toContain('base rev-10');
    expect(fullText).toContain('rev rev-12');
    expect(fullText).toContain('Active Exclusive Path Locks');
    expect(fullText).toContain('assets/scene.bin');
    expect(fullText).toContain('Machines: 3 / 100');
    expect(fullText).toContain('Core Platform');

    // Release active lock
    const releaseLockBtn = findElements(
      tree,
      (el) => el.type === 'button' && textContentOf(el).includes('Release'),
    )[0];
    await (releaseLockBtn.props.onClick as () => Promise<void>)();
    expect(onReleaseLock).toHaveBeenCalledWith('prj-board', 'assets/scene.bin');

    // Round Budget uses type="text" inputMode="numeric" (never type="number")
    const budgetInput = findElements(
      tree,
      (el) => el.type === 'input' && el.props['aria-label'] === 'Round Budget (USD)',
    )[0];
    expect(budgetInput.props.type).toBe('text');
    expect(budgetInput.props.inputMode).toBe('numeric');
    (budgetInput.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: '80' },
    });
    tree = harness.render();

    const budgetForm = findElements(
      tree,
      (el) => el.type === 'form' && textContentOf(el).includes('Set Budget'),
    )[0];
    await (budgetForm.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({
      preventDefault: () => {},
    });
    expect(onManageRound).toHaveBeenCalledWith('prj-board', {
      action: 'set_budget',
      budget_usd: 80,
    });

    // Click Approve on pending review task
    const approveBtn = findElements(
      tree,
      (el) => el.type === 'button' && textContentOf(el).includes('Approve'),
    )[0];
    await (approveBtn.props.onClick as () => Promise<void>)();
    expect(onReviewTask).toHaveBeenCalledWith('prj-board', 'tsk-rev', 'approved', undefined, {
      commit: 'rev-12',
    });

    // Open New Task modal & submit
    const newTaskBtn = findElements(
      tree,
      (el) => el.type === 'button' && textContentOf(el).includes('New Task'),
    )[0];
    (newTaskBtn.props.onClick as () => void)();
    tree = harness.render();

    const titleInput = findElements(
      tree,
      (el) => el.type === 'input' && el.props['aria-label'] === 'Task Title',
    )[0];
    (titleInput.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'Verify SSE stream' },
    });
    const baseRevInput = findElements(
      tree,
      (el) => el.type === 'input' && el.props['aria-label'] === 'Base Revision',
    )[0];
    (baseRevInput.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'rev-15' },
    });
    const lockPathsInput = findElements(
      tree,
      (el) => el.type === 'input' && el.props['aria-label'] === 'Exclusive Lock Paths',
    )[0];
    (lockPathsInput.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'assets/a.bin, assets/b.bin' },
    });
    tree = harness.render();

    const createForm = findElements(
      tree,
      (el) => el.type === 'form' && textContentOf(el).includes('Create Task'),
    )[0];
    await (createForm.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({
      preventDefault: () => {},
    });
    expect(onCreateTask).toHaveBeenCalledWith('prj-board', {
      title: 'Verify SSE stream',
      base_revision: 'rev-15',
      lock_paths: ['assets/a.bin', 'assets/b.bin'],
    });
    harness.unmount();
  });

  it('wires ExoRigApiClient board endpoints, subscribeBoardEvents SSE stream, and getAccountOverview', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/board/stream')) {
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(': ping\n\n'));
            controller.enqueue(
              encoder.encode(
                'data: {"seq":14,"timestamp":"2026-12-27T14:30:00Z","type":"note","actor_id":"wrk-1","actor_role":"worker","message":"Stream OK"}\n\n',
              ),
            );
            controller.close();
          },
        });
        return { ok: true, status: 200, body: stream };
      }
      if (url.endsWith('/api/v1/account/overview')) {
        return {
          ok: true,
          status: 200,
          json: async () => SAMPLE_OVERVIEW,
          text: async () => JSON.stringify(SAMPLE_OVERVIEW),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => SAMPLE_BOARD_STATE,
        text: async () => JSON.stringify(SAMPLE_BOARD_STATE),
      };
    }) as unknown as typeof fetch;

    const client = new ExoRigApiClient({
      baseUrl: 'https://api.example.invalid',
      accessToken: 'tok-w28',
      tenantId: 'tenant-w28',
    });

    const st = await client.getBoardState('prj-board');
    expect(st.head_seq).toBe(12);

    const ov = await client.getAccountOverview();
    expect(ov.max_concurrent_machines).toBe(100);

    const streamed: BoardEvent[] = [];
    const unsub = client.subscribeBoardEvents('prj-board', 12, (ev) => streamed.push(ev));
    await new Promise((r) => setTimeout(r, 20));
    unsub();
    expect(streamed).toHaveLength(1);
    expect(streamed[0].seq).toBe(14);
    expect(streamed[0].message).toBe('Stream OK');
  });
});
