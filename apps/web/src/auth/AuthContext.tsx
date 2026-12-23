import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { AuthSession, OidcConfig } from '../types/exorig';
import {
  beginOidcLogin,
  clearStoredSession,
  completeOidcCallback,
  createDemoSession,
  getOidcConfig,
  isOidcConfigured,
  loadStoredSession,
  saveSession,
} from './oidc';

interface AuthContextValue {
  session: AuthSession | null;
  config: OidcConfig;
  oidcConfigured: boolean;
  loading: boolean;
  authError: string | null;
  loginWithOidc: (returnTo?: string) => Promise<void>;
  enterDemoMode: (tenantId?: string) => void;
  switchDemoTenant: (tenantId: string) => void;
  toggleAuthMode: () => Promise<void>;
  logout: () => void;
  clearError: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const config = useMemo(() => getOidcConfig(), []);
  const oidcConfigured = useMemo(() => isOidcConfigured(config), [config]);
  const [session, setSession] = useState<AuthSession | null>(() => {
    const existing = loadStoredSession();
    if (existing) return existing;
    // Automatically initialize Local Demo Mode when OIDC env vars are not set
    if (!isOidcConfigured(config) && typeof window !== 'undefined' && !window.location.pathname.startsWith('/auth/callback')) {
      const demo = createDemoSession('tenant-alpha');
      saveSession(demo);
      return demo;
    }
    return null;
  });
  const [loading, setLoading] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.location.pathname.startsWith('/auth/callback') : false,
  );
  const [authError, setAuthError] = useState<string | null>(null);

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
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setAuthError(err instanceof Error ? err.message : 'OIDC callback failed');
        window.history.replaceState({}, '', '/');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  const loginWithOidc = useCallback(async (returnTo?: string) => {
    setAuthError(null);
    try {
      await beginOidcLogin(returnTo ?? window.location.pathname + window.location.search);
    } catch (err: unknown) {
      setAuthError(err instanceof Error ? err.message : 'Failed to initiate OIDC login');
    }
  }, []);

  const enterDemoMode = useCallback((tenantId = 'tenant-alpha') => {
    const demo = createDemoSession(tenantId);
    saveSession(demo);
    setSession(demo);
    setAuthError(null);
  }, []);

  const switchDemoTenant = useCallback((tenantId: string) => {
    const demo = createDemoSession(tenantId);
    saveSession(demo);
    setSession(demo);
  }, []);

  const toggleAuthMode = useCallback(async () => {
    if (session?.mode === 'demo') {
      if (!oidcConfigured) {
        setAuthError(
          'Live Cognito OIDC requires VITE_OIDC_AUTHORITY and VITE_OIDC_CLIENT_ID. Running in Local Demo Mode.',
        );
        return;
      }
      await loginWithOidc();
      return;
    }
    enterDemoMode(session?.user.tenant_id ?? 'tenant-alpha');
  }, [enterDemoMode, loginWithOidc, oidcConfigured, session]);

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
      loading,
      authError,
      loginWithOidc,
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
      loading,
      authError,
      loginWithOidc,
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
