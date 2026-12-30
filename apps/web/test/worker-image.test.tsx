import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi, afterEach } from 'vitest';
import { ExoRigApiClient } from '../src/api/client';
import { WorkersGridPanel } from '../src/components/WorkersGridPanel';
import { formatUsd } from '../src/utils/numericInput';
import type { PushWorkerResult, SpawnWorkerInput, WorkerLogsResponse, WorkerRecord } from '../src/types/exorig';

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

  return { render };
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

describe('Custom Environment Image support in + New Agent modal and API client', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('keeps Environment Image (optional) collapsed by default inside Advanced options and submits trimmed image_id', () => {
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

    // Trigger externalOpenSpawn effect -> opens modal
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

    // Collapsed by default
    expect(renderToStaticMarkup(tree)).not.toContain('Environment Image (optional)');

    // Expand Advanced options
    const advBtn = findElements(
      tree,
      (el) => el.type === 'button' && textContentOf(el).includes('Advanced compute'),
    )[0];
    expect(advBtn).toBeDefined();
    (advBtn.props.onClick as () => void)();

    tree = harness.render();
    const expandedHtml = renderToStaticMarkup(tree);
    expect(expandedHtml).toContain('Environment Image (optional)');
    expect(expandedHtml).toContain('Default cloud image (or custom ECR/registry tag)');
    expect(expandedHtml).toContain('4 vCPU');
    expect(expandedHtml).toContain('8 vCPU');
    expect(expandedHtml).toContain('16 vCPU');

    // Select 8 vCPU preset pill for Code CPU
    const vcpu8Btn = findElements(
      tree,
      (el) => el.type === 'button' && textContentOf(el).trim() === '8 vCPU',
    )[0];
    expect(vcpu8Btn).toBeDefined();
    (vcpu8Btn.props.onClick as () => void)();
    tree = harness.render();

    const imgLabel = findElements(
      tree,
      (el) => el.type === 'label' && textContentOf(el).includes('Environment Image (optional)'),
    )[0];
    const imgInput = findElements(imgLabel, (el) => el.type === 'input')[0];
    expect(imgInput).toBeDefined();

    const customTag = '123456789012.dkr.ecr.us-east-2.amazonaws.com/exorig/custom-env:latest';
    (imgInput.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: `  ${customTag}  ` },
    });

    tree = harness.render();
    const form = findElements(tree, (el) => el.type === 'form')[0];
    (form.props.onSubmit as (e: { preventDefault: () => void }) => void)({ preventDefault: () => {} });

    expect(onSpawnWorker).toHaveBeenCalledTimes(1);
    const submitted = onSpawnWorker.mock.calls[0][0] as SpawnWorkerInput;
    expect(submitted.image_id).toBe(customTag);
    expect(submitted.vcpu).toBe(8);
    expect(submitted.memory_gb).toBe(16);
  });

  it('renders Push Branch / PR on running worker cards and displays pushed branch + clickable GitHub PR link', async () => {
    const runningWorker: WorkerRecord = {
      worker_id: 'wrk-run-01',
      name: 'agent-01',
      tenant_id: 'tenant-1',
      agent: 'claude-code',
      actual_provider: 'modal',
      state: 'running',
      instance_type: 'modal-cpu-8',
      hourly_rate_usd: 0.36,
      spec: {
        os: 'linux',
        compute: 'cpu-small',
        display: 'headless',
        scratch_nvme: false,
        pricing: 'spot',
        image_id: '',
        vcpu: 8,
        ttl_idle_minutes: 20,
        ttl_max_minutes: 240,
      },
      session_id: 'ses-1',
      load_session_supported: true,
      snapshot_seq: 1,
      current_task: 'Completed refactoring',
      uptime_minutes: 12,
      gpu_paused: false,
      desktop_available: false,
      region: 'us-east-2',
    };

    const onPushWorker = vi.fn(async (): Promise<PushWorkerResult> => ({
      status: 'pushed',
      branch: 'exorig/wrk-run-01',
      commit_sha: 'abc1234567',
      files_changed: 5,
      pr_url: 'https://github.com/org/repo/pull/42',
      pr_number: 42,
    }));

    const harness = mountComponent(WorkersGridPanel, {
      workers: [runningWorker],
      credentials: [],
      activeProjectId: 'prj-1',
      hardStopActive: false,
      onOpenDesktop: () => {},
      onSnapshotAndSwitch: () => {},
      onPushWorker,
      onStopWorker: () => {},
      onResumeWorker: () => {},
      onSpawnWorker: () => {},
    });

    let tree = harness.render();
    const pushBtn = findElements(
      tree,
      (el) =>
        el.type === 'button' &&
        (textContentOf(el).trim() === 'Push' || el.props.title === 'Push Branch / PR'),
    )[0];
    expect(pushBtn).toBeDefined();

    await (pushBtn.props.onClick as () => Promise<void>)();
    await new Promise((r) => setTimeout(r, 5));

    tree = harness.render();
    const html = renderToStaticMarkup(tree);
    expect(onPushWorker).toHaveBeenCalledWith('wrk-run-01', {
      committed_only: true,
      create_pr: false,
    });
    expect(html).toContain('exorig/wrk-run-01');
    expect(html).toContain('abc1234');
    expect(html).toContain('https://github.com/org/repo/pull/42');
    expect(html).toContain('Open PR on GitHub #42');
  });

  it('ExoRigApiClient.spawnWorker sends machineSpec.imageId only when image_id is non-empty', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return new Response(
        JSON.stringify({
          worker: {
            workerId: 'wrk-1',
            agentProfile: 'claude-code',
            state: 'running',
            machineSpec: { os: 'linux', compute: 'gpu-l4', display: 'headless' },
          },
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const client = new ExoRigApiClient({
      baseUrl: 'https://api.exorig.dev',
      accessToken: 'tok',
      tenantId: 'tenant-1',
    });

    const baseInput: SpawnWorkerInput = {
      project_id: 'prj-1',
      name: 'agent-01',
      agent: 'claude-code',
      preset: 'gpu-render',
      provider: 'modal',
      os: 'linux',
      compute: 'gpu-l4',
      display: 'headless',
      pricing: 'spot',
      scratch_nvme: true,
      ttl_idle_minutes: 20,
      ttl_max_minutes: 240,
    };

    // 1. Without custom image -> omits imageId / image_id and includes async=true + idempotent worker_id + camelCase TTL/scratch fields
    await client.spawnWorker(baseInput);
    expect(bodies[0].async).toBe(true);
    expect(String(bodies[0].worker_id)).toMatch(/^wrk-/);
    const specDefault = bodies[0].machineSpec as Record<string, unknown>;
    expect(specDefault.imageId).toBeUndefined();
    expect(specDefault.image_id).toBeUndefined();
    expect(specDefault.ttlIdleMinutes).toBe(20);
    expect(specDefault.ttlMaxMinutes).toBe(240);
    expect(specDefault.scratchNvme).toBe(true);

    // Sub-cent live spend formatting
    expect(formatUsd(0)).toBe('$0.00');
    expect(formatUsd(0.0042)).toBe('$0.0042');
    expect(formatUsd(12.5)).toBe('$12.50');

    // 2. With custom image, vcpu, memory_gb -> passes machineSpec.imageId, vcpu, memoryGb
    const tag = '123456789012.dkr.ecr.us-east-2.amazonaws.com/exorig/custom-env:latest';
    await client.spawnWorker({ ...baseInput, image_id: tag, vcpu: 8, memory_gb: 16 });
    const specCustom = bodies[1].machineSpec as Record<string, unknown>;
    expect(specCustom.imageId).toBe(tag);
    expect(specCustom.image_id).toBe(tag);
    expect(specCustom.vcpu).toBe(8);
    expect(specCustom.memoryGb).toBe(16);
    expect(specCustom.ttlIdleMinutes).toBe(20);
    expect(specCustom.ttlMaxMinutes).toBe(240);
    expect(specCustom.scratchNvme).toBe(true);
  });

  it('ExoRigApiClient.pushWorker calls POST /api/v1/workers/:id/push and returns branch + pr_url', async () => {
    let calledUrl = '';
    globalThis.fetch = vi.fn(async (url: RequestInfo | URL) => {
      calledUrl = String(url);
      return new Response(
        JSON.stringify({
          status: 'pushed',
          branch: 'exorig/wrk-9',
          commit_sha: 'f00ba44',
          files_changed: 2,
          pr_url: 'https://github.com/org/repo/pull/77',
          pr_number: 77,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const client = new ExoRigApiClient({
      baseUrl: 'https://api.exorig.dev',
      accessToken: 'tok',
      tenantId: 'tenant-1',
    });
    const res = await client.pushWorker('wrk-9', { branch: 'exorig/wrk-9' });
    expect(calledUrl).toBe('https://api.exorig.dev/api/v1/workers/wrk-9/push');
    expect(res.pr_url).toBe('https://github.com/org/repo/pull/77');
    expect(res.pr_number).toBe(77);
  });

  it('normalizes latestSnapshotSeq and last_snapshot_error on stopWorker and renders snapshot warning + live Logs drawer', async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          worker: {
            workerId: 'wrk-snap-1',
            agentProfile: 'claude-code',
            state: 'stopped',
            latestSnapshotSeq: 4,
            lastSnapshotSaved: false,
            lastSnapshotError: 'S3 upload timeout',
            machineSpec: { os: 'linux', compute: 'cpu-small', display: 'headless' },
          },
          snapshot_saved: false,
          snapshot_seq: 4,
          snapshot_error: 'S3 upload timeout',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    ) as unknown as typeof fetch;

    const client = new ExoRigApiClient({
      baseUrl: 'https://api.exorig.dev',
      accessToken: 'tok',
      tenantId: 'tenant-1',
    });
    const stopped = await client.stopWorker('wrk-snap-1');
    expect(stopped.snapshot_seq).toBe(4);
    expect(stopped.last_snapshot_saved).toBe(false);
    expect(stopped.last_snapshot_error).toBe('S3 upload timeout');

    // Also test WorkersGridPanel warning banner + inline Logs drawer
    Object.defineProperty(globalThis, 'window', {
      value: {
        setInterval: () => 1,
        clearInterval: () => {},
        setTimeout: globalThis.setTimeout.bind(globalThis),
        clearTimeout: globalThis.clearTimeout.bind(globalThis),
        addEventListener: () => {},
        removeEventListener: () => {},
      },
      configurable: true,
      writable: true,
    });

    const onFetchWorkerLogs = vi.fn(async (): Promise<WorkerLogsResponse> => ({
      worker_id: 'wrk-snap-1',
      state: 'stopped',
      running: false,
      snapshot_seq: 4,
      last_snapshot_error: 'S3 upload timeout',
      next_since: 2,
      entries: [
        { seq: 1, timestamp: '13:45:00', source: 'hub', level: 'info', message: 'Workspace cloned' },
        { seq: 2, timestamp: '13:45:10', source: 'agent', level: 'info', message: 'Tests completed' },
      ],
    }));

    const harness = mountComponent(WorkersGridPanel, {
      workers: [stopped],
      credentials: [],
      activeProjectId: 'prj-1',
      hardStopActive: false,
      onOpenDesktop: () => {},
      onSnapshotAndSwitch: () => {},
      onFetchWorkerLogs,
      onStopWorker: () => {},
      onResumeWorker: () => {},
      onSpawnWorker: () => {},
    });

    let tree = harness.render();
    // Wave 31 defaults WorkersGridPanel to Active filter; switch to Stopped to view stopped worker
    const viewStoppedBtn = findElements(
      tree,
      (el) => el.type === 'button' && textContentOf(el).includes('View 1 Stopped'),
    )[0];
    expect(viewStoppedBtn).toBeDefined();
    (viewStoppedBtn.props.onClick as () => void)();
    tree = harness.render();

    expect(renderToStaticMarkup(tree)).toContain('Snapshot warning:');
    expect(renderToStaticMarkup(tree)).toContain('S3 upload timeout');

    const logsBtn = findElements(
      tree,
      (el) => el.type === 'button' && textContentOf(el).trim() === 'Logs',
    )[0];
    expect(logsBtn).toBeDefined();
    (logsBtn.props.onClick as () => void)();

    // Re-render to mount drawer & trigger useEffect poll
    harness.render();
    await new Promise((r) => setTimeout(r, 10));
    tree = harness.render();

    const html = renderToStaticMarkup(tree);
    expect(onFetchWorkerLogs).toHaveBeenCalledWith('wrk-snap-1', 0, 200);
    expect(html).toContain('Live Output · wrk-snap-1');
    expect(html).toContain('Workspace cloned');
    expect(html).toContain('Tests completed');
  });
});
