import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { BoardPanel } from '../src/components/BoardPanel';
import { ConnectorsPanel } from '../src/components/ConnectorsPanel';
import type { BoardStateResponse, ConnectorRecord } from '../src/types/exorig';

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

describe('P1-6 External Tool Cost Tracking & Round Budget Breakdown — Web Console', () => {
  it('supports decimal-safe Est. cost / call (USD) on Create & Edit in ConnectorsPanel and renders $X.XXXX/call badge', async () => {
    const existing: ConnectorRecord = {
      name: 'fal',
      template: 'fal',
      default_host: 'queue.fal.run',
      allowed_hosts: ['queue.fal.run'],
      auth_scheme: 'header',
      enabled: true,
      project_ids: [],
      rate_limit_rpm: 60,
      daily_call_limit: 1000,
      calls_today: 4,
      cost_per_call_usd: 0.04,
      secret_hint: '••••9999',
    };

    const onCreateConnector = vi.fn().mockResolvedValue({
      ...existing,
      name: 'openai',
      template: 'openai',
      cost_per_call_usd: 0.025,
    });
    const onUpdateConnector = vi.fn().mockResolvedValue({
      ...existing,
      cost_per_call_usd: 0.075,
    });

    const harness = mountComponent(ConnectorsPanel, {
      projects: [],
      onFetchTemplates: vi.fn().mockResolvedValue([]),
      onFetchConnectors: vi.fn().mockResolvedValue([existing]),
      onCreateConnector,
      onUpdateConnector,
      onDeleteConnector: vi.fn(),
      onFetchAudit: vi.fn().mockResolvedValue([]),
    });

    harness.render();
    await new Promise((r) => setTimeout(r, 10));
    let tree = harness.render();

    // Renders $0.0400/call badge on connector card
    const costBadge = findElements(
      tree,
      (el) => el.props['data-testid'] === 'connector-cost-badge-fal',
    )[0];
    expect(costBadge).toBeDefined();
    expect(textContentOf(costBadge)).toContain('$0.0400/call');

    // Inline Edit Cost updates cost_per_call_usd using text + inputMode="decimal"
    const editCostBtn = findElements(
      tree,
      (el) => el.type === 'button' && textContentOf(el).includes('Edit Cost'),
    )[0];
    (editCostBtn.props.onClick as () => void)();
    tree = harness.render();

    const editCostInput = findElements(
      tree,
      (el) => el.type === 'input' && el.props['aria-label'] === 'Est. cost / call (USD) for fal',
    )[0];
    expect(editCostInput.props.type).toBe('text');
    expect(editCostInput.props.inputMode).toBe('decimal');
    (editCostInput.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: '0.075' },
    });
    tree = harness.render();

    const editCostForm = findElements(
      tree,
      (el) => el.type === 'form' && el.props['data-testid'] === 'connector-cost-editor-fal',
    )[0];
    await (editCostForm.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({
      preventDefault: () => {},
    });
    expect(onUpdateConnector).toHaveBeenCalledWith('fal', { cost_per_call_usd: 0.075 });

    // Open Add Connector modal and submit with Est. cost / call (USD) = 0.025
    const tplBtn = findElements(
      tree,
      (el) => el.type === 'button' && el.props['data-testid'] === 'connector-template-openai',
    )[0];
    (tplBtn.props.onClick as () => void)();
    tree = harness.render();

    const secretInput = findElements(
      tree,
      (el) => el.type === 'input' && el.props['aria-label'] === 'API Secret',
    )[0];
    const createCostInput = findElements(
      tree,
      (el) => el.type === 'input' && el.props['aria-label'] === 'Est. cost / call (USD)',
    )[0];
    expect(createCostInput.props.type).toBe('text');
    expect(createCostInput.props.inputMode).toBe('decimal');

    (secretInput.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'sk-test-secret' },
    });
    (createCostInput.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: '0.025' },
    });
    tree = harness.render();

    const addModalForm = findElements(
      tree,
      (el) => el.type === 'form' && renderToStaticMarkup(el).includes('Save Connector'),
    )[0];
    await (addModalForm.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({
      preventDefault: () => {},
    });
    expect(onCreateConnector).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'openai',
        cost_per_call_usd: 0.025,
      }),
    );

    harness.unmount();
  });

  it('renders Machine + Tools = Total / cap breakdown in BoardPanel with amber >=80% warning and task tool_spent_usd badge', async () => {
    const boardState: BoardStateResponse = {
      project_id: 'prj-p16',
      head_seq: 8,
      current_round: 2,
      round_state: {
        round: 2,
        paused: false,
        budget_usd: 10,
        spent_usd: 8.5,
        machine_spent_usd: 6.25,
        tool_spent_usd: 2.25,
        total_spent_usd: 8.5,
        budget_warning_emitted: true,
      },
      counts: { open: 0, in_progress: 1, pending_review: 1, approved: 0, rejected: 0, cancelled: 0 },
      open_tasks: [],
      in_progress_tasks: [
        {
          task_id: 'tsk-active',
          title: 'Generate textures',
          status: 'claimed',
          owner_worker_id: 'wrk-1',
          tool_spent_usd: 1.5,
        },
      ],
      pending_review_tasks: [
        {
          task_id: 'tsk-rev',
          title: 'Render preview',
          status: 'submitted',
          tool_spent_usd: 0.75,
        },
      ],
      active_locks: [],
    };

    const harness = mountComponent(BoardPanel, {
      projectId: 'prj-p16',
      projectName: 'Core',
      onFetchBoardState: vi.fn().mockResolvedValue(boardState),
      onFetchBoardEvents: vi.fn().mockResolvedValue({ events: [], head_seq: 8 }),
      onPostBoardNote: vi.fn(),
      onCreateTask: vi.fn(),
      onReviewTask: vi.fn(),
      onManageRound: vi.fn(),
    });

    harness.render();
    await new Promise((r) => setTimeout(r, 10));
    const tree = harness.render();

    const breakdown = findElements(
      tree,
      (el) => el.props['data-testid'] === 'board-round-spend-breakdown',
    )[0];
    expect(breakdown).toBeDefined();
    expect(String(breakdown.props.className)).toContain('text-amber-300');
    const breakdownText = textContentOf(breakdown);
    expect(breakdownText).toContain('Machine $6.25 + Tools $2.25 = Total $8.50');
    expect(breakdownText).toContain('/ $10.00 cap (85%)');

    const activeTaskToolCost = findElements(
      tree,
      (el) => el.props['data-testid'] === 'board-task-tool-cost-tsk-active',
    )[0];
    expect(activeTaskToolCost).toBeDefined();
    expect(textContentOf(activeTaskToolCost)).toContain('tools $1.50');

    const reviewTaskToolCost = findElements(
      tree,
      (el) => el.props['data-testid'] === 'board-task-tool-cost-tsk-rev',
    )[0];
    expect(reviewTaskToolCost).toBeDefined();
    expect(textContentOf(reviewTaskToolCost)).toContain('tools $0.75');

    harness.unmount();
  });
});
