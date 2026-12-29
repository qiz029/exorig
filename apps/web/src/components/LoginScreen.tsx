import React from 'react';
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
      accent: 'text-emerald-400 bg-emerald-400/10 border-emerald-400/25',
      title: tx('Self-healing Spot & NVIDIA L4', '自愈式 Spot 与 NVIDIA L4'),
      detail: tx(
        '43s automatic recovery on Spot reclamation with hardware Vulkan & CUDA.',
        'Spot 回收后 43 秒自动恢复，原生提供硬件级 Vulkan 与 CUDA 算力。',
      ),
    },
    {
      id: 'zero-leak',
      icon: ShieldCheck,
      accent: 'text-cyan-400 bg-cyan-400/10 border-cyan-400/25',
      title: tx('Zero-leak Git & Tool Proxy', '零泄露 Git 与工具代理'),
      detail: tx(
        'Short-lived Git fetch credentials and vaulted API proxies — keys never touch disk.',
        '短时效 Git 拉取凭据与托管 API 代理 — 密钥永不落盘。',
      ),
    },
    {
      id: 'cms',
      icon: Globe,
      accent: 'text-violet-400 bg-violet-400/10 border-violet-400/25',
      title: tx('Built-in <handle>.exorig.dev CMS', '内置 <handle>.exorig.dev 作品展台'),
      detail: tx(
        'Automatic project showcase albums, release downloads, devlogs & draft staging.',
        '自动托管项目合集、版本下载、开发日志与草稿预审发布。',
      ),
    },
  ];
}

export const LoginScreen: React.FC<LoginScreenProps> = ({ onOpenDocs }) => {
  const { tx } = useI18n();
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

  return (
    <div
      data-testid="login-screen"
      className="min-h-screen bg-[#07090D] text-slate-100 grid grid-cols-1 lg:grid-cols-12"
    >
      {/* Left Desktop Brand Canvas */}
      <section
        data-testid="login-brand-panel"
        className="hidden lg:flex lg:col-span-6 xl:col-span-7 exorig-dot-canvas border-r border-white/[0.07] p-12 flex-col justify-between"
      >
        <div className="flex items-center justify-between gap-4">
          <ExoRigWordmark size="lg" />
          <a
            href="https://exorig.dev"
            className="inline-flex items-center gap-1 text-xs font-mono text-slate-400 hover:text-cyan-300 transition"
          >
            exorig.dev
            <ArrowUpRight className="w-3.5 h-3.5" />
          </a>
        </div>

        <div className="max-w-lg space-y-8 my-auto py-8">
          <div className="space-y-3">
            <div className="inline-flex items-center gap-2 px-2.5 py-1 rounded-full border border-cyan-400/25 bg-cyan-400/[0.06] text-[11px] font-mono text-cyan-200">
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
              {tx('ExoRig Control Console', 'ExoRig 控制中心')}
            </div>
            <h1 className="text-3xl xl:text-4xl font-semibold tracking-[-0.03em] text-white leading-[1.12]">
              {tx(
                'Your autonomous engineering fleet, always on.',
                '你的云端自主研发舰队，全天候在线。',
              )}
            </h1>
            <p className="text-sm text-slate-400 leading-relaxed">
              {tx(
                'Sign in to orchestrate multi-agent Claude, Codex, and Antigravity workstations with hard spend limits and zero-leak credential isolation.',
                '登录即可调度多 Agent Claude、Codex 与 Antigravity 云端工作站，配备硬顶预算管控与零泄露凭据隔离。',
              )}
            </p>
          </div>

          <div className="space-y-3">
            {brandHighlights.map((item) => {
              const Icon = item.icon;
              return (
                <div
                  key={item.id}
                  className="exorig-panel rounded-lg p-3.5 flex items-start gap-3"
                >
                  <div
                    className={`h-8 w-8 rounded-md border flex items-center justify-center shrink-0 ${item.accent}`}
                  >
                    <Icon className="w-4 h-4" />
                  </div>
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-white">{item.title}</div>
                    <div className="text-[11px] text-slate-400 mt-0.5 leading-relaxed">
                      {item.detail}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        <div className="flex items-center justify-between text-[11px] font-mono text-slate-500">
          <span>{tx('Invite-only multi-tenant workspaces', '邀请制多租户工作空间')}</span>
          <a href="https://exorig.dev" className="hover:text-cyan-300 transition">
            {tx('Back to exorig.dev', '返回 exorig.dev')}
          </a>
        </div>
      </section>

      {/* Right Auth Column */}
      <section className="lg:col-span-6 xl:col-span-5 exorig-hero-glow flex flex-col items-center justify-center p-6 sm:p-10">
        <div className="w-full max-w-md flex items-center justify-end mb-3">
          <LanguageToggle />
        </div>
        <div className="w-full max-w-md exorig-panel rounded-lg overflow-hidden shadow-[0_24px_64px_rgba(0,0,0,0.65)]">
          <div className="px-7 pt-8 pb-6 text-center space-y-3 border-b border-white/[0.07] bg-white/[0.015]">
            <div className="mx-auto w-fit">
              <ExoRigMark size={40} />
            </div>
            <div className="space-y-1">
              <h2 className="text-xl font-semibold tracking-[-0.025em] text-white">
                {tx('Sign in to ExoRig', '登录 ExoRig')}
              </h2>
              <p className="text-xs text-slate-400">
                {tx(
                  'Elastic cloud workspaces for autonomous coding & GPU agents',
                  '面向自主编程与 GPU Agent 的弹性云端工作空间',
                )}
              </p>
            </div>
          </div>

          <div className="p-7 space-y-5">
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

            <div className="space-y-2.5">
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

            <div className="pt-3 border-t border-white/[0.07] flex flex-col items-center gap-2.5">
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
              <p className="text-center text-[11px] text-slate-500 leading-relaxed">
                {tx(
                  'Invite-only workspaces · Isolated cloud compute · Encrypted BYOK credentials',
                  '邀请制工作空间 · 隔离云端算力 · 加密 BYOK 凭据托管',
                )}
              </p>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
};
