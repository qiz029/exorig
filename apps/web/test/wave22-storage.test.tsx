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

describe('Wave 22 Configurable Persistent Root & Data Disks for Desktop GPU', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('computes live monthly storage pricing for 1 TB st1 and 1 TB sc1 and submits root_disk_gb/data_disk_gb/data_disk_type', () => {
    const onSpawnWorker = vi.fn();
    const harness = mountComponent(WorkersGridPanel, {
      workers: [],
      credentials: [],
      activeProjectId: 'prj-1',
      defaultPreset: 'desktop-gpu',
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
      defaultPreset: 'desktop-gpu',
      hardStopActive: false,
      externalOpenSpawn: false,
      onOpenDesktop: () => {},
      onSnapshotAndSwitch: () => {},
      onStopWorker: () => {},
      onResumeWorker: () => {},
      onSpawnWorker,
    });

    // Default: C: 150 GB ($12.00/mo), D: None
    expect(textContentOf(tree)).toContain('Est. persistent storage: $12.00/mo ($12.00 C:) · $0/h GPU when stopped');

    // Select Data Disk 1 TB -> default st1 ($45.00/mo) => $57.00/mo total
    const data1TbBtn = findElements(
      tree,
      (el) => el.type === 'button' && el.props['aria-label'] === 'Data Disk 1 TB',
    )[0];
    expect(data1TbBtn).toBeDefined();
    (data1TbBtn.props.onClick as () => void)();
    tree = harness.render();
    expect(textContentOf(tree)).toContain(
      'Est. persistent storage: $57.00/mo ($12.00 C: + $45.00 D:) · $0/h GPU when stopped',
    );

    // Switch Data Disk Type to Cold HDD sc1 ($0.015/GB -> $15.00/mo) => $27.00/mo total
    const diskTypeSelect = findElements(
      tree,
      (el) => el.type === 'select' && el.props['aria-label'] === 'Data Disk Type',
    )[0];
    expect(diskTypeSelect).toBeDefined();
    (diskTypeSelect.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'sc1' },
    });
    tree = harness.render();
    expect(textContentOf(tree)).toContain(
      'Est. persistent storage: $27.00/mo ($12.00 C: + $15.00 D:) · $0/h GPU when stopped',
    );

    // Submit form -> verify disk fields passed to onSpawnWorker
    const form = findElements(
      tree,
      (el) => el.type === 'form' && textContentOf(el).includes('Launch Machine'),
    )[0];
    (form.props.onSubmit as (e: { preventDefault: () => void }) => void)({
      preventDefault: () => {},
    });

    expect(onSpawnWorker).toHaveBeenCalledWith(
      expect.objectContaining({
        preset: 'desktop-gpu',
        pricing: 'on-demand',
        root_disk_gb: 150,
        data_disk_gb: 1000,
        data_disk_type: 'sc1',
      }),
    );
    harness.unmount();
  });

  it('displays subtle disk badge on Desktop GPU worker cards and serializes disk fields in ExoRigApiClient.spawnWorker', async () => {
    const winWorker: WorkerRecord = {
      worker_id: 'wrk-win-d1',
      project_id: 'prj-1',
      name: 'win-large-disk',
      tenant_id: 'tenant-1',
      agent: 'claude-code',
      state: 'running',
      instance_type: 'g6.xlarge',
      hourly_rate_usd: 1.35,
      spec: {
        os: 'windows',
        compute: 'gpu-l4',
        display: 'virtual-gui',
        pricing: 'on-demand',
        image_id: '',
        scratch_nvme: true,
        root_disk_gb: 150,
        data_disk_gb: 1000,
        data_disk_type: 'st1',
        ttl_idle_minutes: 20,
        ttl_max_minutes: 240,
      },
      session_id: 'sess-1',
      load_session_supported: true,
      snapshot_seq: 1,
      uptime_minutes: 5,
      gpu_paused: false,
      desktop_available: true,
      region: 'us-east-2',
    };

    const harness = mountComponent(WorkersGridPanel, {
      workers: [winWorker],
      credentials: [],
      activeProjectId: 'prj-1',
      hardStopActive: false,
      onOpenDesktop: () => {},
      onSnapshotAndSwitch: () => {},
      onStopWorker: () => {},
      onResumeWorker: () => {},
      onSpawnWorker: () => {},
    });
    const tree = harness.render();
    expect(textContentOf(tree)).toContain('C: 150GB · D: 1TB st1');
    harness.unmount();

    let capturedBody: Record<string, unknown> = {};
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          worker: {
            id: 'wrk-win-d1',
            state: 'booting',
            agentProfile: 'claude-code',
            machineSpec: {
              os: 'windows',
              compute: 'gpu-l4',
              display: 'virtual-gui',
              pricing: 'on-demand',
              rootDiskGb: 500,
              dataDiskGb: 1000,
              dataDiskType: 'st1',
            },
          },
        }),
        { status: 202, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    const client = new ExoRigApiClient({ baseUrl: 'https://api.exorig.dev', accessToken: 'tok', tenantId: 't-1' });
    const created = await client.spawnWorker({
      name: 'win-large-disk',
      agent: 'claude-code',
      preset: 'desktop-gpu',
      provider: 'auto',
      os: 'windows',
      compute: 'gpu-l4',
      display: 'virtual-gui',
      pricing: 'on-demand',
      root_disk_gb: 500,
      data_disk_gb: 1000,
      data_disk_type: 'st1',
      scratch_nvme: true,
      ttl_idle_minutes: 20,
      ttl_max_minutes: 240,
    });

    const ms = capturedBody.machineSpec as Record<string, unknown>;
    expect(ms.rootDiskGb).toBe(500);
    expect(ms.root_disk_gb).toBe(500);
    expect(ms.dataDiskGb).toBe(1000);
    expect(ms.data_disk_gb).toBe(1000);
    expect(ms.dataDiskType).toBe('st1');
    expect(ms.data_disk_type).toBe('st1');
    expect(created.spec.root_disk_gb).toBe(500);
    expect(created.spec.data_disk_gb).toBe(1000);
    expect(created.spec.data_disk_type).toBe('st1');
  });
});
