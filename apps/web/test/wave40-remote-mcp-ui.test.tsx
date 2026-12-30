import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExoRigApiClient } from '../src/api/client';
import { ConnectorsPanel } from '../src/components/ConnectorsPanel';
import { I18nProvider } from '../src/i18n/I18nContext';
import type {
  ConnectorAuditEntry,
  CreateRemoteMcpServerInput,
  McpServerTestResult,
  Project,
  RemoteMcpServerRecord,
  UpdateRemoteMcpServerInput,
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
    const pendingEffects: Array<{ idx: number; fn: () => void | (() => void); deps?: unknown[] }> =
      [];

    const prevDispatcher = reactInternals.H;
    reactInternals.H = {
      useState: (init: unknown) => {
        const idx = stateIdx++;
        if (!(idx in stateSlots)) {
          stateSlots[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
        }
        const setter = (next: unknown) => {
          stateSlots[idx] =
            typeof next === 'function'
              ? (next as (prev: unknown) => unknown)(stateSlots[idx])
              : next;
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
      effectSlots[eff.idx] = {
        deps: eff.deps,
        cleanup: typeof cleanup === 'function' ? cleanup : undefined,
      };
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
    project_id: 'prj-core',
    tenant_id: 'tenant-1',
    name: 'Core Platform',
    slug: 'core-platform',
    description: 'Main workspace project',
    default_machine_preset: '4c8g',
    default_agent: 'claude-code',
    repos: [],
    created_at: '2026-12-27T00:00:00Z',
    updated_at: '2026-12-27T00:00:00Z',
  },
];

const PUBLIC_MCP_SERVER: RemoteMcpServerRecord = {
  name: 'docs-public',
  endpoint_url: 'https://mcp.docs.example.com/mcp',
  transport: 'streamable-http',
  description: 'Public documentation search MCP',
  auth_scheme: 'none',
  enabled: true,
  project_ids: [],
  rate_limit_rpm: 120,
  daily_call_limit: 5000,
  calls_today: 14,
  proxy_url: 'https://api.exorig.dev/mcp-proxy/docs-public',
};

const VAULTED_MCP_SERVER: RemoteMcpServerRecord = {
  name: 'asset-catalog',
  endpoint_url: 'https://mcp.catalog.example.com/sse',
  transport: 'sse',
  description: 'Authenticated asset catalog MCP',
  auth_scheme: 'bearer',
  enabled: true,
  project_ids: ['prj-core'],
  rate_limit_rpm: 60,
  daily_call_limit: 1000,
  calls_today: 3,
  cost_per_call_usd: 0.015,
  secret_hint: '••••7890',
  proxy_url: 'https://api.exorig.dev/mcp-proxy/asset-catalog',
};

const SAMPLE_TEST_RESULT: McpServerTestResult = {
  ok: true,
  status: 200,
  latency_ms: 118,
  protocol_version: '2025-03-26',
  server_info: {
    name: 'docs-mcp',
    title: 'Docs MCP Server',
    version: '1.4.2',
  },
  tools_count: 2,
  tool_names: ['search_characters', 'get_character'],
  instructions_preview: 'Use search_characters before fetching full character records.',
};

const SAMPLE_MCP_AUDIT: ConnectorAuditEntry[] = [
  {
    timestamp: '2026-12-30T02:10:00Z',
    worker_id: 'wrk-mcp-1',
    project_id: 'prj-core',
    method: 'POST',
    host: 'mcp.docs.example.com',
    path: '/mcp',
    status: 200,
    latency_ms: 94,
  },
];

describe('Wave 40 Bilingual External Remote MCP Servers UI', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('renders External MCP Servers section in both English and Simplified Chinese via I18nProvider', () => {
    const baseProps = {
      projects: SAMPLE_PROJECTS,
      onFetchTemplates: vi.fn(async () => []),
      onFetchConnectors: vi.fn(async () => []),
      onCreateConnector: vi.fn(),
      onUpdateConnector: vi.fn(),
      onDeleteConnector: vi.fn(),
      onFetchAudit: vi.fn(async () => []),
    };

    const enHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <ConnectorsPanel {...baseProps} />
      </I18nProvider>,
    );
    expect(enHtml).toContain('data-testid="remote-mcp-servers-section"');
    expect(enHtml).toContain('External MCP Servers');
    expect(enHtml).toContain('data-testid="add-mcp-server-btn"');
    expect(enHtml).toContain('Add MCP Server');
    expect(enHtml).toContain('exorig mcp-server sync');
    expect(enHtml).not.toContain('type="number"');

    const zhHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="zh">
        <ConnectorsPanel {...baseProps} />
      </I18nProvider>,
    );
    expect(zhHtml).toContain('data-testid="remote-mcp-servers-section"');
    expect(zhHtml).toContain('外部 MCP 服务');
    expect(zhHtml).toContain('添加外部 MCP');
    expect(zhHtml).toContain('exorig mcp-server sync');
    expect(zhHtml).not.toContain('type="number"');
  });

  it('displays public and vaulted MCP servers, discovers tools inline, opens modal with zero <input type="number">, and handles CRUD + audit', async () => {
    const onFetchMcpServers = vi.fn(async () => [PUBLIC_MCP_SERVER, VAULTED_MCP_SERVER]);
    const onCreateMcpServer = vi.fn(async (input: CreateRemoteMcpServerInput) => ({
      name: input.name,
      endpoint_url: input.endpoint_url,
      transport: input.transport ?? 'streamable-http',
      description: input.description,
      auth_scheme: input.auth_scheme ?? 'none',
      enabled: input.enabled ?? true,
      project_ids: input.project_ids ?? [],
      rate_limit_rpm: input.rate_limit_rpm ?? 60,
      daily_call_limit: input.daily_call_limit ?? 1000,
      calls_today: 0,
      cost_per_call_usd: input.cost_per_call_usd,
      secret_hint: input.secret ? `••••${input.secret.slice(-4)}` : undefined,
      proxy_url: `https://api.exorig.dev/mcp-proxy/${input.name}`,
    }));
    const onUpdateMcpServer = vi.fn(
      async (name: string, patch: UpdateRemoteMcpServerInput) => ({
        ...VAULTED_MCP_SERVER,
        name,
        ...patch,
        secret_hint: patch.secret ? `••••${patch.secret.slice(-4)}` : VAULTED_MCP_SERVER.secret_hint,
      }),
    );
    const onDeleteMcpServer = vi.fn(async () => {});
    const onTestMcpServer = vi.fn(async () => SAMPLE_TEST_RESULT);
    const onFetchMcpServerAudit = vi.fn(async () => SAMPLE_MCP_AUDIT);

    const harness = mountComponent(ConnectorsPanel, {
      projects: SAMPLE_PROJECTS,
      onFetchTemplates: vi.fn(async () => []),
      onFetchConnectors: vi.fn(async () => []),
      onCreateConnector: vi.fn(),
      onUpdateConnector: vi.fn(),
      onDeleteConnector: vi.fn(),
      onFetchAudit: vi.fn(async () => []),
      onFetchMcpServers,
      onCreateMcpServer,
      onUpdateMcpServer,
      onDeleteMcpServer,
      onTestMcpServer,
      onFetchMcpServerAudit,
    });

    harness.render();
    await new Promise((r) => setTimeout(r, 15));
    let tree = harness.render();

    // Both public & vaulted MCP server cards render with expected badges & proxy URLs
    const publicCard = findElements(
      tree,
      (el) => el.props['data-testid'] === 'mcp-server-card-docs-public',
    )[0];
    const vaultedCard = findElements(
      tree,
      (el) => el.props['data-testid'] === 'mcp-server-card-asset-catalog',
    )[0];
    expect(publicCard).toBeDefined();
    expect(vaultedCard).toBeDefined();

    const publicText = textContentOf(publicCard);
    expect(publicText).toContain('https://mcp.docs.example.com/mcp');
    expect(publicText).toContain('Streamable HTTP');
    expect(publicText).toContain('Public · No Auth');
    expect(publicText).toContain('All projects');
    expect(publicText).toContain('https://api.exorig.dev/mcp-proxy/docs-public');
    expect(publicText).toContain('exorig mcp-server sync');

    const vaultedText = textContentOf(vaultedCard);
    expect(vaultedText).toContain('https://mcp.catalog.example.com/sse');
    expect(vaultedText).toContain('SSE');
    expect(vaultedText).toContain('Bearer · ••••7890');
    expect(vaultedText).toContain('Core Platform');
    expect(vaultedText).toContain('$0.0150/call');

    // Click Test & Discover Tools on public server
    const testBtn = findElements(
      tree,
      (el) => el.props['data-testid'] === 'test-mcp-server-docs-public',
    )[0];
    await (testBtn.props.onClick as () => Promise<void>)();
    tree = harness.render();

    expect(onTestMcpServer).toHaveBeenCalledWith('docs-public');
    const testBanner = findElements(
      tree,
      (el) => el.props['data-testid'] === 'mcp-test-result-docs-public',
    )[0];
    expect(testBanner).toBeDefined();
    const bannerText = textContentOf(testBanner);
    expect(bannerText).toContain('Connected · 118ms · 2 tools discovered');
    expect(bannerText).toContain('search_characters');
    expect(bannerText).toContain('get_character');

    // Open Audit Log for docs-public
    const mcpAuditBtn = findElements(
      tree,
      (el) => el.props['data-testid'] === 'audit-mcp-server-docs-public',
    )[0];
    await (mcpAuditBtn.props.onClick as () => Promise<void>)();
    tree = harness.render();
    expect(onFetchMcpServerAudit).toHaveBeenCalledWith('docs-public', 50);
    const mcpAuditPanel = findElements(
      tree,
      (el) => el.props['data-testid'] === 'mcp-audit-panel',
    )[0];
    expect(mcpAuditPanel).toBeDefined();
    expect(textContentOf(mcpAuditPanel)).toContain('wrk-mcp-1');

    // Open Add MCP Server Modal and verify zero <input type="number"> & conditional secret field
    const addBtn = findElements(
      tree,
      (el) => el.props['data-testid'] === 'add-mcp-server-btn',
    )[0];
    (addBtn.props.onClick as () => void)();
    tree = harness.render();

    const modal = findElements(
      tree,
      (el) => el.props['data-testid'] === 'add-mcp-server-modal',
    )[0];
    expect(modal).toBeDefined();

    // Strictly ZERO <input type="number"> anywhere in the rendered tree
    const numberInputs = findElements(
      tree,
      (el) => el.type === 'input' && el.props.type === 'number',
    );
    expect(numberInputs).toHaveLength(0);

    // Default auth_scheme is 'none', so secret input MUST be hidden
    expect(
      findElements(tree, (el) => el.props['data-testid'] === 'mcp-server-secret-input'),
    ).toHaveLength(0);

    // Switch auth scheme to 'bearer' -> password secret input appears
    const authSelect = findElements(
      tree,
      (el) => el.props['data-testid'] === 'mcp-server-auth-scheme-select',
    )[0];
    (authSelect.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'bearer' },
    });
    tree = harness.render();

    const secretInput = findElements(
      tree,
      (el) => el.props['data-testid'] === 'mcp-server-secret-input',
    )[0];
    expect(secretInput).toBeDefined();
    expect(secretInput.props.type).toBe('password');

    // Fill out Add MCP Server form and submit
    const nameInput = findElements(
      tree,
      (el) => el.props['data-testid'] === 'mcp-server-name-input',
    )[0];
    const urlInput = findElements(
      tree,
      (el) => el.props['data-testid'] === 'mcp-server-url-input',
    )[0];
    const rpmInput = findElements(
      tree,
      (el) => el.props['data-testid'] === 'mcp-server-rpm-input',
    )[0];
    const costInput = findElements(
      tree,
      (el) => el.props['data-testid'] === 'mcp-server-cost-input',
    )[0];
    expect(rpmInput.props.type).toBe('text');
    expect(rpmInput.props.inputMode).toBe('numeric');
    expect(costInput.props.type).toBe('text');
    expect(costInput.props.inputMode).toBe('decimal');

    (nameInput.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'knowledge-hub' },
    });
    (urlInput.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'https://mcp.knowledge.example.com/mcp' },
    });
    (secretInput.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'tok_live_secret_4321' },
    });
    (rpmInput.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: '90' },
    });
    (costInput.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: '0.02' },
    });
    tree = harness.render();

    const modalForm = findElements(
      findElements(tree, (el) => el.props['data-testid'] === 'add-mcp-server-modal')[0],
      (el) => el.type === 'form',
    )[0];
    await (modalForm.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({
      preventDefault: () => {},
    });

    expect(onCreateMcpServer).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'knowledge-hub',
        endpoint_url: 'https://mcp.knowledge.example.com/mcp',
        transport: 'streamable-http',
        auth_scheme: 'bearer',
        secret: 'tok_live_secret_4321',
        rate_limit_rpm: 90,
        cost_per_call_usd: 0.02,
        enabled: true,
      }),
    );

    // Delete with inline confirmation
    tree = harness.render();
    const deleteBtn = findElements(
      tree,
      (el) => el.props['data-testid'] === 'delete-mcp-server-asset-catalog',
    )[0];
    (deleteBtn.props.onClick as () => void)();
    tree = harness.render();

    const confirmDeleteBtn = findElements(
      tree,
      (el) => el.props['data-testid'] === 'confirm-delete-mcp-server-asset-catalog',
    )[0];
    expect(confirmDeleteBtn).toBeDefined();
    await (confirmDeleteBtn.props.onClick as () => Promise<void>)();
    expect(onDeleteMcpServer).toHaveBeenCalledWith('asset-catalog');

    harness.unmount();
  });

  it('wires ExoRigApiClient methods for all 6 Remote MCP Server endpoints', async () => {
    const calls: Array<{ method: string; url: string; body?: string }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push({ method, url, body: typeof init?.body === 'string' ? init.body : undefined });

      const okJson = (payload: unknown, status = 200) => ({
        ok: true,
        status,
        json: async () => payload,
        text: async () => JSON.stringify(payload),
      });

      if (method === 'GET' && url.endsWith('/api/v1/mcp-servers')) {
        return okJson({ servers: [PUBLIC_MCP_SERVER, VAULTED_MCP_SERVER] });
      }
      if (method === 'POST' && url.endsWith('/api/v1/mcp-servers')) {
        return okJson({ server: PUBLIC_MCP_SERVER }, 201);
      }
      if (method === 'PATCH' && url.endsWith('/api/v1/mcp-servers/docs-public')) {
        return okJson({ server: { ...PUBLIC_MCP_SERVER, enabled: false } });
      }
      if (method === 'DELETE' && url.endsWith('/api/v1/mcp-servers/docs-public')) {
        return okJson({ deleted: true, name: 'docs-public' });
      }
      if (method === 'POST' && url.endsWith('/api/v1/mcp-servers/docs-public/test')) {
        return okJson(SAMPLE_TEST_RESULT);
      }
      if (method === 'GET' && url.includes('/api/v1/mcp-servers/docs-public/audit')) {
        return okJson({ entries: SAMPLE_MCP_AUDIT });
      }
      return okJson({});
    }) as unknown as typeof fetch;

    const client = new ExoRigApiClient({
      baseUrl: 'https://api.example.invalid',
      accessToken: 'tok-w40',
      tenantId: 'tenant-w40',
    });

    const list = await client.listRemoteMcpServers();
    expect(list).toHaveLength(2);
    expect(list[0].name).toBe('docs-public');

    const created = await client.createRemoteMcpServer({
      name: 'docs-public',
      endpoint_url: 'https://mcp.docs.example.com/mcp',
      transport: 'streamable-http',
      auth_scheme: 'none',
    });
    expect(created.name).toBe('docs-public');

    const updated = await client.updateRemoteMcpServer('docs-public', { enabled: false });
    expect(updated.enabled).toBe(false);

    const testRes = await client.testRemoteMcpServer('docs-public');
    expect(testRes.ok).toBe(true);
    expect(testRes.tools_count).toBe(2);
    expect(testRes.tool_names).toEqual(['search_characters', 'get_character']);

    const audit = await client.listRemoteMcpServerAudit('docs-public', 25);
    expect(audit).toHaveLength(1);
    expect(audit[0].worker_id).toBe('wrk-mcp-1');

    const del = await client.deleteRemoteMcpServer('docs-public');
    expect(del).toEqual({ deleted: true, name: 'docs-public' });

    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'GET https://api.example.invalid/api/v1/mcp-servers',
      'POST https://api.example.invalid/api/v1/mcp-servers',
      'PATCH https://api.example.invalid/api/v1/mcp-servers/docs-public',
      'POST https://api.example.invalid/api/v1/mcp-servers/docs-public/test',
      'GET https://api.example.invalid/api/v1/mcp-servers/docs-public/audit?limit=25',
      'DELETE https://api.example.invalid/api/v1/mcp-servers/docs-public',
    ]);
  });
});
