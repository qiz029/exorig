import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { AuthProvider } from '../src/auth/AuthContext';
import { CommandPalette } from '../src/components/CommandPalette';
import { DocsPage } from '../src/components/DocsPage';
import { LandingPage } from '../src/components/LandingPage';
import { LanguageToggle } from '../src/components/LanguageToggle';
import { LoginScreen } from '../src/components/LoginScreen';
import { PublicShowcaseApp } from '../src/components/PublicShowcaseApp';
import { WorkersGridPanel } from '../src/components/WorkersGridPanel';
import {
  I18N_STORAGE_KEY,
  I18nProvider,
  detectInitialLocale,
  normalizeLocale,
} from '../src/i18n/I18nContext';
import type { PublicSiteResponse, WorkerRecord } from '../src/types/exorig';

describe('Wave 38 — Full Website & Console i18n (English + Simplified Chinese)', () => {
  it('normalizes locale strings and detects initial locale from URL query, storage, or navigator', () => {
    expect(normalizeLocale('zh')).toBe('zh');
    expect(normalizeLocale('zh-CN')).toBe('zh');
    expect(normalizeLocale('zh_Hans')).toBe('zh');
    expect(normalizeLocale('en-US')).toBe('en');
    expect(normalizeLocale('fr')).toBeNull();

    // SSR / no window defaults safely to 'en'
    expect(detectInitialLocale()).toBe('en');

    const origWindow = globalThis.window;
    try {
      // Query param ?lang=zh wins over everything
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: {
          location: { search: '?lang=zh' },
          localStorage: { getItem: () => 'en' },
          navigator: { language: 'en-US' },
        },
      });
      expect(detectInitialLocale()).toBe('zh');

      // localStorage wins over navigator.language
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: {
          location: { search: '' },
          localStorage: { getItem: (k: string) => (k === I18N_STORAGE_KEY ? 'zh' : null) },
          navigator: { language: 'en-US' },
        },
      });
      expect(detectInitialLocale()).toBe('zh');

      // navigator.language fallback
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: {
          location: { search: '' },
          localStorage: { getItem: () => null },
          navigator: { language: 'zh-CN' },
        },
      });
      expect(detectInitialLocale()).toBe('zh');
    } finally {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: origWindow,
      });
    }
  });

  it('renders LanguageToggle and LandingPage in Simplified Chinese when locale is zh', () => {
    const toggleHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="zh">
        <LanguageToggle />
      </I18nProvider>,
    );
    expect(toggleHtml).toContain('data-testid="language-toggle"');
    expect(toggleHtml).toContain('data-testid="lang-btn-en"');
    expect(toggleHtml).toContain('data-testid="lang-btn-zh"');
    expect(toggleHtml).toContain('中文');

    const zhLanding = renderToStaticMarkup(
      <I18nProvider initialLocale="zh">
        <LandingPage />
      </I18nProvider>,
    );
    expect(zhLanding).toContain('data-testid="language-toggle"');
    expect(zhLanding).toContain('一个人。');
    expect(zhLanding).toContain('一支 AI 游戏开发军团。');
    expect(zhLanding).toContain('你做导演，AI 工作室替你交付。');
    expect(zhLanding).toContain('全栈工种，一套云端工作室。');
    expect(zhLanding).toContain('按秒计费，每轮硬顶预算。');
    expect(zhLanding).toContain('一个人，做出工作室级游戏。');
    expect(zhLanding).toContain('进入控制台');

    const enLanding = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <LandingPage />
      </I18nProvider>,
    );
    expect(enLanding).toContain('One Founder.');
    expect(enLanding).toContain('An Army of AI Game Devs.');
    expect(enLanding).toContain('Open Console');
  });

  it('renders LoginScreen, PublicShowcaseApp, CommandPalette, DocsPage, and WorkersGridPanel in Chinese under zh locale', () => {
    const zhLogin = renderToStaticMarkup(
      <I18nProvider initialLocale="zh">
        <AuthProvider>
          <LoginScreen />
        </AuthProvider>
      </I18nProvider>,
    );
    expect(zhLogin).toContain('data-testid="language-toggle"');
    expect(zhLogin).not.toContain('Your autonomous engineering fleet, always on.');

    const site: PublicSiteResponse = {
      profile: {
        handle: 'studio',
        display_name: 'Studio One',
        public_url: 'https://studio.exorig.dev',
      },
      projects: [
        {
          slug: 'demo-game',
          title: 'Demo Game',
          tags: ['action'],
          platforms: ['macos'],
          media_count: 2,
          release_count: 1,
        },
      ],
    };
    const zhShowcase = renderToStaticMarkup(
      <I18nProvider initialLocale="zh">
        <PublicShowcaseApp handle="studio" initialSite={site} />
      </I18nProvider>,
    );
    expect(zhShowcase).toContain('data-testid="language-toggle"');
    expect(zhShowcase).toContain('Demo Game');

    const worker: WorkerRecord = {
      worker_id: 'wrk-i18n-1',
      project_id: 'prj-1',
      name: 'claude-gpu',
      tenant_id: 't1',
      agent: 'claude-code',
      state: 'running',
      spec: { os: 'linux', compute: 'gpu-l4', display: 'headless' },
      session_id: 's1',
      load_session_supported: true,
      snapshot_seq: 1,
      uptime_minutes: 5,
      gpu_paused: false,
      desktop_available: false,
      hourly_rate_usd: 0.32,
      region: 'us-east-2',
    };

    const zhCmd = renderToStaticMarkup(
      <I18nProvider initialLocale="zh">
        <CommandPalette
          open={true}
          onOpenChange={vi.fn()}
          onNavigateTab={vi.fn()}
          onOpenDocs={vi.fn()}
          onSpawnMachine={vi.fn()}
          onNewProject={vi.fn()}
          onCopyCliInstall={vi.fn()}
          workers={[worker]}
          onInspectWorker={vi.fn()}
        />
      </I18nProvider>,
    );
    expect(zhCmd).toContain('data-testid="command-item-action-toggle-language"');
    expect(zhCmd).toContain('快捷操作');

    const zhDocs = renderToStaticMarkup(
      <I18nProvider initialLocale="zh">
        <DocsPage onBack={vi.fn()} />
      </I18nProvider>,
    );
    expect(zhDocs).toContain('data-testid="language-toggle"');

    const zhWorkers = renderToStaticMarkup(
      <I18nProvider initialLocale="zh">
        <WorkersGridPanel
          workers={[worker]}
          credentials={[]}
          activeProjectId="prj-1"
          hardStopActive={false}
          onOpenDesktop={vi.fn()}
          onSnapshotAndSwitch={vi.fn()}
          onStopWorker={vi.fn()}
          onResumeWorker={vi.fn()}
          onSpawnWorker={vi.fn()}
        />
      </I18nProvider>,
    );
    expect(zhWorkers).toContain('claude-gpu');
  });
});
