import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { NewProjectModal } from '../src/components/NewProjectModal';
import { TenantSettingsPanel } from '../src/components/TenantSettingsPanel';
import {
  normalizeIntegerDraftOnBlur,
  sanitizeIntegerDraft,
  validateIntegerDraft,
} from '../src/utils/numericInput';
import type { GitHubAccessibleRepo, GitHubConnectionStatus, TenantProfile } from '../src/types/exorig';

const SAMPLE_GITHUB_REPOS: GitHubAccessibleRepo[] = [
  {
    id: 101,
    full_name: 'acme/core-api',
    name: 'core-api',
    owner: 'acme',
    private: true,
    default_branch: 'main',
    clone_url: 'https://github.com/acme/core-api.git',
    html_url: 'https://github.com/acme/core-api',
  },
  {
    id: 102,
    full_name: 'acme/web-client',
    name: 'web-client',
    owner: 'acme',
    private: false,
    default_branch: 'develop',
    clone_url: 'https://github.com/acme/web-client.git',
    html_url: 'https://github.com/acme/web-client',
  },
];

const SAMPLE_TENANT: TenantProfile = {
  tenant_id: 'tenant-alpha',
  name: 'Core Alpha',
  role: 'admin',
  budget_usd_monthly: 150,
  spent_usd: 12,
  running_machines: 0,
  max_concurrent_machines: 4,
  hard_stop_triggered: false,
  created_at: '2026-12-23T00:00:00Z',
};

const SAMPLE_GITHUB_STATUS: GitHubConnectionStatus = {
  app_configured: true,
  app_slug: 'exorig-dev',
  install_url: 'https://github.com/apps/exorig-dev/installations/new',
  installations: [],
  pat_configured: false,
};

/**
 * Lightweight deterministic React 19 hook harness for testing controlled component
 * state transitions (click handlers, onChange, onBlur, onSubmit) in Node without jsdom.
 */
function mountControlledComponent<P>(
  Component: React.FC<P>,
  initialProps: P,
) {
  const reactInternals = (
    React as unknown as {
      __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE?: { H: unknown };
    }
  ).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  if (!reactInternals) throw new Error('React internals unavailable');

  const stateSlots: unknown[] = [];
  const memoSlots: Array<{ value: unknown; deps?: unknown[] }> = [];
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
          memoSlots[idx] = { value: fn(), deps };
        }
        return memoSlots[idx].value;
      },
      useCallback: (fn: unknown) => fn,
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

  return { render, getTree: () => lastTree! };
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

describe('NewProjectModal UX simplification', () => {
  it('renders NO Default Cloud Machine Preset or Default Agent pickers and starts with 0 placeholder repo rows', () => {
    const html = renderToStaticMarkup(
      <NewProjectModal
        open={true}
        githubRepos={SAMPLE_GITHUB_REPOS}
        onClose={() => {}}
        onCreate={async () => {}}
      />,
    );

    expect(html).not.toContain('Default Cloud Machine Preset');
    expect(html).not.toContain('Default Agent');
    expect(html).not.toContain('Code CPU');
    expect(html).not.toContain('Desktop GPU');
    expect(html).not.toContain('data-testid="mounted-repo-row"');
    expect(html).not.toContain('https://github.com/org/repo.git');
    expect(html).toContain('Add Custom URL');
    expect(html).toContain('acme/core-api');
  });

  it('toggles GitHub repo chips cleanly (select -> mount, click again -> unmount) and keeps Advanced collapsed by default', () => {
    const harness = mountControlledComponent(NewProjectModal, {
      open: true,
      githubRepos: SAMPLE_GITHUB_REPOS,
      onClose: () => {},
      onCreate: async () => {},
    });

    // Initial render: 0 mounted rows
    let tree = harness.render();
    expect(findElements(tree, (el) => el.props['data-testid'] === 'mounted-repo-row')).toHaveLength(0);

    // Click `acme/core-api` chip -> mounts 1 repo row, Advanced fields collapsed
    const chip = findElements(
      tree,
      (el) => el.type === 'button' && textContentOf(el).includes('acme/core-api'),
    )[0];
    expect(chip).toBeDefined();
    (chip.props.onClick as () => void)();

    tree = harness.render();
    expect(findElements(tree, (el) => el.props['data-testid'] === 'mounted-repo-row')).toHaveLength(1);
    expect(renderToStaticMarkup(tree)).not.toContain('Sync Strategy');

    // Expand per-row Advanced toggle -> reveals Sync Strategy / Mount Path / Branch
    const advBtn = findElements(
      tree,
      (el) => el.type === 'button' && textContentOf(el).includes('Advanced'),
    )[0];
    expect(advBtn).toBeDefined();
    (advBtn.props.onClick as () => void)();

    tree = harness.render();
    expect(renderToStaticMarkup(tree)).toContain('Sync Strategy');
    expect(renderToStaticMarkup(tree)).toContain('Mount Path');

    // Click `acme/core-api` chip again -> unmounts cleanly back to 0 rows
    const selectedChip = findElements(
      tree,
      (el) => el.type === 'button' && textContentOf(el).includes('acme/core-api'),
    )[0];
    (selectedChip.props.onClick as () => void)();

    tree = harness.render();
    expect(findElements(tree, (el) => el.props['data-testid'] === 'mounted-repo-row')).toHaveLength(0);
  });
});

describe('Numeric input draft helpers & TenantSettingsPanel inputs (no undeletable leading 0)', () => {
  it('sanitizeIntegerDraft allows empty string and strips leading zeros cleanly', () => {
    expect(sanitizeIntegerDraft('')).toBe('');
    expect(sanitizeIntegerDraft('250')).toBe('250');
    expect(sanitizeIntegerDraft('0250')).toBe('250');
    expect(sanitizeIntegerDraft('00042')).toBe('42');
    expect(sanitizeIntegerDraft('0')).toBe('0');
    expect(normalizeIntegerDraftOnBlur('', 25, 5000)).toBe('');
    expect(normalizeIntegerDraftOnBlur('0250', 25, 5000)).toBe('250');
    expect(validateIntegerDraft('', 'Monthly USD Hard Cap', 25, 5000).ok).toBe(false);
    expect(validateIntegerDraft('250', 'Monthly USD Hard Cap', 25, 5000)).toEqual({
      ok: true,
      value: 250,
    });
  });

  it('Monthly USD Hard Cap and Max Concurrent Machines clear to "" and accept "250" without ever turning into "0250"', async () => {
    const onUpdateTenant = vi.fn(async () => {});
    const harness = mountControlledComponent(TenantSettingsPanel, {
      tenant: SAMPLE_TENANT,
      isAdmin: true,
      invites: [],
      credentials: [],
      githubStatus: SAMPLE_GITHUB_STATUS,
      cliLoginSnippet: 'exorig login',
      onUpdateTenant,
      onCreateInvite: async () => ({
        code: 'EXOR-1',
        budget_usd_monthly: 150,
        max_concurrent_machines: 4,
        expires_at: '2026-12-30T00:00:00Z',
        created_by: 'admin@exorig.dev',
      }),
      onCreateCredential: async () => {},
      onSetDefaultCredential: async () => {},
      onDeleteCredential: async () => {},
      onDisconnectGitHub: async () => {},
      onSaveGitHubPat: async () => {},
      onDeleteGitHubPat: async () => {},
    });

    const findInputByLabel = (tree: React.ReactElement, labelText: string) => {
      const label = findElements(
        tree,
        (el) => el.type === 'label' && textContentOf(el).includes(labelText),
      )[0];
      expect(label, `label "${labelText}" not found`).toBeDefined();
      const input = findElements(label, (el) => el.type === 'input')[0];
      expect(input, `input inside "${labelText}" not found`).toBeDefined();
      return input;
    };

    let tree = harness.render();
    let budgetInput = findInputByLabel(tree, 'Monthly USD Hard Cap');
    let maxMachinesInput = findInputByLabel(tree, 'Max Concurrent Machines');
    expect(budgetInput.props.value).toBe('150');
    expect(maxMachinesInput.props.value).toBe('4');

    // 1. User clears Monthly USD Hard Cap completely -> MUST stay "" (never snap to "0")
    (budgetInput.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: '' },
    });
    (maxMachinesInput.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: '' },
    });

    tree = harness.render();
    budgetInput = findInputByLabel(tree, 'Monthly USD Hard Cap');
    maxMachinesInput = findInputByLabel(tree, 'Max Concurrent Machines');
    expect(budgetInput.props.value).toBe('');
    expect(maxMachinesInput.props.value).toBe('');

    // 2. User types "250" and "8" -> MUST be "250" and "8", NEVER "0250" or "08"
    (budgetInput.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: '250' },
    });
    (maxMachinesInput.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: '8' },
    });

    tree = harness.render();
    budgetInput = findInputByLabel(tree, 'Monthly USD Hard Cap');
    maxMachinesInput = findInputByLabel(tree, 'Max Concurrent Machines');
    expect(budgetInput.props.value).toBe('250');
    expect(maxMachinesInput.props.value).toBe('8');

    // 3. Submit quota form -> passes clean numeric 250 and 8 to onUpdateTenant
    const quotaForm = findElements(
      tree,
      (el) => el.type === 'form' && textContentOf(el).includes('Monthly USD Hard Cap'),
    )[0];
    expect(quotaForm).toBeDefined();
    await (quotaForm.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({
      preventDefault: () => {},
    });

    expect(onUpdateTenant).toHaveBeenCalledTimes(1);
    expect(onUpdateTenant).toHaveBeenCalledWith({
      budget_usd_monthly: 250,
      max_concurrent_machines: 8,
    });
  });
});
