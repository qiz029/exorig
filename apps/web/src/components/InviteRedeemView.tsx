import React, { useState } from 'react';
import {
  ArrowRight,
  CheckCircle2,
  LogOut,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Ticket,
} from 'lucide-react';
import { useAuth } from '../auth/AuthContext';
import { useI18n } from '../i18n/I18nContext';
import { getApiBearerToken } from '../auth/oidc';
import { ExoRigApiClient } from '../api/client';
import { ExoRigMark } from './ExoRigLogo';
import { LanguageToggle } from './LanguageToggle';
import {
  normalizeIntegerDraftOnBlur,
  sanitizeIntegerDraft,
  validateIntegerDraft,
} from '../utils/numericInput';

interface InviteRedeemViewProps {
  onOpenDocs?: () => void;
}

export const InviteRedeemView: React.FC<InviteRedeemViewProps> = ({ onOpenDocs }) => {
  const { tx } = useI18n();
  const {
    session,
    config,
    refreshMe,
    refreshSessionToken,
    completeDemoOnboarding,
    logout,
  } = useAuth();

  // Bootstrap admin form state
  const [workspaceName, setWorkspaceName] = useState('My ExoRig Workspace');
  const [monthlyBudgetDraft, setMonthlyBudgetDraft] = useState('150');
  const [maxMachinesDraft, setMaxMachinesDraft] = useState('4');

  // Invite redemption form state
  const [inviteCode, setInviteCode] = useState('');
  const [joinWorkspaceName, setJoinWorkspaceName] = useState('');

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [doneMessage, setDoneMessage] = useState<string | null>(null);

  if (!session) return null;

  const isBootstrapAdmin = Boolean(
    session.user.is_admin || session.user.roles.includes('admin'),
  );

  const handleBootstrapWorkspace = async (e: React.FormEvent) => {
    e.preventDefault();
    const budgetCheck = validateIntegerDraft(
      monthlyBudgetDraft,
      tx('Monthly Spend Cap (USD)', '月度消费上限（美元）'),
      25,
      5000,
    );
    if (!budgetCheck.ok) {
      setError(budgetCheck.error);
      return;
    }
    const machinesCheck = validateIntegerDraft(
      maxMachinesDraft,
      tx('Max Concurrent Machines', '最大并发机器数'),
      1,
      100,
    );
    if (!machinesCheck.ok) {
      setError(machinesCheck.error);
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      if (session.mode === 'oidc' && config.apiBaseUrl) {
        const client = new ExoRigApiClient({
          baseUrl: config.apiBaseUrl,
          accessToken: getApiBearerToken(session),
          tenantId: '',
        });
        await client.bootstrapWorkspace({
          workspace_name: workspaceName.trim() || 'My Workspace',
          budget_usd_monthly: budgetCheck.value,
          max_concurrent_machines: machinesCheck.value,
        });
        const refreshed = await refreshMe();
        if (refreshed && !refreshed.needs_onboarding) {
          return;
        }
        setDoneMessage(
          tx(
            'Workspace created. Click below to finish entering your console.',
            '工作空间已创建，点击下方按钮进入控制台。',
          ),
        );
      } else {
        completeDemoOnboarding('tenant-owner', 'admin');
      }
    } catch (err: unknown) {
      setError(
        err instanceof Error ? err.message : tx('Failed to create workspace', '创建工作空间失败'),
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleRedeemInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = inviteCode.trim();
    if (!trimmed) return;

    setSubmitting(true);
    setError(null);
    try {
      if (session.mode === 'oidc' && config.apiBaseUrl) {
        const client = new ExoRigApiClient({
          baseUrl: config.apiBaseUrl,
          accessToken: getApiBearerToken(session),
          tenantId: '',
        });
        await client.redeemInvite(trimmed, joinWorkspaceName);
        const refreshed = await refreshMe();
        if (refreshed && !refreshed.needs_onboarding) {
          return;
        }
        setDoneMessage(
          tx(
            'Invite accepted! Refreshing your workspace session...',
            '邀请码验证通过！正在刷新工作空间会话…',
          ),
        );
      } else {
        if (trimmed.length < 6) {
          throw new Error(
            tx('Invite code must be at least 6 characters.', '邀请码至少需要 6 个字符。'),
          );
        }
        const suffix = trimmed.replace(/[^a-zA-Z0-9]/g, '').toLowerCase().slice(-4) || 'team';
        completeDemoOnboarding(`tenant-${suffix}`, 'admin');
      }
    } catch (err: unknown) {
      setError(
        err instanceof Error
          ? err.message
          : tx('Failed to redeem invite code', '兑换邀请码失败'),
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen exorig-hero-glow text-slate-100 flex items-center justify-center p-6">
      <div className="w-full max-w-lg exorig-panel rounded-lg overflow-hidden shadow-[0_24px_64px_rgba(0,0,0,0.65)]">
        <div className="px-6 py-4 border-b border-white/[0.07] bg-white/[0.015] flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="shrink-0">
              {isBootstrapAdmin ? (
                <div className="h-8 w-8 rounded-md bg-cyan-400/12 border border-cyan-400/30 flex items-center justify-center text-cyan-400">
                  <Sparkles className="w-4 h-4" />
                </div>
              ) : (
                <ExoRigMark size={30} />
              )}
            </div>
            <div className="min-w-0">
              <h1 className="text-sm font-semibold text-white tracking-tight">
                {isBootstrapAdmin
                  ? tx('Create Your Workspace', '创建你的工作空间')
                  : tx('Join a Workspace', '加入工作空间')}
              </h1>
              <p className="text-xs text-slate-400">
                {isBootstrapAdmin
                  ? tx(
                      'Set your monthly spend cap and launch your private cloud workspace',
                      '设置月度消费上限，启动你的专属云端工作空间',
                    )
                  : tx(
                      'Enter your invite code to join or provision a cloud workspace',
                      '输入邀请码以加入或开通云端工作空间',
                    )}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2.5 shrink-0">
            <LanguageToggle compact />
            <button
              type="button"
              onClick={logout}
              className="inline-flex items-center gap-1.5 text-xs text-slate-400 hover:text-rose-300 transition cursor-pointer whitespace-nowrap"
            >
              <LogOut className="w-3.5 h-3.5" />
              {tx('Sign out', '退出登录')}
            </button>
          </div>
        </div>

        <div className="p-6 space-y-5">
          <div className="exorig-well rounded-md px-3.5 py-2.5 flex items-center justify-between text-xs">
            <span className="text-slate-400">{tx('Signed in as', '当前登录账号')}</span>
            <span className="font-mono text-cyan-300">{session.user.email}</span>
          </div>

          {error && (
            <div className="rounded-md border border-rose-500/30 bg-rose-500/[0.08] p-3 text-xs text-rose-200 flex items-start gap-2">
              <ShieldAlert className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          {doneMessage ? (
            <div className="space-y-4">
              <div className="rounded-md border border-emerald-500/30 bg-emerald-500/[0.08] p-4 flex items-start gap-2.5 text-xs text-emerald-200">
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                <span>{doneMessage}</span>
              </div>
              <button
                type="button"
                onClick={() => void refreshSessionToken()}
                className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-md bg-cyan-400 hover:bg-cyan-300 text-slate-950 font-medium text-sm transition cursor-pointer"
              >
                <RefreshCw className="w-4 h-4" />
                {tx('Enter Workspace', '进入工作空间')}
              </button>
            </div>
          ) : isBootstrapAdmin ? (
            <form onSubmit={(e) => void handleBootstrapWorkspace(e)} className="space-y-4">
              <div className="space-y-1.5">
                <label htmlFor="ws-name" className="block text-xs font-medium text-slate-300">
                  {tx('Workspace Name', '工作空间名称')}
                </label>
                <input
                  id="ws-name"
                  type="text"
                  required
                  value={workspaceName}
                  onChange={(e) => setWorkspaceName(e.target.value)}
                  placeholder={tx('Core Studio', '核心工作室')}
                  className="w-full px-3 py-2 rounded-md bg-[#080A0F] border border-white/[0.1] text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/70 focus:ring-1 focus:ring-cyan-400/30"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <label className="space-y-1.5 text-xs">
                  <span className="text-slate-300 font-medium">
                    {tx('Monthly Spend Cap (USD)', '月度消费上限（美元）')}
                  </span>
                  <input
                    type="text"
                    inputMode="numeric"
                    pattern="[0-9]*"
                    required
                    value={monthlyBudgetDraft}
                    onChange={(e) => setMonthlyBudgetDraft(sanitizeIntegerDraft(e.target.value))}
                    onBlur={() => setMonthlyBudgetDraft((prev) => normalizeIntegerDraftOnBlur(prev, 25, 5000))}
                    placeholder="150"
                    className="w-full px-3 py-2 rounded-md bg-[#080A0F] border border-white/[0.1] font-mono tabular-nums text-sm text-white focus:outline-none focus:border-cyan-400/70 focus:ring-1 focus:ring-cyan-400/30"
                  />
                </label>

                <label className="space-y-1.5 text-xs">
                  <span className="text-slate-300 font-medium">
                    {tx('Max Concurrent Machines', '最大并发机器数')}
                  </span>
                  <input
                    type="text"
                    inputMode="numeric"
                    pattern="[0-9]*"
                    required
                    value={maxMachinesDraft}
                    onChange={(e) => setMaxMachinesDraft(sanitizeIntegerDraft(e.target.value))}
                    onBlur={() => setMaxMachinesDraft((prev) => normalizeIntegerDraftOnBlur(prev, 1, 100))}
                    placeholder="4"
                    className="w-full px-3 py-2 rounded-md bg-[#080A0F] border border-white/[0.1] font-mono tabular-nums text-sm text-white focus:outline-none focus:border-cyan-400/70 focus:ring-1 focus:ring-cyan-400/30"
                  />
                </label>
              </div>

              <p className="text-[11px] text-slate-400 leading-relaxed">
                {tx(
                  'Spending alerts fire at 80%. At 100%, ExoRig snapshots active work and automatically stops running cloud machines to prevent surprise bills.',
                  '消费达到 80% 时触发告警；达到 100% 时，ExoRig 会自动对进行中的工作打快照并停止云端机器，彻底杜绝超额账单。',
                )}
              </p>

              <button
                type="submit"
                disabled={submitting}
                className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-md bg-cyan-400 hover:bg-cyan-300 disabled:opacity-40 text-slate-950 font-medium text-sm transition cursor-pointer"
              >
                {submitting
                  ? tx('Creating Workspace...', '正在创建工作空间…')
                  : tx('Create Workspace & Continue', '创建工作空间并继续')}
                <ArrowRight className="w-4 h-4" />
              </button>
            </form>
          ) : (
            <form onSubmit={(e) => void handleRedeemInvite(e)} className="space-y-4">
              <div className="space-y-1.5">
                <label htmlFor="invite-code" className="block text-xs font-medium text-slate-300">
                  {tx('Invite Code', '邀请码')}
                </label>
                <div className="relative">
                  <Ticket className="w-4 h-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    id="invite-code"
                    type="text"
                    required
                    value={inviteCode}
                    onChange={(e) => setInviteCode(e.target.value.toUpperCase())}
                    placeholder="EXOR-XXXX-XXXX"
                    autoComplete="off"
                    className="w-full pl-9 pr-3 py-2 rounded-md bg-[#080A0F] border border-white/[0.1] font-mono text-sm tracking-wider text-white placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/70 focus:ring-1 focus:ring-cyan-400/30"
                  />
                </div>
                <p className="text-[11px] text-slate-400">
                  {tx(
                    'Ask your workspace owner for a single-use invite code.',
                    '请向工作空间管理员获取一次性邀请码。',
                  )}
                </p>
              </div>

              <div className="space-y-1.5">
                <label htmlFor="join-ws-name" className="block text-xs font-medium text-slate-300">
                  {tx('Workspace Display Name', '工作空间显示名称')}{' '}
                  <span className="text-slate-500">{tx('(optional)', '（选填）')}</span>
                </label>
                <input
                  id="join-ws-name"
                  type="text"
                  value={joinWorkspaceName}
                  onChange={(e) => setJoinWorkspaceName(e.target.value)}
                  placeholder={tx('My Lab', '我的实验室')}
                  className="w-full px-3 py-2 rounded-md bg-[#080A0F] border border-white/[0.1] text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/70 focus:ring-1 focus:ring-cyan-400/30"
                />
              </div>

              <button
                type="submit"
                disabled={submitting || !inviteCode.trim()}
                className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-md bg-cyan-400 hover:bg-cyan-300 disabled:opacity-40 text-slate-950 font-medium text-sm transition cursor-pointer"
              >
                {submitting
                  ? tx('Joining Workspace...', '正在加入工作空间…')
                  : tx('Join Workspace', '加入工作空间')}
                <ArrowRight className="w-4 h-4" />
              </button>
            </form>
          )}

          <div className="pt-3 border-t border-white/[0.07] text-center text-[11px] text-slate-400">
            {tx('Prefer terminal or AI-guided setup?', '更习惯终端或 AI 引导配置？')}{' '}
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
              className="text-cyan-400 hover:text-cyan-300 font-medium transition cursor-pointer"
            >
              {tx('Install CLI & Docs →', '安装 CLI 与文档 →')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
