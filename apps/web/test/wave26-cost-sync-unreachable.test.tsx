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

const RUNNING_AWS_WORKER: WorkerRecord = {
  worker_id: 'wrk-aws-26',
  name: 'aws-code-01',
  tenant_id: 'tenant-1',
  agent: 'claude-code',
  actual_provider: 'aws-ec2',
  state: 'running',
  instance_type: 'c7i.2xlarge',
  hourly_rate_usd: 0.357,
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
  session_id: 'ses-aws-26',
  load_session_supported: true,
  snapshot_seq: 3,
  uptime_minutes: 42,
  gpu_paused: false,
  desktop_available: false,
  region: 'us-east-2',
};

const UNREACHABLE_WORKER: WorkerRecord = {
  ...RUNNING_AWS_WORKER,
  worker_id: 'wrk-dead-26',
  name: 'lost-modal-01',
  actual_provider: 'modal',
  state: 'unreachable',
  hourly_rate_usd: 0,
  gpu_paused: true,
  error_message: 'Health checks failed 3 consecutive probes',
};

describe('Wave 26 AWS Linux EC2 Cost Estimate, Auto-Push Interval, Sync Main & Unreachable UI', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('displays AWS EC2 c7i.2xlarge pricing vs Modal burst and submits numeric-safe auto_push_interval_minutes', () => {
    const onSpawnWorker = vi.fn();
    const harness = mountComponent(WorkersGridPanel, {
      workers: [],
      credentials: [],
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
    // Re-render after useEffect handles externalOpenSpawn -> spawnModalOpen=true
    tree = harness.render();
    // Preset hint references AWS c7i.2xlarge $0.36/h OD ($0.14/h Spot)
    expect(textContentOf(tree)).toContain('$0.36/h OD ($0.14/h Spot)');

    // Expand Advanced options
    const advBtn = findElements(
      tree,
      (el) => el.type === 'button' && textContentOf(el).includes('Advanced compute'),
    )[0];
    (advBtn.props.onClick as () => void)();
    tree = harness.render();

    // Select 8 vCPU -> shows AWS c7i.2xlarge rate
    const vcpu8Btn = findElements(
      tree,
      (el) => el.type === 'button' && textContentOf(el).trim() === '8 vCPU',
    )[0];
    (vcpu8Btn.props.onClick as () => void)();
    tree = harness.render();

    const rateEst = findElements(
      tree,
      (el) => el.props['data-testid'] === 'code-cpu-rate-estimate',
    )[0];
    expect(textContentOf(rateEst)).toContain('c7i.2xlarge');
    expect(textContentOf(rateEst)).toContain('$0.14/h Spot');
    expect(textContentOf(rateEst)).toContain('$0.36/h OD');

    // Fill Auto-Push Branch and Auto-push interval (min) using text inputMode="numeric"
    const branchInput = findElements(
      tree,
      (el) => el.type === 'input' && el.props['aria-label'] === 'Auto-Push Branch',
    )[0];
    const intervalInput = findElements(
      tree,
      (el) => el.type === 'input' && el.props['aria-label'] === 'Auto-push interval (min)',
    )[0];
    expect(intervalInput.props.type).toBe('text');
    expect(intervalInput.props.inputMode).toBe('numeric');

    (branchInput.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'exorig/nightly' },
    });
    (intervalInput.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: '20' },
    });
    tree = harness.render();

    const spawnForm = findElements(
      tree,
      (el) => el.type === 'form' && textContentOf(el).includes('Launch Machine'),
    )[0];
    (spawnForm.props.onSubmit as (e: { preventDefault: () => void }) => void)({
      preventDefault: () => {},
    });

    expect(onSpawnWorker).toHaveBeenCalledTimes(1);
    expect(onSpawnWorker.mock.calls[0][0]).toMatchObject({
      vcpu: 8,
      pricing: 'on-demand',
      auto_push_branch: 'exorig/nightly',
      auto_push_interval_minutes: 20,
    });
    harness.unmount();
  });

  it('renders unreachable warning banner with billing stopped and executes Sync Main on running workers', async () => {
    const onSyncWorker = vi.fn(async () => ({
      worker_id: 'wrk-aws-26',
      status: 'synced',
      repos: [{ alias: 'core', branch: 'main', head_sha: 'abcdef1234', status: 'fetched' }],
    }));

    const harness = mountComponent(WorkersGridPanel, {
      workers: [RUNNING_AWS_WORKER, UNREACHABLE_WORKER],
      credentials: [],
      hardStopActive: false,
      onOpenDesktop: vi.fn(),
      onSnapshotAndSwitch: vi.fn(),
      onSyncWorker,
      onStopWorker: vi.fn(),
      onResumeWorker: vi.fn(),
      onSpawnWorker: vi.fn(),
    });

    let tree = harness.render();
    const fullText = textContentOf(tree);
    expect(fullText).toContain('Unreachable');
    expect(fullText).toContain('$0.00/h (billing stopped)');
    expect(fullText).toContain('$0.36/h');

    const unreachableBanner = findElements(
      tree,
      (el) => el.props['data-testid'] === 'worker-unreachable-banner-wrk-dead-26',
    )[0];
    expect(unreachableBanner).toBeDefined();
    expect(textContentOf(unreachableBanner)).toContain('Health checks failed 3 consecutive probes');

    // Open More popover, then click Fetch on running AWS worker
    const moreBtn = findElements(
      tree,
      (el) => el.type === 'button' && el.props['data-testid'] === 'worker-more-toggle-wrk-aws-26',
    )[0];
    expect(moreBtn).toBeDefined();
    (moreBtn.props.onClick as () => void)();
    tree = harness.render();

    const syncBtn = findElements(
      tree,
      (el) => el.type === 'button' && textContentOf(el).trim() === 'Fetch',
    )[0];
    expect(syncBtn).toBeDefined();
    await (syncBtn.props.onClick as () => Promise<void>)();
    tree = harness.render();

    expect(onSyncWorker).toHaveBeenCalledWith('wrk-aws-26', 'fetch');
    const syncRes = findElements(
      tree,
      (el) => el.props['data-testid'] === 'worker-sync-result-wrk-aws-26',
    )[0];
    expect(syncRes).toBeDefined();
    expect(textContentOf(syncRes)).toContain('core (abcdef1)');
    harness.unmount();
  });

  it('wires ExoRigApiClient.syncWorker, spawnWorker auto_push_interval_minutes, and unreachable normalization', async () => {
    let lastUrl = '';
    let lastBody: Record<string, unknown> = {};
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      lastUrl = String(input);
      lastBody = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (lastUrl.endsWith('/sync')) {
        const resObj = {
          worker_id: 'wrk-aws-26',
          status: 'synced',
          repos: [{ alias: 'core', branch: 'main', head_sha: '1234567', status: 'fetched' }],
        };
        return { ok: true, status: 200, json: async () => resObj, text: async () => JSON.stringify(resObj) };
      }
      const workerObj = {
        worker: {
          workerId: 'wrk-aws-26',
          agentProfile: 'claude-code',
          state: 'unreachable',
          hourlyRateUsd: 0.357,
          autoPushBranch: lastBody.auto_push_branch,
          autoPushIntervalMinutes: lastBody.auto_push_interval_minutes,
        },
      };
      return { ok: true, status: 200, json: async () => workerObj, text: async () => JSON.stringify(workerObj) };
    }) as unknown as typeof fetch;

    const client = new ExoRigApiClient({
      baseUrl: 'https://api.example.invalid',
      accessToken: 'tok-w26',
      tenantId: 'tenant-1',
    });

    const synced = await client.syncWorker('wrk-aws-26', 'core');
    expect(lastUrl).toContain('/api/v1/workers/wrk-aws-26/sync');
    expect(lastBody).toEqual({ alias: 'core', repo: 'core' });
    expect(synced.repos?.[0].head_sha).toBe('1234567');

    const spawned = await client.spawnWorker({
      name: 'aws-w26',
      agent: 'claude-code',
      preset: 'code-cpu',
      provider: 'auto',
      os: 'linux',
      compute: 'cpu-large',
      display: 'headless',
      pricing: 'on-demand',
      scratch_nvme: false,
      ttl_idle_minutes: 20,
      ttl_max_minutes: 240,
      auto_push_branch: 'exorig/w26',
      auto_push_interval_minutes: 15,
    });
    expect(lastBody.auto_push_interval_minutes).toBe(15);
    expect(lastBody.autoPushIntervalMinutes).toBe(15);
    expect(spawned.state).toBe('unreachable');
    expect(spawned.hourly_rate_usd).toBe(0);
    expect(spawned.gpu_paused).toBe(true);
    expect(spawned.auto_push_interval_minutes).toBe(15);
  });
});
