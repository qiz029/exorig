import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { WorkersGridPanel } from '../src/components/WorkersGridPanel';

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

describe('Wave 28.1 Named Machine Presets & Spot Toggle', () => {
  it('renders all 6 preset cards with OD/Spot rates and submits 8c16g + Spot (-60%) toggle cleanly', () => {
    const onSpawnWorker = vi.fn();
    const harness = mountComponent(WorkersGridPanel, {
      workers: [],
      credentials: [],
      activeProjectId: 'prj-1',
      hardStopActive: false,
      externalOpenSpawn: true,
      onExternalSpawnHandled: vi.fn(),
      onOpenDesktop: vi.fn(),
      onSnapshotAndSwitch: vi.fn(),
      onStopWorker: vi.fn(),
      onResumeWorker: vi.fn(),
      onSpawnWorker,
    });

    harness.render();
    let tree = harness.render({
      workers: [],
      credentials: [],
      activeProjectId: 'prj-1',
      hardStopActive: false,
      externalOpenSpawn: false,
      onOpenDesktop: vi.fn(),
      onSnapshotAndSwitch: vi.fn(),
      onStopWorker: vi.fn(),
      onResumeWorker: vi.fn(),
      onSpawnWorker,
    });

    for (const id of ['4c8g', '8c16g', '16c32g', 'gpu-4c16g', 'gpu-8c32g', 'win-gpu-8c32g']) {
      const card = findElements(tree, (el) => el.props['data-testid'] === `preset-card-${id}`)[0];
      expect(card).toBeDefined();
    }

    // Select 8c16g — Linux presets default to Spot (-60%) ON
    const card8c16g = findElements(tree, (el) => el.props['data-testid'] === 'preset-card-8c16g')[0];
    (card8c16g.props.onClick as () => void)();
    tree = harness.render();

    let spotToggle = findElements(tree, (el) => el.props['data-testid'] === 'spot-pricing-toggle')[0];
    expect(spotToggle).toBeDefined();
    expect(textContentOf(spotToggle)).toContain('Spot (-60%) ON');
    expect(textContentOf(tree)).toContain('~$0.14/h');

    // Toggling Spot off switches to On-Demand ($0.36/h), and toggling back on restores Spot (~$0.14/h)
    (spotToggle.props.onClick as () => void)();
    tree = harness.render();
    expect(textContentOf(tree)).toContain('$0.36/h');

    spotToggle = findElements(tree, (el) => el.props['data-testid'] === 'spot-pricing-toggle')[0];
    (spotToggle.props.onClick as () => void)();
    tree = harness.render();
    expect(textContentOf(tree)).toContain('~$0.14/h');

    // Switching to Windows GPU 8c32g resets pricing to on-demand and hides Spot toggle
    const winCard = findElements(tree, (el) => el.props['data-testid'] === 'preset-card-win-gpu-8c32g')[0];
    (winCard.props.onClick as () => void)();
    tree = harness.render();
    expect(findElements(tree, (el) => el.props['data-testid'] === 'spot-pricing-toggle')).toHaveLength(0);

    // Switching back from Windows to a Linux preset restores Spot default
    const backTo8c = findElements(tree, (el) => el.props['data-testid'] === 'preset-card-8c16g')[0];
    (backTo8c.props.onClick as () => void)();
    tree = harness.render();
    const restoredSpot = findElements(tree, (el) => el.props['data-testid'] === 'spot-pricing-toggle')[0];
    expect(restoredSpot).toBeDefined();
    expect(textContentOf(restoredSpot)).toContain('Spot (-60%) ON');

    const spawnForm = findElements(
      tree,
      (el) => el.type === 'form' && textContentOf(el).includes('Launch Machine'),
    )[0];
    (spawnForm.props.onSubmit as (e: { preventDefault: () => void }) => void)({
      preventDefault: () => {},
    });

    expect(onSpawnWorker).toHaveBeenCalledWith(
      expect.objectContaining({
        preset: '8c16g',
        os: 'linux',
        compute: 'cpu-large',
        display: 'headless',
        vcpu: 8,
        memory_gb: 16,
        pricing: 'spot',
      }),
    );
    harness.unmount();
  });
});
