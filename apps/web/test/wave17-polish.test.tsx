import React from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExoRigApiClient } from '../src/api/client';
import { DocsPage } from '../src/components/DocsPage';
import { FleetSummaryBar } from '../src/components/FleetSummaryBar';
import { ReposPanel } from '../src/components/ReposPanel';
import { WorkersGridPanel } from '../src/components/WorkersGridPanel';
import type {
  ListWorkerArtifactsResponse,
  Project,
  PullWorkerArtifactResponse,
  WorkerLogsResponse,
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
  const memoSlots: Array<{ deps?: unknown[]; value: unknown }> = [];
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
    let memoIdx = 0;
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
      useMemo: (fn: () => unknown, deps?: unknown[]) => {
        const idx = memoIdx++;
        if (!memoSlots[idx] || depsChanged(memoSlots[idx].deps, deps)) {
          memoSlots[idx] = { deps, value: fn() };
        }
        return memoSlots[idx].value;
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

function makeWorker(overrides: Partial<WorkerRecord> = {}): WorkerRecord {
  return {
    worker_id: 'wrk-run-1',
    project_id: 'prj-1',
    name: 'worker-alpha',
    tenant_id: 'tenant-1',
    agent: 'claude-code',
    state: 'running',
    instance_type: 'modal-cpu-4',
    hourly_rate_usd: 0.18,
    spec: {
      os: 'linux',
      compute: 'cpu-small',
      display: 'headless',
      machine_preset: 'code-cpu',
    },
    session_id: 'sess-1',
    load_session_supported: true,
    snapshot_seq: 4,
    total_billed_seconds: 3900,
    estimated_cost_usd: 0.245,
    last_pushed_branch: 'exorig/fix-auth',
    last_pr_url: 'https://github.com/acme/app/pull/42',
    uptime_minutes: 65,
    gpu_paused: false,
    desktop_available: false,
    region: 'us-west-2',
    ...overrides,
  };
}

describe('Wave 17 Web Console Polish & CLI/API Parity', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('renders FleetSummaryBar with live Running/Booting/Stopped counts, formatted spend, latest PR link, and action buttons', () => {
    const workers: WorkerRecord[] = [
      makeWorker({ worker_id: 'w-1', state: 'running', last_pr_url: 'https://github.com/acme/app/pull/99', last_pushed_branch: 'feat/w17' }),
      makeWorker({ worker_id: 'w-2', state: 'booting', last_pr_url: undefined, last_pushed_branch: undefined }),
      makeWorker({ worker_id: 'w-3', state: 'stopped', last_pr_url: undefined, last_pushed_branch: undefined }),
    ];
    const budget: WorkspaceBudgetUsage = {
      tenant_id: 'tenant-1',
      month: '2026-12',
      budget_usd_monthly: 500,
      spent_usd: 0.0042,
      warning_threshold_pct: 80,
      hard_stop_pct: 100,
      running_machines: 1,
      max_concurrent_machines: 4,
      estimated_burn_per_hour_usd: 0.18,
    };

    const onNewAgent = vi.fn();
    const onEmergencyStopAll = vi.fn();
    const html = renderToStaticMarkup(
      React.createElement(FleetSummaryBar, {
        projectName: 'Core Platform',
        workers,
        budget,
        hardStopActive: false,
        onNewAgent,
        onEmergencyStopAll,
      }),
    );

    expect(html).toContain('Core Platform Fleet');
    expect(html).toContain('1 Running');
    expect(html).toContain('1 Booting');
    expect(html).toContain('1 Stopped');
    expect(html).toContain('$0.0042');
    expect(html).toContain('https://github.com/acme/app/pull/99');
    expect(html).toContain('feat/w17');
    expect(html).toContain('New Agent');
    expect(html).toContain('Emergency Stop');
  });

  it('supports editing Project Default Environment Image in ReposPanel via PATCH callback', async () => {
    const project: Project = {
      project_id: 'prj-1',
      name: 'Core Platform',
      default_machine_preset: 'code-cpu',
      default_agent: 'claude-code',
      default_image_id: undefined,
      repos: [],
      created_at: '2026-12-24T00:00:00Z',
    };
    const onUpdateProject = vi.fn().mockResolvedValue(undefined);

    const harness = mountComponent(ReposPanel, {
      project,
      githubStatus: { app_configured: true, installations: [], pat_configured: false },
      githubRepos: [],
      onDisconnectGitHub: async () => {},
      onSaveGitHubPat: async () => {},
      onDeleteGitHubPat: async () => {},
      onCreateProjectClick: () => {},
      onUpdateProject,
      onAddRepo: async () => {},
      onDeleteRepo: async () => {},
      onSyncRepos: async () => {},
    });

    let tree = harness.render();
    expect(textContentOf(tree)).toContain('Default Environment Image');
    expect(textContentOf(tree)).toContain('Platform Default');

    const imgInput = findElements(
      tree,
      (el) => el.type === 'input' && el.props['aria-label'] === 'Default Environment Image',
    )[0];
    expect(imgInput).toBeDefined();
    (imgInput.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: '  ghcr.io/acme/custom-dev:v2  ' },
    });
    tree = harness.render();

    const form = findElements(
      tree,
      (el) => el.type === 'form' && textContentOf(el).includes('Default Environment Image'),
    )[0];
    expect(form).toBeDefined();
    await (form.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({
      preventDefault: () => {},
    });

    expect(onUpdateProject).toHaveBeenCalledWith('prj-1', {
      default_image_id: 'ghcr.io/acme/custom-dev:v2',
    });
  });

  it('filters workers by All/Active/Stopped, renders telemetry pills, submits quick prompt, and requires two-step Delete confirmation', async () => {
    const runningWorker = makeWorker({
      worker_id: 'wrk-run',
      name: 'active-dev',
      state: 'running',
      total_billed_seconds: 3900,
      estimated_cost_usd: 0.245,
      snapshot_seq: 7,
      last_pushed_branch: 'exorig/telemetry',
      last_pr_url: 'https://github.com/acme/repo/pull/77',
    });
    const stoppedWorker = makeWorker({
      worker_id: 'wrk-stop',
      name: 'paused-dev',
      state: 'stopped',
      snapshot_seq: 3,
      last_pushed_branch: undefined,
      last_pr_url: undefined,
    });

    const onSendPrompt = vi.fn().mockResolvedValue(undefined);
    const onDeleteWorker = vi.fn().mockResolvedValue(undefined);

    const harness = mountComponent(WorkersGridPanel, {
      workers: [runningWorker, stoppedWorker],
      credentials: [],
      activeProjectId: 'prj-1',
      projectDefaultImage: 'ghcr.io/acme/project-default:v3',
      hardStopActive: false,
      onOpenDesktop: () => {},
      onSnapshotAndSwitch: () => {},
      onSendPrompt,
      onStopWorker: () => {},
      onResumeWorker: () => {},
      onDeleteWorker,
      onSpawnWorker: () => {},
    });

    let tree = harness.render();
    const initialText = textContentOf(tree);
    expect(initialText).toContain('All (2)');
    expect(initialText).toContain('Active (1)');
    expect(initialText).toContain('Stopped (1)');
    expect(initialText).toContain('1h 5m');
    expect(initialText).toContain('Est. $0.24');
    expect(initialText).toContain('snap #7');
    expect(initialText).toContain('exorig/telemetry');

    // Quick follow-up prompt on running worker (inside on-demand Message / Steer drawer)
    const msgToggle = findElements(
      tree,
      (el) => el.type === 'button' && el.props['data-testid'] === 'worker-message-toggle-wrk-run',
    )[0];
    expect(msgToggle).toBeDefined();
    (msgToggle.props.onClick as () => void)();
    tree = harness.render();

    const promptInput = findElements(
      tree,
      (el) => el.type === 'input' && el.props['aria-label'] === 'Quick prompt for active-dev',
    )[0];
    expect(promptInput).toBeDefined();
    (promptInput.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'Run integration tests and report failures' },
    });
    tree = harness.render();

    const promptForm = findElements(
      tree,
      (el) => el.type === 'form' && textContentOf(el).includes('Send'),
    )[0];
    await (promptForm.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({
      preventDefault: () => {},
    });
    expect(onSendPrompt).toHaveBeenCalledWith('wrk-run', 'Run integration tests and report failures');

    // Switch filter pill to Stopped -> only paused-dev visible
    const stoppedFilterBtn = findElements(
      tree,
      (el) => el.type === 'button' && textContentOf(el).trim() === 'Stopped (1)',
    )[0];
    expect(stoppedFilterBtn).toBeDefined();
    (stoppedFilterBtn.props.onClick as () => void)();
    tree = harness.render();
    expect(textContentOf(tree)).toContain('paused-dev');
    expect(textContentOf(tree)).not.toContain('active-dev');

    // Two-step Delete: step 1 arms confirmation without calling onDeleteWorker
    const deleteBtn = findElements(
      tree,
      (el) => el.type === 'button' && textContentOf(el).trim() === 'Delete',
    )[0];
    expect(deleteBtn).toBeDefined();
    (deleteBtn.props.onClick as () => void)();
    tree = harness.render();
    expect(onDeleteWorker).not.toHaveBeenCalled();

    const confirmBtn = findElements(
      tree,
      (el) => el.type === 'button' && textContentOf(el).trim() === 'Confirm',
    )[0];
    expect(confirmBtn).toBeDefined();
    await (confirmBtn.props.onClick as () => Promise<void>)();
    expect(onDeleteWorker).toHaveBeenCalledWith('wrk-stop');
  });

  it('supports upgraded Logs drawer controls (source filter, Auto-scroll, Expand) and Artifacts drawer with lightbox + pull form', async () => {
    const worker = makeWorker({ worker_id: 'wrk-obs', name: 'obs-worker', state: 'running' });
    const logsResponse: WorkerLogsResponse = {
      worker_id: 'wrk-obs',
      state: 'running',
      running: true,
      snapshot_seq: 2,
      next_since: 2,
      entries: [
        { seq: 1, timestamp: '12:00:01', source: 'agent', level: 'info', message: 'agent-only-line' },
        { seq: 2, timestamp: '12:00:02', source: 'hub', level: 'info', message: 'hub-only-line' },
      ],
    };
    const artifactsResponse: ListWorkerArtifactsResponse = {
      worker_id: 'wrk-obs',
      artifacts: [
        {
          key: 'wrk-obs/render.png',
          filename: 'render.png',
          content_type: 'image/png',
          size_bytes: 2048,
          last_modified: '2026-12-24T12:00:00Z',
          preview_url: 'https://assets.example.invalid/render.png',
        },
      ],
    };
    const pullResponse: PullWorkerArtifactResponse = {
      worker_id: 'wrk-obs',
      key: 'wrk-obs/report.txt',
      filename: 'report.txt',
      size_bytes: 512,
      content_type: 'text/plain',
      preview_url: 'https://assets.example.invalid/report.txt',
    };

    const onFetchWorkerLogs = vi.fn().mockResolvedValue(logsResponse);
    const onListArtifacts = vi.fn().mockResolvedValue(artifactsResponse);
    const onPullArtifact = vi.fn().mockResolvedValue(pullResponse);

    const harness = mountComponent(WorkersGridPanel, {
      workers: [worker],
      credentials: [],
      activeProjectId: 'prj-1',
      projectDefaultImage: 'ghcr.io/acme/base:v9',
      hardStopActive: false,
      onOpenDesktop: () => {},
      onSnapshotAndSwitch: () => {},
      onFetchWorkerLogs,
      onListArtifacts,
      onPullArtifact,
      onStopWorker: () => {},
      onResumeWorker: () => {},
      onSpawnWorker: () => {},
    });

    let tree = harness.render();

    // Open Logs drawer
    const logsBtn = findElements(
      tree,
      (el) => el.type === 'button' && textContentOf(el).trim() === 'Logs',
    )[0];
    (logsBtn.props.onClick as () => void)();
    tree = harness.render();
    await Promise.resolve();
    await Promise.resolve();
    tree = harness.render();

    expect(textContentOf(tree)).toContain('agent-only-line');
    expect(textContentOf(tree)).toContain('hub-only-line');
    expect(textContentOf(tree)).toContain('Auto-scroll');
    expect(textContentOf(tree)).toContain('Expand');
    expect(textContentOf(tree)).toContain('Copy Logs');

    // Filter to Agent source only
    const agentFilterBtn = findElements(
      tree,
      (el) => el.type === 'button' && textContentOf(el).trim().toLowerCase() === 'agent',
    )[0];
    (agentFilterBtn.props.onClick as () => void)();
    tree = harness.render();
    expect(textContentOf(tree)).toContain('agent-only-line');
    expect(textContentOf(tree)).not.toContain('hub-only-line');

    // Toggle Auto-scroll & Expand
    const autoScrollBtn = findElements(
      tree,
      (el) => el.type === 'button' && textContentOf(el).includes('Auto-scroll'),
    )[0];
    (autoScrollBtn.props.onClick as () => void)();
    const expandBtn = findElements(
      tree,
      (el) => el.type === 'button' && textContentOf(el).trim() === 'Expand',
    )[0];
    (expandBtn.props.onClick as () => void)();
    tree = harness.render();
    expect(textContentOf(tree)).toContain('Paused');
    expect(textContentOf(tree)).toContain('Compact');

    // Open Artifacts drawer
    const artifactsBtn = findElements(
      tree,
      (el) => el.type === 'button' && textContentOf(el).trim() === 'Artifacts',
    )[0];
    (artifactsBtn.props.onClick as () => void)();
    tree = harness.render();
    await Promise.resolve();
    await Promise.resolve();
    tree = harness.render();

    expect(onListArtifacts).toHaveBeenCalledWith('wrk-obs');
    expect(textContentOf(tree)).toContain('render.png');

    // Click image thumbnail to open zoom lightbox
    const thumbBtn = findElements(
      tree,
      (el) =>
        el.type === 'button' &&
        findElements(el, (c) => c.type === 'img' && c.props.alt === 'render.png').length > 0,
    )[0];
    expect(thumbBtn).toBeDefined();
    (thumbBtn.props.onClick as () => void)();
    tree = harness.render();
    expect(findElements(tree, (el) => el.props['data-testid'] === 'artifact-lightbox').length).toBe(1);

    // Pull file from machine form
    const pullPathInput = findElements(
      tree,
      (el) => el.type === 'input' && el.props['aria-label'] === 'Pull file from obs-worker',
    )[0];
    expect(pullPathInput).toBeDefined();
    (pullPathInput.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: '/workspace/out/report.txt' },
    });
    tree = harness.render();

    const pullForm = findElements(
      tree,
      (el) => el.type === 'form' && textContentOf(el).includes('Pull'),
    )[0];
    await (pullForm.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({
      preventDefault: () => {},
    });
    expect(onPullArtifact).toHaveBeenCalledWith('wrk-obs', '/workspace/out/report.txt');
    harness.unmount();
  });

  it('wires Wave 17 API client endpoints and normalizes worker telemetry fields', async () => {
    const requests: Array<{ url: string; method: string; body?: string }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      requests.push({ url, method, body: typeof init?.body === 'string' ? init.body : undefined });

      if (url.endsWith('/api/v1/projects/prj-1') && method === 'PATCH') {
        return new Response(
          JSON.stringify({
            project: {
              project_id: 'prj-1',
              name: 'Core',
              default_image_id: 'ghcr.io/acme/env:v2',
              default_machine_preset: 'code-cpu',
              default_agent: 'claude-code',
              repos: [],
              created_at: '2026-12-24T00:00:00Z',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/v1/workers/wrk-1/resume') && method === 'POST') {
        return new Response(
          JSON.stringify({
            worker: {
              id: 'wrk-1',
              tenantId: 't-1',
              state: 'booting',
              agentProfile: 'claude-code',
              totalBilledSeconds: 1850,
              estimatedCostUsd: 0.123,
              lastPushedBranch: 'exorig/w17',
              lastPrUrl: 'https://github.com/acme/repo/pull/5',
            },
          }),
          { status: 202, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/v1/workers/wrk-1') && method === 'DELETE') {
        return new Response(JSON.stringify({ destroyed: true, workerId: 'wrk-1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('/api/v1/workers/wrk-1/artifacts') && method === 'GET') {
        return new Response(
          JSON.stringify({
            worker_id: 'wrk-1',
            artifacts: [
              {
                key: 'wrk-1/frame.png',
                filename: 'frame.png',
                content_type: 'image/png',
                size_bytes: 4096,
                last_modified: '2026-12-24T12:00:00Z',
                preview_url: 'https://assets.example.invalid/frame.png',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/v1/workers/wrk-1/artifacts/pull') && method === 'POST') {
        return new Response(
          JSON.stringify({
            worker_id: 'wrk-1',
            key: 'wrk-1/shot.png',
            filename: 'shot.png',
            size_bytes: 9001,
            content_type: 'image/png',
            preview_url: 'https://assets.example.invalid/shot.png',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;

    const client = new ExoRigApiClient({ baseUrl: 'https://api.exorig.dev', accessToken: 'tok-test' });
    const updatedProj = await client.updateProject('prj-1', { default_image_id: 'ghcr.io/acme/env:v2' });
    expect(updatedProj.default_image_id).toBe('ghcr.io/acme/env:v2');

    const resumed = await client.snapshotAndSwitchAgent('wrk-1', 'claude-code');
    expect(resumed.state).toBe('booting');
    expect(resumed.total_billed_seconds).toBe(1850);
    expect(resumed.estimated_cost_usd).toBe(0.123);
    expect(resumed.last_pushed_branch).toBe('exorig/w17');
    expect(resumed.last_pr_url).toBe('https://github.com/acme/repo/pull/5');
    const resumeReq = requests.find((r) => r.url.endsWith('/resume'));
    expect(JSON.parse(resumeReq!.body!).async).toBe(true);

    await client.deleteWorker('wrk-1');
    const listed = await client.listWorkerArtifacts('wrk-1');
    expect(listed.artifacts).toHaveLength(1);
    expect(listed.artifacts[0].filename).toBe('frame.png');

    const pulled = await client.pullWorkerArtifact('wrk-1', '/workspace/shot.png');
    expect(pulled.filename).toBe('shot.png');
  });

  it('documents Wave 17 CLI commands and MCP tools in DocsPage and public/llms.txt', () => {
    const docsHtml = renderToStaticMarkup(React.createElement(DocsPage, { onBackToConsole: () => {} }));
    const llmsTxt = readFileSync(resolve(process.cwd(), 'public/llms.txt'), 'utf8');

    for (const needle of [
      'project update',
      'worker artifacts',
      'pull-artifact',
      'artifact upload',
      'exorig_resume_worker',
      'exorig_delete_worker',
      'exorig_list_artifacts',
      'exorig_pull_artifact',
    ]) {
      expect(docsHtml).toContain(needle);
      expect(llmsTxt).toContain(needle);
    }
    expect(docsHtml).toContain('resume / delete');
    expect(llmsTxt).toContain('worker delete');
  });
});
