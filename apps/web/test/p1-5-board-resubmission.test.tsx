import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExoRigApiClient } from '../src/api/client';
import { BoardPanel } from '../src/components/BoardPanel';
import type { BoardStateResponse } from '../src/types/exorig';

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

describe('P1-5 Task Resubmission History & Revision-Pinned Approval — Web Console', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('renders rev #N badge + submission history summary and pins Approve to latest_revision & commit', async () => {
    const boardState: BoardStateResponse = {
      project_id: 'prj-p15',
      head_seq: 12,
      current_round: 2,
      counts: { open: 0, in_progress: 0, pending_review: 1, approved: 0, rejected: 0, cancelled: 0 },
      open_tasks: [],
      in_progress_tasks: [],
      pending_review_tasks: [
        {
          task_id: 'tsk-rev-1',
          project_id: 'prj-p15',
          title: 'Fix auth race',
          status: 'submitted',
          branch: 'exorig/fix-auth',
          commit: 'def5678901',
          submitted_revision: 'def5678901',
          latest_revision: 2,
          submitted_by: 'wrk-1',
          summary: 'Fixed lock ordering and added regression test.',
          submission_history: [
            {
              revision: 1,
              submitted_by: 'wrk-1',
              submitted_at: '2026-12-28T20:00:00Z',
              summary: 'Initial lock patch',
              commit: 'aaa1111000',
            },
            {
              revision: 2,
              submitted_by: 'wrk-1',
              submitted_at: '2026-12-28T20:10:00Z',
              summary: 'Fixed lock ordering and added regression test.',
              commit: 'def5678901',
            },
          ],
        },
      ],
      active_locks: [],
    };

    const onReviewTask = vi.fn().mockResolvedValue({
      task_id: 'tsk-rev-1',
      title: 'Fix auth race',
      status: 'approved',
      approved_revision: 2,
      approved_commit: 'def5678901',
    });

    const harness = mountComponent(BoardPanel, {
      projectId: 'prj-p15',
      projectName: 'Core',
      onFetchBoardState: vi.fn().mockResolvedValue(boardState),
      onFetchBoardEvents: vi.fn().mockResolvedValue({ events: [], head_seq: 12 }),
      onPostBoardNote: vi.fn(),
      onCreateTask: vi.fn(),
      onReviewTask,
      onManageRound: vi.fn(),
    });

    harness.render();
    await new Promise((r) => setTimeout(r, 10));
    const tree = harness.render();

    const revBadge = findElements(
      tree,
      (el) => el.props['data-testid'] === 'board-task-rev-tsk-rev-1',
    )[0];
    expect(revBadge).toBeDefined();
    expect(textContentOf(revBadge)).toContain('rev #2');

    const historyBox = findElements(
      tree,
      (el) => el.props['data-testid'] === 'board-task-history-tsk-rev-1',
    )[0];
    expect(historyBox).toBeDefined();
    expect(textContentOf(historyBox)).toContain('2 revisions');
    expect(textContentOf(historyBox)).toContain('rev #1');
    expect(textContentOf(historyBox)).toContain('rev #2');

    // Approve button pins revision=2 and commit=def5678901 automatically
    const approveBtn = findElements(
      tree,
      (el) => el.type === 'button' && textContentOf(el).includes('Approve rev #2'),
    )[0];
    expect(approveBtn).toBeDefined();
    await (approveBtn.props.onClick as () => Promise<void>)();

    expect(onReviewTask).toHaveBeenCalledWith(
      'prj-p15',
      'tsk-rev-1',
      'approved',
      undefined,
      { revision: 2, commit: 'def5678901' },
    );
    harness.unmount();
  });

  it('ExoRigApiClient.reviewBoardTask forwards revision and commit fields cleanly', async () => {
    let sentBody: Record<string, unknown> = {};
    globalThis.fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      sentBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          task: {
            task_id: 'tsk-rev-1',
            title: 'Fix auth race',
            status: 'approved',
            approved_revision: 2,
            approved_commit: 'def5678901',
          },
          event: { seq: 15, type: 'task.approved', actor_id: 'owner', actor_role: 'owner', timestamp: '2026-12-28T20:15:00Z' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const client = new ExoRigApiClient({
      baseUrl: 'https://api.exorig.dev',
      accessToken: 'tok',
      tenantId: 'tenant-1',
    });

    const res = await client.reviewBoardTask('prj-p15', 'tsk-rev-1', {
      decision: 'approved',
      revision: 2,
      commit: 'def5678901',
    });
    expect(sentBody.revision).toBe(2);
    expect(sentBody.commit).toBe('def5678901');
    expect(res.task.approved_revision).toBe(2);
    expect(res.task.approved_commit).toBe('def5678901');
  });
});
