import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { AuthSession, OidcConfig } from '../types/exorig';
import {
  beginOidcLogin,
  type BeginOidcLoginOptions,
  clearStoredSession,
  completeOidcCallback,
  createDemoSession,
  getApiBearerToken,
  getOidcConfig,
  isLocalDevHost,
  isOidcConfigured,
  isSessionExpired,
  loadStoredSession,
  refreshOidcTokens,
  saveSession,
} from './oidc';

export interface AuthContextValue {
  session: AuthSession | null;
  config: OidcConfig;
  oidcConfigured: boolean;
  isLocalHost: boolean;
  loading: boolean;
  authError: string | null;
  loginWithOidc: (returnTo?: string, options?: BeginOidcLoginOptions) => Promise<void>;
  loginWithGoogleSso: (returnTo?: string) => Promise<void>;
  refreshMe: () => Promise<AuthSession | null>;
  refreshSessionToken: () => Promise<void>;
  completeDemoOnboarding: (tenantId: string, role?: string) => void;
  enterDemoMode: (tenantId?: string, needsOnboarding?: boolean) => void;
  switchDemoTenant: (tenantId: string) => void;
  toggleAuthMode: () => Promise<void>;
  logout: () => void;
  clearError: () => void;
}

export const AuthContext = createContext<AuthContextValue | null>(null);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const config = useMemo(() => getOidcConfig(), []);
  const oidcConfigured = useMemo(() => isOidcConfigured(config), [config]);
  const isLocalHost = useMemo(() => isLocalDevHost(), []);
  const [session, setSession] = useState<AuthSession | null>(() => {
    const stored = loadStoredSession();
    // Never restore a local demo session on production hostnames
    if (stored && stored.mode === 'demo' && !isLocalDevHost()) {
      clearStoredSession();
      return null;
    }
    return stored;
  });
  const [loading, setLoading] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    if (window.location.pathname.startsWith('/auth/callback')) return true;
    const stored = loadStoredSession();
    return Boolean(stored && stored.mode === 'oidc' && stored.refresh_token && isSessionExpired(stored));
  });
  const [authError, setAuthError] = useState<string | null>(null);

  // Silent reload recovery + proactive background refresh for short-lived OIDC/WorkOS tokens
  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (window.location.pathname.startsWith('/auth/callback')) return;
    if (!session || session.mode !== 'oidc' || !session.refresh_token) return;

    let cancelled = false;
    const refreshToken = session.refresh_token;

    const doRefresh = () => {
      refreshOidcTokens(refreshToken)
        .then((refreshed) => {
          if (cancelled) return;
          setSession((prev) => {
            const merged: AuthSession = {
              ...refreshed,
              needs_onboarding: prev ? prev.needs_onboarding && refreshed.needs_onboarding : refreshed.needs_onboarding,
              user: {
                ...refreshed.user,
                tenant_id: refreshed.user.tenant_id || prev?.user.tenant_id || '',
                is_admin: Boolean(refreshed.user.is_admin || prev?.user.is_admin),
                roles: refreshed.user.roles.length > 0 ? refreshed.user.roles : (prev?.user.roles ?? ['operator']),
              },
            };
            saveSession(merged);
            return merged;
          });
          setAuthError(null);
        })
        .catch(() => {
          if (cancelled) return;
          clearStoredSession();
          setSession(null);
          setAuthError('Session expired. Please sign in again.');
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    };

    if (isSessionExpired(session)) {
      setLoading(true);
      doRefresh();
      return () => {
        cancelled = true;
      };
    }

    const delayMs = Math.max(5_000, session.expires_at - Date.now() - 60_000);
    const timer = window.setTimeout(doRefresh, delayMs);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [session?.access_token, session?.expires_at, session?.mode, session?.refresh_token]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (!window.location.pathname.startsWith('/auth/callback')) return;

    let cancelled = false;
    setLoading(true);
    completeOidcCallback(window.location.search)
      .then(({ session: newSession, returnTo }) => {
        if (cancelled) return;
        setSession(newSession);
        setAuthError(null);
        window.history.replaceState({}, '', returnTo || '/');
        window.dispatchEvent(new PopStateEvent('popstate'));
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setAuthError(err instanceof Error ? err.message : 'Sign-in callback failed');
        window.history.replaceState({}, '', '/');
        window.dispatchEvent(new PopStateEvent('popstate'));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  const refreshMe = useCallback(async (): Promise<AuthSession | null> => {
    if (!session) return null;
    if (session.mode !== 'oidc' || !config.apiBaseUrl) {
      return session;
    }
    const token = getApiBearerToken(session);
    const resp = await fetch(`${config.apiBaseUrl.replace(/\/+$/, '')}/api/v1/me`, {
      headers: {
        Authorization: `Bearer ${token}`,
        ...(session.user.tenant_id ? { 'X-Tenant-Id': session.user.tenant_id } : {}),
      },
    });
    if (!resp.ok) {
      return session;
    }
    const me = (await resp.json()) as {
      tenant_id?: string | null;
      role?: string;
      is_admin?: boolean;
      needs_onboarding?: boolean;
      email?: string;
      name?: string;
    };
    const nextTenant = me.tenant_id ?? session.user.tenant_id ?? '';
    const nextNeeds = typeof me.needs_onboarding === 'boolean' ? me.needs_onboarding : !nextTenant;
    const nextRoles = [...session.user.roles];
    if (me.role && !nextRoles.includes(me.role)) nextRoles.unshift(me.role);
    if (me.is_admin && !nextRoles.includes('admin')) nextRoles.unshift('admin');
    const updated: AuthSession = {
      ...session,
      needs_onboarding: nextNeeds,
      user: {
        ...session.user,
        email: me.email ?? session.user.email,
        name: me.name ?? session.user.name,
        tenant_id: nextTenant,
        is_admin: Boolean(me.is_admin || nextRoles.includes('admin') || nextRoles.includes('tenant-admin')),
        roles: nextRoles,
      },
    };
    saveSession(updated);
    setSession(updated);
    return updated;
  }, [config.apiBaseUrl, session]);

  // Hydrate /api/v1/me when authenticated in live mode so needs_onboarding, tenant_id, and is_admin stay authoritative
  useEffect(() => {
    if (!session || session.mode !== 'oidc' || !config.apiBaseUrl || isSessionExpired(session)) return;
    let cancelled = false;
    const token = getApiBearerToken(session);
    fetch(`${config.apiBaseUrl.replace(/\/+$/, '')}/api/v1/me`, {
      headers: {
        Authorization: `Bearer ${token}`,
        ...(session.user.tenant_id ? { 'X-Tenant-Id': session.user.tenant_id } : {}),
      },
    })
      .then(async (resp) => {
        if (!resp.ok || cancelled) return;
        const me = (await resp.json()) as {
          tenant_id?: string | null;
          role?: string;
          is_admin?: boolean;
          needs_onboarding?: boolean;
          email?: string;
          name?: string;
        };
        if (cancelled) return;
        setSession((prev) => {
          if (!prev) return prev;
          const nextTenant = me.tenant_id ?? prev.user.tenant_id;
          const nextNeeds = typeof me.needs_onboarding === 'boolean' ? me.needs_onboarding : !nextTenant;
          const nextRoles = [...prev.user.roles];
          if (me.role && !nextRoles.includes(me.role)) nextRoles.unshift(me.role);
          if (me.is_admin && !nextRoles.includes('admin')) nextRoles.unshift('admin');
          const updated: AuthSession = {
            ...prev,
            needs_onboarding: nextNeeds,
            user: {
              ...prev.user,
              email: me.email ?? prev.user.email,
              name: me.name ?? prev.user.name,
              tenant_id: nextTenant,
              is_admin: Boolean(me.is_admin || nextRoles.includes('admin') || nextRoles.includes('tenant-admin')),
              roles: nextRoles,
            },
          };
          saveSession(updated);
          return updated;
        });
      })
      .catch(() => {
        // Non-fatal if /api/v1/me is temporarily unreachable
      });

    return () => {
      cancelled = true;
    };
  }, [config.apiBaseUrl, session?.access_token, session?.id_token, session?.mode]);

  const loginWithOidc = useCallback(async (returnTo?: string, options?: BeginOidcLoginOptions) => {
    setAuthError(null);
    try {
      await beginOidcLogin(returnTo ?? window.location.pathname + window.location.search, options);
    } catch (err: unknown) {
      setAuthError(err instanceof Error ? err.message : 'Failed to initiate sign-in');
    }
  }, []);

  const loginWithGoogleSso = useCallback(
    async (returnTo?: string) => {
      await loginWithOidc(returnTo, { providerHint: 'GoogleOAuth' });
    },
    [loginWithOidc],
  );

  const refreshSessionToken = useCallback(async () => {
    setAuthError(null);
    if (!session) return;
    if (session.mode === 'demo') {
      const updated = createDemoSession(session.user.tenant_id || 'tenant-alpha', false);
      saveSession(updated);
      setSession(updated);
      return;
    }
    // First try re-fetching /api/v1/me (sufficient for invite mode without requiring re-login)
    const refreshedMe = await refreshMe();
    if (refreshedMe && !refreshedMe.needs_onboarding) {
      return;
    }
    if (session.refresh_token) {
      try {
        const refreshed = await refreshOidcTokens(session.refresh_token);
        setSession(refreshed);
        return;
      } catch {
        // Fall through to fresh sign-in
      }
    }
    await beginOidcLogin('/');
  }, [refreshMe, session]);

  const completeDemoOnboarding = useCallback((tenantId: string, role = 'admin') => {
    const updated = createDemoSession(tenantId, false);
    if (!updated.user.roles.includes(role)) {
      updated.user.roles = [role, ...updated.user.roles];
    }
    updated.user.is_admin = role === 'admin' || updated.user.roles.includes('admin');
    saveSession(updated);
    setSession(updated);
    setAuthError(null);
  }, []);

  const enterDemoMode = useCallback((tenantId = 'tenant-alpha', needsOnboarding = false) => {
    if (!isLocalHost) return;
    const demo = createDemoSession(tenantId, needsOnboarding);
    saveSession(demo);
    setSession(demo);
    setAuthError(null);
  }, [isLocalHost]);

  const switchDemoTenant = useCallback((tenantId: string) => {
    if (!isLocalHost) return;
    const demo = createDemoSession(tenantId, false);
    saveSession(demo);
    setSession(demo);
  }, [isLocalHost]);

  const toggleAuthMode = useCallback(async () => {
    if (!isLocalHost) return;
    if (session?.mode === 'demo') {
      if (!oidcConfigured) {
        setAuthError('Live SSO requires VITE_OIDC_AUTHORITY and VITE_OIDC_CLIENT_ID.');
        return;
      }
      await loginWithOidc();
      return;
    }
    enterDemoMode(session?.user.tenant_id || 'tenant-alpha', false);
  }, [enterDemoMode, isLocalHost, loginWithOidc, oidcConfigured, session]);

  const logout = useCallback(() => {
    clearStoredSession();
    setSession(null);
    setAuthError(null);
  }, []);

  const clearError = useCallback(() => setAuthError(null), []);

  const value = useMemo<AuthContextValue>(
    () => ({
      session,
      config,
      oidcConfigured,
      isLocalHost,
      loading,
      authError,
      loginWithOidc,
      loginWithGoogleSso,
      refreshMe,
      refreshSessionToken,
      completeDemoOnboarding,
      enterDemoMode,
      switchDemoTenant,
      toggleAuthMode,
      logout,
      clearError,
    }),
    [
      session,
      config,
      oidcConfigured,
      isLocalHost,
      loading,
      authError,
      loginWithOidc,
      loginWithGoogleSso,
      refreshMe,
      refreshSessionToken,
      completeDemoOnboarding,
      enterDemoMode,
      switchDemoTenant,
      toggleAuthMode,
      logout,
      clearError,
    ],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
};

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used inside AuthProvider');
  }
  return ctx;
}
