import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';

export type Locale = 'en' | 'zh';

export const I18N_STORAGE_KEY = 'exorig_locale';

const SHARED_MESSAGES = {
  en: {
    'common.loading': 'Loading…',
    'common.save': 'Save',
    'common.saving': 'Saving…',
    'common.cancel': 'Cancel',
    'common.close': 'Close',
    'common.delete': 'Delete',
    'common.confirm': 'Confirm',
    'common.create': 'Create',
    'common.edit': 'Edit',
    'common.refresh': 'Refresh',
    'common.copy': 'Copy',
    'common.copied': 'Copied',
    'common.search': 'Search…',
    'common.openConsole': 'Open Console',
    'common.docs': 'Docs',
    'common.github': 'GitHub',
    'common.signIn': 'Sign in',
    'common.signOut': 'Sign out',
    'lang.switch': 'Switch language',
    'lang.english': 'EN',
    'lang.chinese': '中文',
  },
  zh: {
    'common.loading': '加载中…',
    'common.save': '保存',
    'common.saving': '保存中…',
    'common.cancel': '取消',
    'common.close': '关闭',
    'common.delete': '删除',
    'common.confirm': '确认',
    'common.create': '创建',
    'common.edit': '编辑',
    'common.refresh': '刷新',
    'common.copy': '复制',
    'common.copied': '已复制',
    'common.search': '搜索…',
    'common.openConsole': '进入控制台',
    'common.docs': '文档',
    'common.github': 'GitHub',
    'common.signIn': '登录',
    'common.signOut': '退出登录',
    'lang.switch': '切换语言',
    'lang.english': 'EN',
    'lang.chinese': '中文',
  },
} as const;

export type MessageKey = keyof (typeof SHARED_MESSAGES)['en'];

export function normalizeLocale(input: string | null | undefined): Locale | null {
  if (!input) return null;
  const trimmed = input.trim().toLowerCase();
  if (trimmed === 'zh' || trimmed.startsWith('zh-') || trimmed.startsWith('zh_')) {
    return 'zh';
  }
  if (trimmed === 'en' || trimmed.startsWith('en-') || trimmed.startsWith('en_')) {
    return 'en';
  }
  return null;
}

export function detectInitialLocale(): Locale {
  if (typeof window === 'undefined') return 'en';

  try {
    const queryLang = new URLSearchParams(window.location?.search ?? '').get('lang');
    const fromQuery = normalizeLocale(queryLang);
    if (fromQuery) return fromQuery;
  } catch {
    // ignore URL parse errors in constrained test environments
  }

  try {
    const stored = window.localStorage?.getItem(I18N_STORAGE_KEY);
    const fromStorage = normalizeLocale(stored);
    if (fromStorage) return fromStorage;
  } catch {
    // ignore storage access errors
  }

  try {
    const navLang = window.navigator?.language;
    const fromNavigator = normalizeLocale(navLang);
    if (fromNavigator) return fromNavigator;
  } catch {
    // ignore navigator errors
  }

  return 'en';
}

function interpolate(template: string, vars?: Record<string, string | number>): string {
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (_, k: string) =>
    Object.prototype.hasOwnProperty.call(vars, k) ? String(vars[k]) : `{${k}}`,
  );
}

export interface I18nContextValue {
  locale: Locale;
  isZh: boolean;
  setLocale: (next: Locale) => void;
  toggleLocale: () => void;
  t: (key: MessageKey, vars?: Record<string, string | number>) => string;
  tx: (en: string, zh: string) => string;
}

const DEFAULT_I18N: I18nContextValue = {
  locale: 'en',
  isZh: false,
  setLocale: () => {},
  toggleLocale: () => {},
  t: (key, vars) => interpolate(SHARED_MESSAGES.en[key], vars),
  tx: (en) => en,
};

const I18nContext = createContext<I18nContextValue>(DEFAULT_I18N);

export interface I18nProviderProps {
  initialLocale?: Locale;
  children: React.ReactNode;
}

export const I18nProvider: React.FC<I18nProviderProps> = ({ initialLocale, children }) => {
  const [locale, setLocaleState] = useState<Locale>(() => initialLocale ?? detectInitialLocale());

  const setLocale = useCallback((next: Locale) => {
    setLocaleState(next);
    if (typeof window !== 'undefined') {
      try {
        window.localStorage?.setItem(I18N_STORAGE_KEY, next);
      } catch {
        // ignore storage quota / privacy mode errors
      }
    }
  }, []);

  const toggleLocale = useCallback(() => {
    setLocale(locale === 'zh' ? 'en' : 'zh');
  }, [locale, setLocale]);

  useEffect(() => {
    if (typeof document !== 'undefined' && document.documentElement) {
      document.documentElement.lang = locale === 'zh' ? 'zh-CN' : 'en';
    }
  }, [locale]);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    const onStorage = (ev: StorageEvent) => {
      if (ev.key === I18N_STORAGE_KEY) {
        const synced = normalizeLocale(ev.newValue);
        if (synced) setLocaleState(synced);
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const value = useMemo<I18nContextValue>(() => {
    const dict = SHARED_MESSAGES[locale];
    return {
      locale,
      isZh: locale === 'zh',
      setLocale,
      toggleLocale,
      t: (key, vars) => interpolate(dict[key] ?? SHARED_MESSAGES.en[key], vars),
      tx: (en, zh) => (locale === 'zh' ? zh : en),
    };
  }, [locale, setLocale, toggleLocale]);

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
};

export function useI18n(): I18nContextValue {
  try {
    return useContext(I18nContext) ?? DEFAULT_I18N;
  } catch {
    return DEFAULT_I18N;
  }
}
