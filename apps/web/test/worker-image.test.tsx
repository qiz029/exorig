import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi, afterEach } from 'vitest';
import { ExoRigApiClient } from '../src/api/client';
import { WorkersGridPanel } from '../src/components/WorkersGridPanel';
import type { SpawnWorkerInput } from '../src/types/exorig';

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

    const imgLabel = findElements(
      tree,
      (el) => el.type === 'label' && textContentOf(el).includes('Environment Image (optional)'),
    )[0];
    const imgInput = findElements(imgLabel, (el) => el.type === 'input')[0];
    expect(imgInput).toBeDefined();

    const customTag = '908244052941.dkr.ecr.us-east-2.amazonaws.com/exorig/custom-env:latest';
    (imgInput.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: `  ${customTag}  ` },
    });

    tree = harness.render();
    const form = findElements(tree, (el) => el.type === 'form')[0];
    (form.props.onSubmit as (e: { preventDefault: () => void }) => void)({ preventDefault: () => {} });

    expect(onSpawnWorker).toHaveBeenCalledTimes(1);
    const submitted = onSpawnWorker.mock.calls[0][0] as SpawnWorkerInput;
    expect(submitted.image_id).toBe(customTag);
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

    // 1. Without custom image -> omits imageId / image_id and includes camelCase TTL/scratch fields
    await client.spawnWorker(baseInput);
    const specDefault = bodies[0].machineSpec as Record<string, unknown>;
    expect(specDefault.imageId).toBeUndefined();
    expect(specDefault.image_id).toBeUndefined();
    expect(specDefault.ttlIdleMinutes).toBe(20);
    expect(specDefault.ttlMaxMinutes).toBe(240);
    expect(specDefault.scratchNvme).toBe(true);

    // 2. With custom image -> passes machineSpec.imageId & machineSpec.image_id
    const tag = '908244052941.dkr.ecr.us-east-2.amazonaws.com/exorig/custom-env:latest';
    await client.spawnWorker({ ...baseInput, image_id: tag });
    const specCustom = bodies[1].machineSpec as Record<string, unknown>;
    expect(specCustom.imageId).toBe(tag);
    expect(specCustom.image_id).toBe(tag);
    expect(specCustom.ttlIdleMinutes).toBe(20);
    expect(specCustom.ttlMaxMinutes).toBe(240);
    expect(specCustom.scratchNvme).toBe(true);
  });
});
