import React, { useState } from 'react';
import './login.css';
import {
  ArrowUpRight,
  BookOpen,
  Cpu,
  Globe,
  KeyRound,
  PlayCircle,
  ShieldCheck,
  Ticket,
} from 'lucide-react';
import { useAuth } from '../auth/AuthContext';
import { useI18n } from '../i18n/I18nContext';
import { ExoRigMark, ExoRigWordmark } from './ExoRigLogo';
import { GitHubRepoLink } from './GitHubRepoLink';
import { LanguageToggle } from './LanguageToggle';

interface LoginScreenProps {
  onOpenDocs?: () => void;
}

function buildBrandHighlights(tx: (en: string, zh: string) => string) {
  return [
    {
      id: 'spot-l4',
      icon: Cpu,
      label: tx('GPU workstations', '云端算力'),
      art: 'hero-studio-world',
      title: tx('Self-healing Spot & NVIDIA L4', '自愈式 Spot 与 NVIDIA L4'),
      detail: tx(
        'Build, render and test your game with Claude, Codex and Antigravity on NVIDIA L4 workstations.',
        '在 NVIDIA L4 云端工作站上，与 Claude、Codex 和 Antigravity 一起构建、渲染和测试游戏。',
      ),
    },
    {
      id: 'zero-leak',
      icon: ShieldCheck,
      label: tx('Git & tools', '代码与工具'),
      art: 'asset-turntable',
      title: tx('Zero-leak Git & Tool Proxy', '零泄露 Git 与工具代理'),
      detail: tx(
        'Connect repositories and tools to your agents. Manage their access and review what they build in one place.',
        '接入 Git 仓库和开发工具，按项目管理智能体的权限，随时查看它们的工作成果。',
      ),
    },
    {
      id: 'cms',
      icon: Globe,
      label: tx('Showcase', '作品展台'),
      art: 'showcase-storefront',
      title: tx('Built-in <handle>.exorig.dev CMS', '内置 <handle>.exorig.dev 作品展台'),
      detail: tx(
        'Design a studio homepage on your own ExoRig subdomain. Share artwork, publish builds and keep a devlog.',
        '在专属的 ExoRig 子域名上设计主页，布置画廊、发布游戏版本，和玩家分享开发日志。',
      ),
    },
  ];
}

export const LoginScreen: React.FC<LoginScreenProps> = ({ onOpenDocs }) => {
  const { tx, isZh } = useI18n();
  const {
    loginWithOidc,
    loginWithGoogleSso,
    enterDemoMode,
    oidcConfigured,
    isLocalHost,
    config,
    authError,
    clearError,
  } = useAuth();

  const isWorkOS = config.authProvider === 'workos';
  const brandHighlights = buildBrandHighlights(tx);
  const [feature, setFeature] = useState(0);
  const highlight = brandHighlights[feature];

  return (
    <main data-testid="login-screen" className="login-page min-h-dvh bg-[#07090D] text-slate-100">
      <section data-testid="login-brand-panel" className="login-brand">
        <div className="login-scene" aria-hidden="true">
          <img
            key={highlight.id}
            src={'/landing/' + highlight.art + '.webp'}
            alt=""
            fetchPriority="high"
          />
          <div className="login-dust" />
        </div>
        <a
          className="login-wordmark"
          href="https://exorig.dev"
          aria-label={tx('ExoRig homepage', 'ExoRig 官网')}
        >
          <ExoRigWordmark size="lg" />
        </a>
        <div className="login-story">
          <div className="login-stamp">
            <span />
            {tx('ExoRig Control Console', 'ExoRig 控制中心')}
          </div>
          <h1 className="font-display">
            {isZh ? (
              <>
                你的云端游戏工作室，
                <br />
                全天在线。
              </>
            ) : (
              'Your autonomous engineering fleet, always on.'
            )}
          </h1>
          <p key={highlight.id} aria-live="polite">
            {highlight.detail}
          </p>
          <div
            className="login-features"
            role="group"
            aria-label={tx('Explore ExoRig', '了解 ExoRig')}
          >
            {brandHighlights.map((item, i) => {
              const Icon = item.icon;
              return (
                <button
                  type="button"
                  key={item.id}
                  aria-pressed={i === feature}
                  title={item.title}
                  onClick={() => setFeature(i)}
                  data-feature={item.id}
                >
                  <Icon size={16} />
                  {item.label}
                </button>
              );
            })}
          </div>
        </div>
      </section>
      <section className="login-access">
        <div className="login-bar">
          <a href="https://exorig.dev" className="login-home">
            exorig.dev
            <ArrowUpRight size={14} />
          </a>
          <LanguageToggle />
        </div>
        <div className="login-box">
          <div className="login-welcome">
            <div className="login-mark">
              <ExoRigMark size={51} />
            </div>
            <h2>{tx('Sign in to ExoRig', '登录 ExoRig')}</h2>
            <p>
              {tx(
                'Manage your projects, agents and public showcase.',
                '管理你的项目、智能体和公开主页。',
              )}
            </p>
          </div>
          <div className="login-controls space-y-5">
            {authError && (
              <div className="rounded-md border border-rose-500/30 bg-rose-500/[0.08] p-3 text-xs text-rose-200 flex items-start justify-between gap-2">
                <span>{authError}</span>
                <button
                  type="button"
                  onClick={clearError}
                  className="text-rose-300 hover:text-white cursor-pointer"
                >
                  ✕
                </button>
              </div>
            )}

            <div className="login-methods space-y-2.5">
              {isWorkOS ? (
                <>
                  <button
                    type="button"
                    onClick={() => void loginWithGoogleSso('/')}
                    disabled={!oidcConfigured}
                    className="w-full inline-flex items-center justify-center gap-2.5 px-4 py-2.5 rounded-md bg-white hover:bg-slate-100 disabled:opacity-40 text-slate-950 font-medium text-sm transition cursor-pointer"
                  >
                    <svg className="w-4 h-4 shrink-0" viewBox="0 0 24 24" aria-hidden="true">
                      <path
                        fill="#4285F4"
                        d="M23.49 12.27c0-.79-.07-1.54-.2-2.27H12v4.3h6.45a5.52 5.52 0 0 1-2.39 3.62v3h3.87c2.26-2.08 3.56-5.15 3.56-8.65z"
                      />
                      <path
                        fill="#34A853"
                        d="M12 24c3.24 0 5.95-1.07 7.93-2.91l-3.87-3c-1.07.72-2.44 1.15-4.06 1.15-3.12 0-5.77-2.11-6.72-4.95H1.28v3.1A12 12 0 0 0 12 24z"
                      />
                      <path
                        fill="#FBBC05"
                        d="M5.28 14.29A7.2 7.2 0 0 1 4.9 12c0-.79.14-1.56.38-2.29v-3.1H1.28A12 12 0 0 0 0 12c0 1.94.46 3.77 1.28 5.39l4-3.1z"
                      />
                      <path
                        fill="#EA4335"
                        d="M12 4.76c1.76 0 3.34.61 4.58 1.8l3.44-3.44C17.95 1.19 15.24 0 12 0A12 12 0 0 0 1.28 6.61l4 3.1c.95-2.84 3.6-4.95 6.72-4.95z"
                      />
                    </svg>
                    {tx('Continue with Google', '使用 Google 登录')}
                  </button>

                  <button
                    type="button"
                    onClick={() => void loginWithOidc('/')}
                    disabled={!oidcConfigured}
                    className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-md bg-white/[0.03] hover:bg-white/[0.06] border border-white/[0.09] hover:border-white/[0.15] disabled:opacity-40 text-slate-200 font-medium text-xs transition cursor-pointer"
                  >
                    <KeyRound className="w-3.5 h-3.5 text-cyan-400" />
                    {tx('Sign in with WorkOS AuthKit', '使用 WorkOS AuthKit 登录')}
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={() => void loginWithOidc('/')}
                  disabled={!oidcConfigured}
                  className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-md bg-cyan-400 hover:bg-cyan-300 disabled:opacity-40 text-slate-950 font-medium text-sm transition cursor-pointer"
                >
                  <KeyRound className="w-4 h-4" />
                  {tx('Sign in with SSO', '使用 SSO 单点登录')}
                </button>
              )}

              {/* Dev sandbox controls are strictly restricted to localhost / 127.0.0.1 */}
              {isLocalHost && (
                <>
                  <div className="relative py-1.5 flex items-center">
                    <div className="flex-grow border-t border-white/[0.07]" />
                    <span className="shrink mx-3 text-[10px] font-mono uppercase tracking-[0.12em] text-slate-500">
                      {tx('Localhost Preview', '本地预览模式')}
                    </span>
                    <div className="flex-grow border-t border-white/[0.07]" />
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => enterDemoMode('tenant-alpha', false)}
                      className="inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-md border border-white/[0.09] bg-white/[0.04] hover:bg-white/[0.07] text-slate-100 font-medium text-xs transition cursor-pointer"
                    >
                      <PlayCircle className="w-3.5 h-3.5 text-emerald-400" />
                      {tx('Local Demo Mode', '本地演示模式')}
                    </button>

                    <button
                      type="button"
                      onClick={() => enterDemoMode('', true)}
                      className="inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-md border border-white/[0.08] bg-[#080A0F] hover:bg-white/[0.05] text-slate-300 font-medium text-xs transition cursor-pointer"
                    >
                      <Ticket className="w-3.5 h-3.5 text-cyan-400" />
                      {tx('Preview Onboarding', '预览引导流程')}
                    </button>
                  </div>
                </>
              )}
            </div>

            <div className="login-docs flex flex-col items-center gap-3.5">
              <div className="flex flex-wrap items-center justify-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    if (onOpenDocs) {
                      onOpenDocs();
                    } else {
                      window.history.pushState({}, '', '/docs');
                      window.dispatchEvent(new PopStateEvent('popstate'));
                    }
                  }}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-white/[0.08] bg-white/[0.03] hover:bg-white/[0.06] hover:border-white/[0.14] text-xs font-medium text-cyan-400 hover:text-cyan-300 transition cursor-pointer"
                >
                  <BookOpen className="w-3.5 h-3.5" />
                  {tx('Install CLI & Docs', '安装 CLI 与文档')}
                </button>
                <GitHubRepoLink />
              </div>
              <p className="text-center text-[11px] text-slate-400 leading-relaxed">
                {tx(
                  'Invite-only workspaces · Isolated cloud compute · Encrypted BYOK credentials',
                  '邀请制工作空间 · 隔离云端算力 · 加密 BYOK 凭据托管',
                )}
              </p>
            </div>
          </div>
        </div>
      </section>
    </main>
  );
};
