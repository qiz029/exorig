import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { AcpStreamPanel } from '../src/components/AcpStreamPanel';
import { FleetSummaryBar } from '../src/components/FleetSummaryBar';
import { WorkersGridPanel } from '../src/components/WorkersGridPanel';
import type {
  BoardEvent,
  BoardStateResponse,
  WorkerRecord,
  WorkspaceBudgetUsage,
} from '../src/types/exorig';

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
      useMemo: (fn: () => unknown) => fn(),
      useCallback: (fn: unknown) => fn,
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

function makeWorker(overrides: Partial<WorkerRecord> = {}): WorkerRecord {
  return {
    worker_id: 'wrk-active-31',
    project_id: 'prj-31',
    name: 'worker-alpha',
    tenant_id: 'tenant-31',
    agent: 'claude-code',
    actual_provider: 'aws-ec2',
    state: 'running',
    instance_type: 'c7i.2xlarge',
    hourly_rate_usd: 0.36,
    spec: {
      os: 'linux',
      compute: 'cpu-large',
      display: 'headless',
      machine_preset: '8c16g',
    },
    session_id: 'sess-31',
    load_session_supported: true,
    snapshot_seq: 5,
    total_billed_seconds: 1800,
    estimated_cost_usd: 0.18,
    uptime_minutes: 30,
    gpu_paused: false,
    desktop_available: false,
    region: 'us-east-2',
    ...overrides,
  };
}

const SAMPLE_BOARD_STATE: BoardStateResponse = {
  project_id: 'prj-31',
  head_seq: 102,
  current_round: 4,
  round_state: {
    round: 4,
    paused: false,
    note: 'Ship telemetry streaming and verify integration suites.',
  },
  counts: {
    open: 1,
    in_progress: 1,
    pending_review: 1,
    approved: 2,
    rejected: 0,
    cancelled: 0,
  },
  open_tasks: [
    {
      task_id: 'tsk-2',
      project_id: 'prj-31',
      title: 'Audit auth scopes',
      status: 'open',
    },
  ],
  in_progress_tasks: [
    {
      task_id: 'tsk-1',
      project_id: 'prj-31',
      title: 'Implement telemetry router',
      status: 'claimed',
      owner_worker_id: 'wrk-active-31',
    },
  ],
  pending_review_tasks: [
    {
      task_id: 'tsk-3',
      project_id: 'prj-31',
      title: 'Verify build artifacts',
      status: 'submitted',
    },
  ],
  active_locks: [],
};

const SAMPLE_BOARD_EVENTS: BoardEvent[] = [
  {
    seq: 101,
    project_id: 'prj-31',
    round: 4,
    actor_role: 'human',
    actor_id: 'operator-1',
    type: 'human.message',
    message: 'Foreman, please prioritize the telemetry router tests and summarize progress.',
    timestamp: '2026-12-28T18:03:00Z',
  },
  {
    seq: 102,
    project_id: 'prj-31',
    round: 4,
    actor_role: 'foreman',
    actor_id: 'foreman-claude',
    type: 'foreman.update',
    summary: 'Dispatched telemetry router implementation to worker-alpha. Integration suite is green on 44/44 checks and branch is staged for final verification before opening PR.',
    timestamp: '2026-12-28T18:04:30Z',
  },
];

describe('Wave 31 — Fancy Studio Command Center Redesign', () => {
  it('defaults WorkersGridPanel to Active filter, hides stopped machines until toggled, and shows empty-active CTA when 0 active', () => {
    const running = makeWorker({ worker_id: 'wrk-run-31', name: 'active-builder', state: 'running' });
    const stopped = makeWorker({ worker_id: 'wrk-stop-31', name: 'archived-builder', state: 'stopped' });

    const harness = mountComponent(WorkersGridPanel, {
      workers: [running, stopped],
      credentials: [],
      activeProjectId: 'prj-31',
      hardStopActive: false,
      onOpenDesktop: () => {},
      onSnapshotAndSwitch: () => {},
      onStopWorker: () => {},
      onResumeWorker: () => {},
      onSpawnWorker: () => {},
    });

    let tree = harness.render();
    let html = renderToStaticMarkup(tree);
    expect(html).toContain('active-builder');
    expect(html).not.toContain('archived-builder');

    const activePill = findElements(
      tree,
      (el) => el.type === 'button' && textContentOf(el).trim() === 'Active (1)',
    )[0];
    expect(activePill.props['aria-pressed']).toBe(true);

    // Toggle to Stopped -> reveals archived-builder and hides active-builder
    const stoppedPill = findElements(
      tree,
      (el) => el.type === 'button' && textContentOf(el).trim() === 'Stopped (1)',
    )[0];
    (stoppedPill.props.onClick as () => void)();
    tree = harness.render();
    html = renderToStaticMarkup(tree);
    expect(html).toContain('archived-builder');
    expect(html).not.toContain('active-builder');
    harness.unmount();

    // When 0 active workers exist, shows sleek empty-active state with View N Stopped + New Agent
    const emptyActiveHarness = mountComponent(WorkersGridPanel, {
      workers: [stopped],
      credentials: [],
      activeProjectId: 'prj-31',
      hardStopActive: false,
      onOpenDesktop: () => {},
      onSnapshotAndSwitch: () => {},
      onStopWorker: () => {},
      onResumeWorker: () => {},
      onSpawnWorker: () => {},
    });
    const emptyTree = emptyActiveHarness.render();
    const emptyBox = findElements(
      emptyTree,
      (el) => el.props['data-testid'] === 'workers-empty-active',
    )[0];
    expect(emptyBox).toBeDefined();
    expect(textContentOf(emptyBox)).toContain('All quiet · 0 active cloud machines');
    expect(textContentOf(emptyBox)).toContain('View 1 Stopped');
    expect(textContentOf(emptyBox)).toContain('New Agent');
    emptyActiveHarness.unmount();
  });

  it('collapses long multi-line prompts behind a 1-line strip and expands only when clicking Details', () => {
    const longMultiLinePrompt = [
      'Step 1: Audit all API handlers for strict tenant isolation across workspace boundaries.',
      'Step 2: Add regression tests covering expired tokens and concurrent lease claims.',
      'Step 3: Verify typecheck and push final commit to exorig/hardening.',
    ].join('\n');

    const worker = makeWorker({
      worker_id: 'wrk-long-31',
      name: 'hardening-worker',
      current_task: longMultiLinePrompt,
      active_prompt: {
        prompt: longMultiLinePrompt,
        preview: 'Step 1: Audit all API handlers for strict tenant isolation across workspace boundaries.',
        elapsed_sec: 125,
      },
    });

    const harness = mountComponent(WorkersGridPanel, {
      workers: [worker],
      credentials: [],
      activeProjectId: 'prj-31',
      hardStopActive: false,
      onOpenDesktop: () => {},
      onSnapshotAndSwitch: () => {},
      onSendPrompt: vi.fn(),
      onStopWorker: () => {},
      onResumeWorker: () => {},
      onSpawnWorker: () => {},
    });

    let tree = harness.render();
    // Collapsed by default: no expanded details drawer and no permanent quick-prompt input
    expect(
      findElements(tree, (el) => el.props['data-testid'] === 'worker-details-drawer-wrk-long-31'),
    ).toHaveLength(0);
    expect(
      findElements(tree, (el) => el.type === 'input' && el.props['aria-label'] === 'Quick prompt for hardening-worker'),
    ).toHaveLength(0);

    // Compact 1-line active prompt strip is present
    const compactStrip = findElements(
      tree,
      (el) => el.props['data-testid'] === 'worker-active-prompt-wrk-long-31',
    )[0];
    expect(compactStrip).toBeDefined();
    expect(textContentOf(compactStrip)).toContain('Running (2m 5s)');
    expect(textContentOf(compactStrip)).not.toContain('Step 3: Verify typecheck');

    // Click Details -> reveals full multi-line prompt in collapsible drawer
    const detailsToggle = findElements(
      tree,
      (el) => el.type === 'button' && el.props['data-testid'] === 'worker-details-toggle-wrk-long-31',
    )[0];
    expect(detailsToggle).toBeDefined();
    (detailsToggle.props.onClick as () => void)();
    tree = harness.render();

    const detailsDrawer = findElements(
      tree,
      (el) => el.props['data-testid'] === 'worker-details-drawer-wrk-long-31',
    )[0];
    expect(detailsDrawer).toBeDefined();
    expect(textContentOf(detailsDrawer)).toContain('Step 2: Add regression tests');
    expect(textContentOf(detailsDrawer)).toContain('Step 3: Verify typecheck');
    harness.unmount();
  });

  it('renders Foreman Command Center topology, dispatches direct Foreman messages & tasks, and shows live Board events', async () => {
    const onMessageForeman = vi.fn().mockResolvedValue(undefined);
    const onPauseRound = vi.fn().mockResolvedValue(undefined);
    const onOpenBoard = vi.fn();
    const onSendPrompt = vi.fn();
    const activeWorker = makeWorker({ worker_id: 'wrk-active-31', name: 'worker-alpha', state: 'running' });

    const harness = mountComponent(AcpStreamPanel, {
      selectedAgent: 'claude-code',
      projectId: 'prj-31',
      projectName: 'Mission Control',
      onSelectAgent: vi.fn(),
      events: [],
      workers: [activeWorker],
      approvals: [],
      onResolveApproval: vi.fn(),
      onSendPrompt,
      boardState: SAMPLE_BOARD_STATE,
      boardEvents: SAMPLE_BOARD_EVENTS,
      onMessageForeman,
      onPauseRound,
      onOpenBoard,
      disabled: false,
    });

    let tree = harness.render();

    // 3-node Live Topology Strip shows You -> Foreman -> Active Workers + clickable Board pill
    const topology = findElements(
      tree,
      (el) => el.props['data-testid'] === 'studio-topology-strip',
    )[0];
    expect(topology).toBeDefined();
    const topoText = textContentOf(topology);
    expect(topoText).toContain('You');
    expect(topoText).toContain('Foreman');
    expect(topoText).toContain('1 Active');
    expect(topoText).toContain('Open 1 · Active 1 · Review 1');

    // Clicking Board pill in topology triggers onOpenBoard
    const topoBoardPill = findElements(
      tree,
      (el) => el.type === 'button' && el.props['data-testid'] === 'topology-board-pill',
    )[0];
    expect(topoBoardPill).toBeDefined();
    (topoBoardPill.props.onClick as () => void)();
    expect(onOpenBoard).toHaveBeenCalledTimes(1);

    // Live Mission Feed displays real Project Board events
    expect(
      findElements(tree, (el) => el.props['data-testid'] === 'studio-board-event-101'),
    ).toHaveLength(1);
    const foremanEvt = findElements(
      tree,
      (el) => el.props['data-testid'] === 'studio-board-event-102',
    )[0];
    expect(foremanEvt).toBeDefined();
    expect(textContentOf(foremanEvt)).toContain('Foreman');

    // Direct message to Foreman (default target = Foreman (Project Board))
    const input = findElements(
      tree,
      (el) => el.type === 'input' && el.props['aria-label'] === 'Message Foreman or active worker',
    )[0];
    expect(input).toBeDefined();
    (input.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'Check build status and open PR if green' },
    });
    tree = harness.render();

    const form = findElements(
      tree,
      (el) => el.type === 'form' && el.props['data-testid'] === 'foreman-composer-form',
    )[0];
    await (form.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({
      preventDefault: () => {},
    });
    expect(onMessageForeman).toHaveBeenCalledWith(
      'Check build status and open PR if green',
      false,
    );

    // Toggle Dispatch as Task and submit -> asTask = true
    const taskToggle = findElements(
      tree,
      (el) => el.type === 'button' && el.props['data-testid'] === 'dispatch-as-task-toggle',
    )[0];
    expect(taskToggle).toBeDefined();
    (taskToggle.props.onClick as () => void)();
    tree = harness.render();

    const input2 = findElements(
      tree,
      (el) => el.type === 'input' && el.props['aria-label'] === 'Message Foreman or active worker',
    )[0];
    (input2.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'Add e2e smoke check for Studio' },
    });
    tree = harness.render();

    const form2 = findElements(
      tree,
      (el) => el.type === 'form' && el.props['data-testid'] === 'foreman-composer-form',
    )[0];
    await (form2.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({
      preventDefault: () => {},
    });
    expect(onMessageForeman).toHaveBeenCalledWith(
      'Add e2e smoke check for Studio',
      true,
    );

    // Quick command chip: Pause round triggers onPauseRound
    const pauseChip = findElements(
      tree,
      (el) => el.type === 'button' && textContentOf(el).trim() === 'Pause round',
    )[0];
    expect(pauseChip).toBeDefined();
    await (pauseChip.props.onClick as () => Promise<void>)();
    expect(onPauseRound).toHaveBeenCalledTimes(1);

    harness.unmount();
  });

  it('renders FleetSummaryBar Mission Control hero with active orb, live hourly burn rate, and clickable Board pulse pill', () => {
    const workers: WorkerRecord[] = [
      makeWorker({ worker_id: 'w-1', state: 'running', hourly_rate_usd: 0.36 }),
      makeWorker({ worker_id: 'w-2', state: 'running', hourly_rate_usd: 0.72 }),
      makeWorker({ worker_id: 'w-3', state: 'stopped', hourly_rate_usd: 0.36 }),
    ];
    const budget: WorkspaceBudgetUsage = {
      tenant_id: 'tenant-31',
      tenant_name: 'Acme Studio',
      billing_period: '2026-12',
      budget_usd_monthly: 500,
      spent_usd: 14.25,
      projected_usd: 42.0,
      running_machines: 2,
      max_concurrent_machines: 6,
      warning_threshold_pct: 80,
      hard_stop_threshold_pct: 100,
      hard_stop_triggered: false,
      last_metered_at: '2026-12-28T18:05:00Z',
      breakdown: {
        workspace_storage_usd: 1.25,
        cpu_machines_usd: 13.0,
        gpu_spot_usd: 0,
        gpu_ondemand_usd: 0,
      },
    };
    const onOpenBoard = vi.fn();

    const harness = mountComponent(FleetSummaryBar, {
      projectName: 'Mission Control',
      workers,
      budget,
      boardState: SAMPLE_BOARD_STATE,
      hardStopActive: false,
      onNewAgent: vi.fn(),
      onEmergencyStopAll: vi.fn(),
      onOpenBoard,
    });

    const tree = harness.render();
    const text = textContentOf(tree);
    expect(text).toContain('2 Active');
    expect(text).toContain('$1.08/h');
    expect(text).toContain('R#4');
    expect(text).toContain('Open 1');
    expect(text).toContain('Active 1');
    expect(text).toContain('Review 1');

    const boardPulseBtn = findElements(
      tree,
      (el) => el.type === 'button' && el.props['data-testid'] === 'fleet-board-pulse-btn',
    )[0];
    expect(boardPulseBtn).toBeDefined();
    (boardPulseBtn.props.onClick as () => void)();
    expect(onOpenBoard).toHaveBeenCalledTimes(1);
    harness.unmount();
  });
});
