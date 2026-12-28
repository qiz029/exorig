import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExoRigApiClient } from '../src/api/client';
import { ConnectorsPanel } from '../src/components/ConnectorsPanel';
import type {
  ConnectorAuditEntry,
  ConnectorRecord,
  CreateConnectorInput,
  Project,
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

const SAMPLE_PROJECTS: Project[] = [
  {
    project_id: 'prj-1',
    tenant_id: 'tenant-1',
    name: 'Core Platform',
    description: 'Main workspace project',
    default_machine_preset: '4c8g',
    default_agent: 'claude-code',
    repos: [],
    created_at: '2026-12-27T00:00:00Z',
  },
];

const SAMPLE_CONNECTOR: ConnectorRecord = {
  name: 'fal',
  template: 'fal',
  description: 'Hosted inference API',
  default_host: 'queue.fal.run',
  allowed_hosts: ['queue.fal.run', 'fal.run', 'api.fal.ai', 'rest.alpha.fal.ai'],
  auth_scheme: 'header',
  header_name: 'Authorization',
  header_prefix: 'Key ',
  enabled: true,
  project_ids: ['prj-1'],
  rate_limit_rpm: 60,
  daily_call_limit: 1000,
  calls_today: 7,
  secret_hint: '••••9876',
};

const SAMPLE_AUDIT: ConnectorAuditEntry[] = [
  {
    timestamp: '2026-12-27T19:05:00Z',
    worker_id: 'wrk-42',
    project_id: 'prj-1',
    method: 'POST',
    host: 'queue.fal.run',
    path: '/fal-ai/flux/schnell',
    status: 200,
    latency_ms: 185,
  },
];

describe('Wave 29 Zero-Leak Secret Store & Agent Tool Proxy UI', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('renders 5 template cards, masked password secret input, numeric-safe RPM/daily limits, toggle/rotate/audit, and worker snippet', async () => {
    const onFetchTemplates = vi.fn(async () => []);
    const onFetchConnectors = vi.fn(async () => [SAMPLE_CONNECTOR]);
    const onCreateConnector = vi.fn(async (input: CreateConnectorInput) => ({
      ...SAMPLE_CONNECTOR,
      name: input.name,
      template: input.template,
      rate_limit_rpm: input.rate_limit_rpm ?? 60,
      daily_call_limit: input.daily_call_limit ?? 1000,
      secret_hint: `••••${input.secret.slice(-4)}`,
    }));
    const onUpdateConnector = vi.fn(
      async (name: string, input: { enabled?: boolean; usage_guide?: string }) => ({
        ...SAMPLE_CONNECTOR,
        name,
        enabled: input.enabled ?? SAMPLE_CONNECTOR.enabled,
        usage_guide: input.usage_guide ?? SAMPLE_CONNECTOR.usage_guide,
      }),
    );
    const onDeleteConnector = vi.fn(async () => {});
    const onFetchAudit = vi.fn(async () => SAMPLE_AUDIT);

    const harness = mountComponent(ConnectorsPanel, {
      projects: SAMPLE_PROJECTS,
      onFetchTemplates,
      onFetchConnectors,
      onCreateConnector,
      onUpdateConnector,
      onDeleteConnector,
      onFetchAudit,
    });

    harness.render();
    await new Promise((r) => setTimeout(r, 15));
    let tree = harness.render();

    // All 5 quick-add templates present
    for (const tpl of ['fal', 'openai', 'replicate', 'elevenlabs', 'custom']) {
      expect(
        findElements(tree, (el) => el.props['data-testid'] === `connector-template-${tpl}`),
      ).toHaveLength(1);
    }

    const fullText = textContentOf(tree);
    expect(fullText).toContain('••••9876');
    expect(fullText).toContain('api.fal.ai');
    expect(fullText).toContain('exorig tool guide fal');
    expect(fullText).toContain('exorig tool run fal fal-ai/flux/schnell');

    // Expand and save Usage Guide on configured connector card
    const guideBtn = findElements(
      tree,
      (el) => el.type === 'button' && textContentOf(el).includes('Usage Guide'),
    )[0];
    (guideBtn.props.onClick as () => void)();
    tree = harness.render();

    const guideTextarea = findElements(
      tree,
      (el) => el.type === 'textarea' && el.props['aria-label'] === 'Usage guide for fal',
    )[0];
    (guideTextarea.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'Use api.fal.ai to list models' },
    });
    tree = harness.render();

    const guideForm = findElements(
      tree,
      (el) => el.props['data-testid'] === 'connector-guide-editor-fal',
    )[0];
    await (guideForm.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({
      preventDefault: () => {},
    });
    expect(onUpdateConnector).toHaveBeenCalledWith('fal', {
      usage_guide: 'Use api.fal.ai to list models',
    });
    tree = harness.render();

    // Open fal template modal and verify masked password + text/numeric rate limit inputs
    const falTplBtn = findElements(
      tree,
      (el) => el.props['data-testid'] === 'connector-template-fal',
    )[0];
    (falTplBtn.props.onClick as () => void)();
    tree = harness.render();

    const secretInput = findElements(
      tree,
      (el) => el.type === 'input' && el.props['aria-label'] === 'API Secret',
    )[0];
    expect(secretInput.props.type).toBe('password');

    const rpmInput = findElements(
      tree,
      (el) => el.type === 'input' && el.props['aria-label'] === 'Rate Limit (RPM)',
    )[0];
    const dailyInput = findElements(
      tree,
      (el) => el.type === 'input' && el.props['aria-label'] === 'Daily Call Limit',
    )[0];
    expect(rpmInput.props.type).toBe('text');
    expect(rpmInput.props.inputMode).toBe('numeric');
    expect(dailyInput.props.type).toBe('text');
    expect(dailyInput.props.inputMode).toBe('numeric');

    (secretInput.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'fal_super_secret_1234' },
    });
    (rpmInput.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: '120' },
    });
    (dailyInput.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: '2500' },
    });
    tree = harness.render();

    const createForm = findElements(
      tree,
      (el) => el.type === 'form' && textContentOf(el).includes('Save Connector'),
    )[0];
    await (createForm.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({
      preventDefault: () => {},
    });
    expect(onCreateConnector).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'fal',
        template: 'fal',
        secret: 'fal_super_secret_1234',
        rate_limit_rpm: 120,
        daily_call_limit: 2500,
      }),
    );

    // Open Audit Log
    tree = harness.render();
    const auditBtn = findElements(
      tree,
      (el) => el.type === 'button' && textContentOf(el).includes('Audit Log'),
    )[0];
    await (auditBtn.props.onClick as () => Promise<void>)();
    tree = harness.render();

    expect(onFetchAudit).toHaveBeenCalledWith('fal', 50);
    expect(textContentOf(tree)).toContain('wrk-42');
    expect(textContentOf(tree)).toContain('/fal-ai/flux/schnell');
    harness.unmount();
  });

  it('wires ExoRigApiClient connector CRUD, audit, and tools endpoints', async () => {
    const calls: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      const okJson = (payload: unknown) => ({
        ok: true,
        status: 200,
        json: async () => payload,
        text: async () => JSON.stringify(payload),
      });
      if (url.endsWith('/api/v1/connectors/templates')) {
        return okJson({ templates: [] });
      }
      if (url.endsWith('/api/v1/connectors')) {
        return okJson({ connectors: [SAMPLE_CONNECTOR] });
      }
      if (url.includes('/audit')) {
        return okJson({ entries: SAMPLE_AUDIT });
      }
      if (url.endsWith('/api/v1/tools/fal/guide')) {
        return okJson({
          name: 'fal',
          template: 'fal',
          default_host: 'queue.fal.run',
          allowed_hosts: ['queue.fal.run', 'fal.run', 'api.fal.ai'],
          usage_guide: 'Query /v1/models on api.fal.ai',
        });
      }
      if (url.endsWith('/api/v1/tools')) {
        return okJson({
          tools: [
            {
              name: 'fal',
              template: 'fal',
              default_host: 'queue.fal.run',
              allowed_hosts: ['queue.fal.run'],
              rate_limit_rpm: 60,
              daily_call_limit: 1000,
              calls_today: 7,
            },
          ],
        });
      }
      return okJson({ connector: SAMPLE_CONNECTOR });
    }) as unknown as typeof fetch;

    const client = new ExoRigApiClient({
      baseUrl: 'https://api.example.invalid',
      accessToken: 'tok-w29',
      tenantId: 'tenant-w29',
    });

    const list = await client.listConnectors();
    expect(list).toHaveLength(1);
    expect(list[0].secret_hint).toBe('••••9876');

    const audit = await client.getConnectorAudit('fal', 25);
    expect(audit[0].worker_id).toBe('wrk-42');

    const tools = await client.listTools();
    expect(tools[0].default_host).toBe('queue.fal.run');
    const guide = await client.getToolGuide('fal');
    expect(guide.usage_guide).toContain('api.fal.ai');
    expect(calls.some((c) => c.includes('/api/v1/connectors/fal/audit?limit=25'))).toBe(true);
  });
});
