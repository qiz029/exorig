import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import ts from 'typescript';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AuthContext, type AuthContextValue } from '../src/auth/AuthContext';
import { ConsoleShell } from '../src/App';
import { ErrorBoundary } from '../src/components/ErrorBoundary';
import {
  GitHubCallbackPage,
  resetGitHubCallbackCacheForTests,
} from '../src/components/GitHubCallbackPage';
import {
  completeOidcCallback,
  isSessionExpired,
  loadStoredSession,
  refreshOidcTokens,
  resetOidcCallbackCacheForTests,
  saveSession,
} from '../src/auth/oidc';
import type { AuthSession, OidcConfig } from '../src/types/exorig';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WEB_SRC_DIR = path.resolve(__dirname, '../src');

function createStorageMock(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

function installMinimalBrowserGlobals(pathname = '/', search = '') {
  const listeners = new Map<string, Set<EventListener>>();
  const loc = {
    pathname,
    search,
    origin: 'https://app.exorig.dev',
    hostname: 'app.exorig.dev',
    href: `https://app.exorig.dev${pathname}${search}`,
    assign: vi.fn(),
    reload: vi.fn(),
  };
  const win = {
    location: loc,
    history: {
      pushState: (_s: unknown, _t: string, url: string) => {
        const parsed = new URL(url, loc.origin);
        loc.pathname = parsed.pathname;
        loc.search = parsed.search;
        loc.href = parsed.href;
      },
      replaceState: (_s: unknown, _t: string, url: string) => {
        const parsed = new URL(url, loc.origin);
        loc.pathname = parsed.pathname;
        loc.search = parsed.search;
        loc.href = parsed.href;
      },
    },
    addEventListener: (type: string, fn: EventListener) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: EventListener) => {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent: (ev: Event) => {
      listeners.get(ev.type)?.forEach((fn) => fn(ev));
      return true;
    },
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };

  Object.defineProperty(globalThis, 'window', { value: win, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'localStorage', {
    value: createStorageMock(),
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'sessionStorage', {
    value: createStorageMock(),
    configurable: true,
    writable: true,
  });
  if (typeof globalThis.PopStateEvent === 'undefined') {
    Object.defineProperty(globalThis, 'PopStateEvent', {
      value: class PopStateEvent extends Event {
        constructor(type: string) {
          super(type);
        }
      },
      configurable: true,
      writable: true,
    });
  }
  return win;
}

const DEFAULT_CONFIG: OidcConfig = {
  authProvider: 'workos',
  authority: 'https://example-auth.authkit.app',
  authDomain: '',
  clientId: 'client_test_123',
  redirectUri: 'https://app.exorig.dev/auth/callback',
  scopes: 'openid profile email',
  apiBaseUrl: 'https://api.exorig.dev',
  appBaseUrl: 'https://app.exorig.dev',
};

function makeAuthValue(overrides: Partial<AuthContextValue> = {}): AuthContextValue {
  return {
    session: null,
    config: DEFAULT_CONFIG,
    oidcConfigured: true,
    isLocalHost: false,
    loading: false,
    authError: null,
    loginWithOidc: async () => {},
    loginWithGoogleSso: async () => {},
    refreshMe: async () => null,
    refreshSessionToken: async () => {},
    completeDemoOnboarding: () => {},
    enterDemoMode: () => {},
    switchDemoTenant: () => {},
    toggleAuthMode: async () => {},
    logout: () => {},
    clearError: () => {},
    ...overrides,
  };
}

function makeLiveSession(overrides: Partial<AuthSession> = {}): AuthSession {
  return {
    mode: 'oidc',
    auth_provider: 'workos',
    access_token: 'header.payload.sig',
    expires_at: Date.now() + 3600_000,
    needs_onboarding: false,
    user: {
      sub: 'usr_live_1',
      email: 'dev@example.com',
      name: 'Dev Operator',
      tenant_id: 'tenant-live-1',
      is_admin: true,
      roles: ['admin'],
    },
    ...overrides,
  };
}

describe('Rules of Hooks AST audit across apps/web/src', () => {
  it('calls ZERO React hooks after any early return or inside conditionals/loops', () => {
    const walk = (dir: string): string[] => {
      const out: string[] = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...walk(full));
        else if (full.endsWith('.ts') || full.endsWith('.tsx')) out.push(full);
      }
      return out;
    };

    const isHookCall = (node: ts.Node): node is ts.CallExpression => {
      if (!ts.isCallExpression(node)) return false;
      const expr = node.expression;
      if (ts.isIdentifier(expr)) return /^use[A-Z]/.test(expr.text);
      if (ts.isPropertyAccessExpression(expr)) return /^use[A-Z]/.test(expr.name.text);
      return false;
    };

    const violations: string[] = [];

    for (const file of walk(WEB_SRC_DIR)) {
      const source = fs.readFileSync(file, 'utf8');
      const sf = ts.createSourceFile(
        file,
        source,
        ts.ScriptTarget.Latest,
        true,
        file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
      );

      const checkBlock = (block: ts.Block, fnName: string) => {
        let seenEarlyReturn = false;
        let firstReturnLine = 0;

        for (const stmt of block.statements) {
          const line = sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1;

          const scanHooks = (node: ts.Node, inConditional: boolean) => {
            if (ts.isFunctionLike(node)) return;
            if (isHookCall(node)) {
              const hLine = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
              if (seenEarlyReturn) {
                violations.push(
                  `${path.relative(WEB_SRC_DIR, file)}:${hLine} (${fnName}) calls ${node.expression.getText(sf)} after early return at line ${firstReturnLine}`,
                );
              }
              if (inConditional) {
                violations.push(
                  `${path.relative(WEB_SRC_DIR, file)}:${hLine} (${fnName}) calls ${node.expression.getText(sf)} conditionally`,
                );
              }
            }
            const nextCond =
              inConditional ||
              ts.isIfStatement(node) ||
              ts.isConditionalExpression(node) ||
              ts.isForStatement(node) ||
              ts.isWhileStatement(node) ||
              ts.isForOfStatement(node) ||
              ts.isSwitchStatement(node);
            ts.forEachChild(node, (child) => scanHooks(child, nextCond));
          };

          scanHooks(stmt, false);

          const hasReturn = (node: ts.Node): boolean => {
            if (ts.isFunctionLike(node)) return false;
            if (ts.isReturnStatement(node)) return true;
            let found = false;
            ts.forEachChild(node, (child) => {
              if (hasReturn(child)) found = true;
            });
            return found;
          };

          if (
            !seenEarlyReturn &&
            hasReturn(stmt) &&
            stmt !== block.statements[block.statements.length - 1]
          ) {
            seenEarlyReturn = true;
            firstReturnLine = line;
          }
        }
      };

      const visit = (node: ts.Node) => {
        if (
          (ts.isFunctionDeclaration(node) ||
            ts.isArrowFunction(node) ||
            ts.isFunctionExpression(node)) &&
          node.body &&
          ts.isBlock(node.body)
        ) {
          let name = '(anonymous)';
          if (node.name) name = node.name.text;
          else if (ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)) {
            name = node.parent.name.text;
          }
          checkBlock(node.body, name);
        }
        ts.forEachChild(node, visit);
      };

      visit(sf);
    }

    expect(violations).toEqual([]);
  });
});

describe('ConsoleShell state transitions & ErrorBoundary', () => {
  beforeEach(() => {
    installMinimalBrowserGlobals('/', '');
  });

  it('renders identical hook sequence across loading -> unauthenticated -> onboarding -> authenticated transitions', () => {
    const reactInternals = (
      React as unknown as {
        __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE?: { H: unknown };
      }
    ).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
    expect(reactInternals).toBeDefined();

    const states: Array<{ label: string; value: AuthContextValue; expectedText: string }> = [
      {
        label: 'loading=true',
        value: makeAuthValue({ loading: true, session: null }),
        expectedText: 'Signing you in...',
      },
      {
        label: 'loading=false, session=null (login screen)',
        value: makeAuthValue({ loading: false, session: null }),
        expectedText: 'Continue with Google',
      },
      {
        label: 'session needs_onboarding=true',
        value: makeAuthValue({
          loading: false,
          session: makeLiveSession({ needs_onboarding: true }),
        }),
        expectedText: 'Workspace',
      },
      {
        label: 'session authenticated console',
        value: makeAuthValue({
          loading: false,
          session: makeLiveSession({ needs_onboarding: false }),
        }),
        expectedText: 'ExoRig',
      },
    ];

    // 1. Assert ConsoleShell executes the EXACT SAME hook sequence in every state
    // (the exact invariant React enforces to prevent Error #310).
    const recordedHookSignatures: string[] = [];
    for (const s of states) {
      const hookOrder: string[] = [];
      const prevDispatcher = reactInternals!.H;
      reactInternals!.H = {
        useContext: (ctx: React.Context<unknown>) => {
          hookOrder.push('useContext');
          return ctx === AuthContext ? s.value : null;
        },
        useState: (init: unknown) => {
          hookOrder.push('useState');
          return [typeof init === 'function' ? (init as () => unknown)() : init, () => {}];
        },
        useMemo: (fn: () => unknown) => {
          hookOrder.push('useMemo');
          return fn();
        },
        useCallback: (fn: unknown) => {
          hookOrder.push('useCallback');
          return fn;
        },
        useEffect: () => {
          hookOrder.push('useEffect');
        },
      };
      try {
        ConsoleShell({});
      } finally {
        reactInternals!.H = prevDispatcher;
      }
      recordedHookSignatures.push(hookOrder.join(','));
    }
    expect(new Set(recordedHookSignatures).size).toBe(1);

    // 2. Assert full React tree renders cleanly in every state
    for (const s of states) {
      const html = renderToStaticMarkup(
        <ErrorBoundary>
          <AuthContext.Provider value={s.value}>
            <ConsoleShell />
          </AuthContext.Provider>
        </ErrorBoundary>,
      );
      expect(html, `failed on state: ${s.label}`).toContain(s.expectedText);
    }
  });

  it('ErrorBoundary derives clean recovery state from thrown render errors', () => {
    const derived = ErrorBoundary.getDerivedStateFromError(new Error('Simulated render crash'));
    expect(derived).toEqual({ hasError: true, message: 'Simulated render crash' });
  });
});

describe('Single-use OAuth callback deduplication', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    resetGitHubCallbackCacheForTests();
    resetOidcCallbackCacheForTests();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('GitHubCallbackPage POSTs /api/v1/tenant/github/callback ONLY ONCE even when session re-renders while in-flight', async () => {
    installMinimalBrowserGlobals('/github/callback', '?code=gh_once_123&installation_id=98765&setup_action=install');

    let resolveFetch!: (resp: Response) => void;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    // Simulate React effect lifecycle directly via a lightweight hook runner so we can
    // deterministically execute Render #1 (mount) -> Render #2 (new session object reference
    // from /api/v1/me hydration while request #1 is still in-flight!) -> resolve request #1.
    const reactInternals = (
      React as unknown as {
        __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE?: { H: unknown };
      }
    ).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
    expect(reactInternals).toBeDefined();

    const stateSlots: unknown[] = [];
    const effects: Array<{ fn: () => void | (() => void); deps?: unknown[]; cleanup?: () => void }> = [];
    let currentAuth: AuthContextValue = makeAuthValue({
      loading: false,
      session: makeLiveSession({
        user: {
          sub: 'usr_live_1',
          email: 'dev@example.com',
          name: 'Dev Operator',
          tenant_id: 'tenant-live-1',
          is_admin: true,
          roles: ['admin'],
        },
      }),
    });

    let lastRenderedElement: React.ReactElement | null = null;
    const renderCycle = () => {
      let stateIdx = 0;
      let effectIdx = 0;
      const pendingEffects: number[] = [];

      const prevDispatcher = reactInternals!.H;
      reactInternals!.H = {
        useContext: (ctx: React.Context<unknown>) => (ctx === AuthContext ? currentAuth : null),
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
          const prev = effects[idx];
          const changed =
            !prev ||
            !deps ||
            !prev.deps ||
            deps.length !== prev.deps.length ||
            deps.some((d, i) => !Object.is(d, prev.deps![i]));
          if (changed) {
            effects[idx] = { fn, deps, cleanup: prev?.cleanup };
            pendingEffects.push(idx);
          }
        },
      };

      try {
        lastRenderedElement = GitHubCallbackPage({ onReturnToConsole: () => {} }) as React.ReactElement;
      } finally {
        reactInternals!.H = prevDispatcher;
      }

      for (const idx of pendingEffects) {
        effects[idx].cleanup?.();
        const cleanup = effects[idx].fn();
        effects[idx].cleanup = typeof cleanup === 'function' ? cleanup : undefined;
      }
    };

    // Mount #1: fires POST /api/v1/tenant/github/callback
    renderCycle();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Simulate /api/v1/me hydration returning a BRAND-NEW session object reference (~80ms later)
    // AND simulate React StrictMode cleanup + re-run of the effect!
    currentAuth = makeAuthValue({
      loading: false,
      session: makeLiveSession({
        user: {
          sub: 'usr_live_1',
          email: 'dev@example.com',
          name: 'Dev Operator (Hydrated)',
          tenant_id: 'tenant-live-1',
          is_admin: true,
          roles: ['admin'],
        },
      }),
    });
    renderCycle();
    // Explicitly simulate StrictMode unmount cleanup + remount with the same code
    effects[0].cleanup?.();
    const remountCleanup = effects[0].fn();
    effects[0].cleanup = typeof remountCleanup === 'function' ? remountCleanup : undefined;

    // MUST STILL BE EXACTLY 1 POST REQUEST!
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Resolve the single in-flight request
    resolveFetch(
      new Response(
        JSON.stringify({
          installation: {
            installation_id: 98765,
            tenant_id: 'tenant-live-1',
            account_login: 'acme-labs',
            account_type: 'Organization',
            repository_selection: 'selected',
            installed_at: '2026-12-23T21:00:00Z',
            updated_at: '2026-12-23T21:00:00Z',
          },
          repos: [{ id: 1, full_name: 'acme-labs/core', name: 'core', owner: 'acme-labs', private: true, default_branch: 'main', clone_url: 'https://github.com/acme-labs/core.git', html_url: 'https://github.com/acme-labs/core' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    // Flush async microtasks & macrotask queue
    await new Promise((resolve) => setTimeout(resolve, 10));

    // Re-render to observe final state
    renderCycle();
    expect(stateSlots[0]).toBe('success');
    const finalHtml = renderToStaticMarkup(lastRenderedElement!);
    expect(finalHtml).toContain('Connected @acme-labs');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('completeOidcCallback deduplicates concurrent WorkOS PKCE code exchanges under StrictMode', async () => {
    vi.stubEnv('VITE_AUTH_PROVIDER', 'workos');
    vi.stubEnv('VITE_OIDC_AUTHORITY', 'https://example-auth.authkit.app');
    vi.stubEnv('VITE_OIDC_CLIENT_ID', 'client_test_123');
    installMinimalBrowserGlobals('/auth/callback', '?code=workos_code_once&state=pkce_st_1');
    sessionStorage.setItem(
      'exorig.oidc.pkce.v1',
      JSON.stringify({
        state: 'pkce_st_1',
        nonce: 'n1',
        codeVerifier: 'ver_123',
        redirectUri: 'https://app.exorig.dev/auth/callback',
        returnTo: '/github/callback?code=gh1&installation_id=1',
        createdAt: Date.now(),
      }),
    );

    const jwtPayload = btoa(JSON.stringify({ sub: 'usr_w1', email: 'u@example.com', exp: Math.floor(Date.now() / 1000) + 3600 }));
    const fakeJwt = `eyJhbGciOiJSUzI1NiJ9.${jwtPayload}.sig`;

    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          access_token: fakeJwt,
          user: { id: 'usr_w1', email: 'u@example.com' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    // Two concurrent invocations with the exact same single-use code (React StrictMode double-effect)
    const [res1, res2] = await Promise.all([
      completeOidcCallback('?code=workos_code_once&state=pkce_st_1'),
      completeOidcCallback('?code=workos_code_once&state=pkce_st_1'),
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(res1.session.user.sub).toBe('usr_w1');
    expect(res2.session.user.sub).toBe('usr_w1');
    expect(res1.returnTo).toBe('/github/callback?code=gh1&installation_id=1');
  });

  it('loadStoredSession preserves expired access_token when refresh_token exists and refreshOidcTokens recovers cleanly on reload', async () => {
    vi.stubEnv('VITE_AUTH_PROVIDER', 'workos');
    vi.stubEnv('VITE_OIDC_AUTHORITY', 'https://example-auth.authkit.app');
    vi.stubEnv('VITE_OIDC_CLIENT_ID', 'client_test_123');
    installMinimalBrowserGlobals('/', '');

    // 1. Expired session WITHOUT refresh_token -> cleared immediately
    saveSession(
      makeLiveSession({
        expires_at: Date.now() - 60_000,
        refresh_token: undefined,
      }),
    );
    expect(loadStoredSession()).toBeNull();

    // 2. Expired session WITH refresh_token -> preserved for silent reload recovery!
    const expiredRecoverable = makeLiveSession({
      access_token: 'expired.jwt.sig',
      refresh_token: 'rt_reload_1',
      expires_at: Date.now() - 60_000,
    });
    saveSession(expiredRecoverable);
    const loaded = loadStoredSession();
    expect(loaded).not.toBeNull();
    expect(loaded?.refresh_token).toBe('rt_reload_1');
    expect(isSessionExpired(loaded!)).toBe(true);

    // 3. Silent refresh rotates access_token + refresh_token and restores non-expired session
    const futureExp = Math.floor(Date.now() / 1000) + 600;
    const freshJwt = `eyJhbGciOiJSUzI1NiJ9.${btoa(JSON.stringify({ sub: 'usr_live_1', email: 'dev@example.com', exp: futureExp }))}.sig`;
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          access_token: freshJwt,
          refresh_token: 'rt_reload_2',
          user: { id: 'usr_live_1', email: 'dev@example.com' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const recovered = await refreshOidcTokens(loaded!.refresh_token!);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(recovered.access_token).toBe(freshJwt);
    expect(recovered.refresh_token).toBe('rt_reload_2');
    expect(isSessionExpired(recovered)).toBe(false);
    expect(loadStoredSession()?.refresh_token).toBe('rt_reload_2');
  });
});
