import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AuthContext, type AuthContextValue } from '../src/auth/AuthContext';
import { ConsoleShell } from '../src/App';
import { InviteRedeemView } from '../src/components/InviteRedeemView';
import { LoginScreen } from '../src/components/LoginScreen';
import { TenantSettingsPanel } from '../src/components/TenantSettingsPanel';
import type { AuthSession, GitHubConnectionStatus, OidcConfig, TenantProfile } from '../src/types/exorig';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const LLMS_TXT_PATH = path.resolve(__dirname, '../public/llms.txt');

const TEST_CONFIG: OidcConfig = {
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
    config: TEST_CONFIG,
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

function setMockPathname(pathname: string) {
  Object.defineProperty(globalThis, 'window', {
    value: {
      location: {
        pathname,
        search: '',
        origin: 'https://app.exorig.dev',
        hostname: 'app.exorig.dev',
        href: `https://app.exorig.dev${pathname}`,
      },
      history: { pushState: () => {}, replaceState: () => {} },
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    },
    configurable: true,
    writable: true,
  });
}

describe('Public /docs route & agent-native install entry points', () => {
  it('renders /docs publicly while unauthenticated with install one-liner, MCP JSON, /llms.txt, /skill.md, and Copy Full Docs for Agent', () => {
    setMockPathname('/docs');
    const html = renderToStaticMarkup(
      <AuthContext.Provider value={makeAuthValue({ session: null, loading: false })}>
        <ConsoleShell />
      </AuthContext.Provider>,
    );

    expect(html).toContain('ExoRig Docs &amp; CLI');
    expect(html).toContain('Sign In');
    expect(html).toContain('curl -fsSL https://app.exorig.dev/install.sh | sh');
    expect(html).toContain('Copy Full Docs for Agent (Markdown)');
    expect(html).toContain('Copy Agent Setup Prompt');
    expect(html).toContain('href="/llms.txt"');
    expect(html).toContain('href="/skill.md"');
    expect(html).toContain('href="https://github.com/qiz029/exorig"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('&quot;mcpServers&quot;');
    expect(html).toContain('exorig_sync_credential');
    expect(html).toContain('exorig_push_worker');
    expect(html).toContain('exorig worker push');
    expect(html).toContain('--vcpu 8');
    expect(html).toContain('exorig upgrade');
  });

  it('exposes Install CLI & Docs on LoginScreen and InviteRedeemView, and Docs & CLI + install one-liner in Settings and Header', () => {
    setMockPathname('/');

    const loginHtml = renderToStaticMarkup(
      <AuthContext.Provider value={makeAuthValue({ session: null })}>
        <LoginScreen />
      </AuthContext.Provider>,
    );
    expect(loginHtml).toContain('Install CLI &amp; Docs');
    expect(loginHtml).toContain('href="https://github.com/qiz029/exorig"');
    expect(loginHtml).toContain('GitHub');

    const onboardingSession: AuthSession = {
      mode: 'oidc',
      auth_provider: 'workos',
      access_token: 'tok',
      expires_at: Date.now() + 3600_000,
      needs_onboarding: true,
      user: {
        sub: 'usr_1',
        email: 'dev@example.com',
        name: 'Dev',
        tenant_id: '',
        is_admin: false,
        roles: ['operator'],
      },
    };
    const onboardingHtml = renderToStaticMarkup(
      <AuthContext.Provider value={makeAuthValue({ session: onboardingSession })}>
        <InviteRedeemView />
      </AuthContext.Provider>,
    );
    expect(onboardingHtml).toContain('Install CLI &amp; Docs');

    const tenant: TenantProfile = {
      tenant_id: 'tenant-1',
      name: 'Core Alpha',
      role: 'admin',
      budget_usd_monthly: 150,
      spent_usd: 10,
      running_machines: 0,
      max_concurrent_machines: 4,
      hard_stop_triggered: false,
      created_at: '2026-12-23T00:00:00Z',
    };
    const ghStatus: GitHubConnectionStatus = {
      app_configured: true,
      installations: [],
      pat_configured: false,
    };
    const settingsHtml = renderToStaticMarkup(
      <TenantSettingsPanel
        tenant={tenant}
        isAdmin={true}
        invites={[]}
        credentials={[]}
        githubStatus={ghStatus}
        cliLoginSnippet="exorig login --device"
        onUpdateTenant={async () => {}}
        onCreateInvite={async () => ({
          code: 'EXOR-1',
          budget_usd_monthly: 150,
          max_concurrent_machines: 4,
          expires_at: '2026-12-30T00:00:00Z',
          created_by: 'admin@example.com',
        })}
        onCreateCredential={async () => {}}
        onSetDefaultCredential={async () => {}}
        onDeleteCredential={async () => {}}
        onDisconnectGitHub={async () => {}}
        onSaveGitHubPat={async () => {}}
        onDeleteGitHubPat={async () => {}}
      />,
    );
    expect(settingsHtml).toContain('curl -fsSL https://app.exorig.dev/install.sh | sh');
    expect(settingsHtml).toContain('View Full Docs &amp; CLI');

    // Signed-in top header exposes compact Docs & CLI button (and still keeps 4 main tabs)
    const liveSession: AuthSession = { ...onboardingSession, needs_onboarding: false, user: { ...onboardingSession.user, tenant_id: 'tenant-1' } };
    const signedInHtml = renderToStaticMarkup(
      <AuthContext.Provider value={makeAuthValue({ session: liveSession })}>
        <ConsoleShell />
      </AuthContext.Provider>,
    );
    expect(signedInHtml).toContain('Docs &amp; CLI');
  });

  it('ships machine-readable apps/web/public/llms.txt with canonical URLs and zero jargon/domain leaks', () => {
    const content = fs.readFileSync(LLMS_TXT_PATH, 'utf8');
    expect(content).toContain('https://app.exorig.dev/install.sh');
    expect(content).toContain('https://app.exorig.dev/install.ps1');
    expect(content).toContain('https://app.exorig.dev/skill.md');
    expect(content).toContain('https://app.exorig.dev/releases/latest.json');
    expect(content).toContain('https://app.exorig.dev/docs');
    expect(content).toContain('"mcpServers"');
    expect(content).toContain('exorig_push_worker');
    expect(content).toContain('exorig worker push');
    expect(content).toContain('--vcpu 8');
    expect(content).not.toMatch(/\bL[0-3]\b|JSON-RPC|NICE DCV|\bACP\b/);
  });
});
