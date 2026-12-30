import React, { useEffect, useState } from 'react';
import { useI18n } from '../i18n/I18nContext';
import {
  BookOpen,
  Check,
  Copy,
  KeyRound,
  Lock,
  Plus,
  Save,
  ShieldCheck,
  Sliders,
  Star,
  Terminal,
  Trash2,
  Upload,
  UserPlus,
  X,
} from 'lucide-react';
import type {
  CreateCredentialInput,
  CredentialAuthMode,
  CredentialProfileMetadata,
  CredentialProvider,
  GitHubConnectionStatus,
  TenantInvite,
  TenantProfile,
} from '../types/exorig';
import { GitHubConnectionCard } from './GitHubConnectionCard';
import {
  normalizeIntegerDraftOnBlur,
  sanitizeIntegerDraft,
  validateIntegerDraft,
} from '../utils/numericInput';

interface TenantSettingsPanelProps {
  focusBudget?: boolean;
  tenant: TenantProfile;
  isAdmin: boolean;
  invites: TenantInvite[];
  credentials: CredentialProfileMetadata[];
  githubStatus: GitHubConnectionStatus;
  cliLoginSnippet: string;
  onOpenDocs?: () => void;
  onUpdateTenant: (patch: { budget_usd_monthly: number; max_concurrent_machines: number }) => Promise<void>;
  onCreateInvite: (input: {
    budget_usd_monthly: number;
    max_concurrent_machines: number;
    expires_in_hours: number;
  }) => Promise<TenantInvite>;
  onCreateCredential: (input: CreateCredentialInput) => Promise<void>;
  onSetDefaultCredential: (credentialId: string) => Promise<void>;
  onDeleteCredential: (credentialId: string) => Promise<void>;
  onDisconnectGitHub: (installationId: number) => Promise<void>;
  onSaveGitHubPat: (token: string) => Promise<void>;
  onDeleteGitHubPat: () => Promise<void>;
}

const PROVIDER_SECTIONS: Array<{
  provider: CredentialProvider;
  agentName: string;
  cliAlias: 'claude' | 'codex' | 'antigravity';
  subtitle: string;
  subtitleZh: string;
  defaultLabelPlaceholder: string;
  apiKeyPlaceholder: string;
  oauthPlaceholder: string;
  oauthPlaceholderZh: string;
  setupCommand?: string;
  bundleFileHint?: string;
  supportsBundle: boolean;
  supportsOAuthToken: boolean;
}> = [
  {
    provider: 'anthropic',
    agentName: 'Claude Code',
    cliAlias: 'claude',
    subtitle: 'Anthropic subscriptions & API keys',
    subtitleZh: 'Anthropic 订阅账号与 API 密钥',
    defaultLabelPlaceholder: 'Claude Max #1',
    apiKeyPlaceholder: 'sk-ant-api03-...',
    oauthPlaceholder: 'Paste token from `claude setup-token`',
    oauthPlaceholderZh: '粘贴由 `claude setup-token` 生成的令牌',
    setupCommand: 'claude setup-token',
    supportsBundle: false,
    supportsOAuthToken: true,
  },
  {
    provider: 'openai',
    agentName: 'Codex',
    cliAlias: 'codex',
    subtitle: 'OpenAI subscriptions (auth.json) & API keys',
    subtitleZh: 'OpenAI 订阅凭证（auth.json）与 API 密钥',
    defaultLabelPlaceholder: 'Codex Pro #1',
    apiKeyPlaceholder: 'sk-proj-...',
    oauthPlaceholder: 'Paste auth.json contents or upload file below',
    oauthPlaceholderZh: '粘贴 auth.json 内容或在下方上传文件',
    setupCommand: 'codex login --device-auth',
    bundleFileHint: '~/.codex/auth.json',
    supportsBundle: true,
    supportsOAuthToken: false,
  },
  {
    provider: 'google',
    agentName: 'Antigravity',
    cliAlias: 'antigravity',
    subtitle: 'Google subscriptions (OAuth token / JSON) & API keys',
    subtitleZh: 'Google 订阅凭证（OAuth 令牌 / JSON）与 API 密钥',
    defaultLabelPlaceholder: 'Antigravity Main',
    apiKeyPlaceholder: 'AIza...',
    oauthPlaceholder: 'Paste OAuth token or upload oauth_creds.json',
    oauthPlaceholderZh: '粘贴 OAuth 令牌或上传 oauth_creds.json',
    bundleFileHint: '~/.gemini/oauth_creds.json',
    supportsBundle: true,
    supportsOAuthToken: true,
  },
];

// The budget link can be followed before this panel's lazy chunk arrives.
function focusBudgetSection(section: HTMLElement | null) {
  section?.focus({ preventScroll: true });
  section?.scrollIntoView({ block: 'start' });
}

export const TenantSettingsPanel: React.FC<TenantSettingsPanelProps> = ({
  tenant,
  focusBudget = false,
  isAdmin,
  invites,
  credentials,
  githubStatus,
  cliLoginSnippet,
  onOpenDocs,
  onUpdateTenant,
  onCreateInvite,
  onCreateCredential,
  onSetDefaultCredential,
  onDeleteCredential,
  onDisconnectGitHub,
  onSaveGitHubPat,
  onDeleteGitHubPat,
}) => {
  const { isZh, tx } = useI18n();

  const [budgetCapDraft, setBudgetCapDraft] = useState<string>(String(tenant.budget_usd_monthly));
  const [maxWorkersDraft, setMaxWorkersDraft] = useState<string>(String(tenant.max_concurrent_machines));
  const [savingQuota, setSavingQuota] = useState(false);

  const [inviteBudgetDraft, setInviteBudgetDraft] = useState<string>('150');
  const [inviteMaxWorkersDraft, setInviteMaxWorkersDraft] = useState<string>('4');
  const [inviteExpiresHoursDraft, setInviteExpiresHoursDraft] = useState<string>('72');
  const [creatingInvite, setCreatingInvite] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Add Account drawer state (ephemeral — secret fields cleared immediately on submit)
  const [addingProvider, setAddingProvider] = useState<CredentialProvider | null>(null);
  const [accountLabel, setAccountLabel] = useState('');
  const [authTab, setAuthTab] = useState<'subscription' | 'api_key'>('subscription');
  const [googleSubMode, setGoogleSubMode] = useState<'oauth_token' | 'auth_bundle'>('oauth_token');
  const [secretDraft, setSecretDraft] = useState('');
  const [bundleDraft, setBundleDraft] = useState('');
  const [bundleFileName, setBundleFileName] = useState('');
  const [markDefault, setMarkDefault] = useState(true);
  const [savingCred, setSavingCred] = useState(false);
  const [busyCredId, setBusyCredId] = useState<string | null>(null);

  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    setBudgetCapDraft(String(tenant.budget_usd_monthly));
    setMaxWorkersDraft(String(tenant.max_concurrent_machines));
  }, [tenant.budget_usd_monthly, tenant.max_concurrent_machines]);

  const openAddDrawer = (provider: CredentialProvider) => {
    const existingCount = credentials.filter((c) => c.provider === provider).length;
    const section = PROVIDER_SECTIONS.find((s) => s.provider === provider);
    setAddingProvider(provider);
    setAccountLabel(
      existingCount === 0
        ? section?.defaultLabelPlaceholder ?? tx('Primary Account', '主账号')
        : `${section?.agentName ?? provider} #${existingCount + 1}`,
    );
    setAuthTab('subscription');
    setGoogleSubMode('oauth_token');
    setSecretDraft('');
    setBundleDraft('');
    setBundleFileName('');
    setMarkDefault(existingCount === 0);
    setErrorMsg(null);
  };

  const closeAddDrawer = () => {
    setAddingProvider(null);
    setSecretDraft('');
    setBundleDraft('');
    setBundleFileName('');
  };

  const handleFileUpload = (file: File | undefined) => {
    if (!file) return;
    setBundleFileName(file.name);
    const reader = new FileReader();
    reader.onload = () => {
      setBundleDraft(typeof reader.result === 'string' ? reader.result : '');
    };
    reader.readAsText(file);
  };

  const resolveAuthMode = (provider: CredentialProvider): CredentialAuthMode => {
    if (authTab === 'api_key') return 'api_key';
    if (provider === 'anthropic') return 'oauth_token';
    if (provider === 'openai') return 'auth_bundle';
    return googleSubMode;
  };

  const handleSubmitCredential = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!addingProvider) return;

    const label = accountLabel.trim();
    if (!label) {
      setErrorMsg(tx('Please enter an account label.', '请输入账号名称标签。'));
      return;
    }

    const mode = resolveAuthMode(addingProvider);
    const rawSecret = secretDraft.trim();
    const rawBundle = bundleDraft.trim();

    if (mode === 'auth_bundle') {
      if (!rawBundle) {
        setErrorMsg(tx('Please upload or paste the credentials JSON file.', '请上传或粘贴凭证 JSON 文件内容。'));
        return;
      }
      try {
        JSON.parse(rawBundle);
      } catch {
        setErrorMsg(tx('Uploaded credentials bundle is not valid JSON.', '上传的凭证文件不是有效的 JSON 格式。'));
        return;
      }
    } else if (!rawSecret) {
      setErrorMsg(
        mode === 'api_key'
          ? tx('Please enter an API key.', '请输入 API 密钥。')
          : tx('Please paste your OAuth token.', '请粘贴 OAuth 令牌。'),
      );
      return;
    }

    setSavingCred(true);
    setErrorMsg(null);
    setStatusMsg(null);

    // Clear all plaintext drafts immediately before network request
    setSecretDraft('');
    setBundleDraft('');
    setBundleFileName('');

    try {
      await onCreateCredential({
        provider: addingProvider,
        label,
        auth_mode: mode,
        ...(mode === 'auth_bundle' ? { auth_bundle_json: rawBundle } : { secret_value: rawSecret }),
        is_default: markDefault,
      });
      setAddingProvider(null);
      setStatusMsg(
        tx(
          `Saved "${label}" in encrypted workspace vault. Plaintext is never stored in browser or echoed back.`,
          `已将“${label}”保存至加密工作区密钥库，明文不会保存在浏览器中，也不会再次回显。`,
        ),
      );
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : tx('Failed to save account credential', '保存账号凭证失败'));
    } finally {
      setSavingCred(false);
    }
  };

  const handleSetDefault = async (credentialId: string) => {
    setBusyCredId(credentialId);
    setErrorMsg(null);
    try {
      await onSetDefaultCredential(credentialId);
      setStatusMsg(tx('Updated default account.', '已更新默认账号。'));
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : tx('Failed to set default account', '设置默认账号失败'));
    } finally {
      setBusyCredId(null);
    }
  };

  const handleDeleteCred = async (credentialId: string, label: string) => {
    setBusyCredId(credentialId);
    setErrorMsg(null);
    try {
      await onDeleteCredential(credentialId);
      setStatusMsg(tx(`Removed "${label}" from workspace vault.`, `已从工作区密钥库移除“${label}”。`));
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : tx('Failed to remove account', '移除账号失败'));
    } finally {
      setBusyCredId(null);
    }
  };

  const validateLocalizedInt = (
    draft: string,
    enLabel: string,
    zhLabel: string,
    min: number,
    max: number,
  ): { ok: true; value: number } | { ok: false; error: string } => {
    const res = validateIntegerDraft(draft, enLabel, min, max);
    if (res.ok || !isZh) return res;
    const trimmed = draft.trim();
    if (trimmed === '') {
      return { ok: false, error: `${zhLabel}为必填项（${min}–${max}）。` };
    }
    const parsed = Number.parseInt(trimmed, 10);
    if (!Number.isFinite(parsed) || Number.isNaN(parsed)) {
      return { ok: false, error: `${zhLabel}必须是有效整数。` };
    }
    return { ok: false, error: `${zhLabel}必须在 ${min} 到 ${max} 之间。` };
  };

  const handleSaveQuota = async (e: React.FormEvent) => {
    e.preventDefault();
    const budgetCheck = validateLocalizedInt(
      budgetCapDraft,
      'Monthly USD Hard Cap',
      '月度消费上限（美元）',
      25,
      5000,
    );
    if (!budgetCheck.ok) {
      setErrorMsg(budgetCheck.error);
      return;
    }
    const workersCheck = validateLocalizedInt(
      maxWorkersDraft,
      'Max Concurrent Machines',
      '最大并发机器数',
      1,
      100,
    );
    if (!workersCheck.ok) {
      setErrorMsg(workersCheck.error);
      return;
    }

    setSavingQuota(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      await onUpdateTenant({
        budget_usd_monthly: budgetCheck.value,
        max_concurrent_machines: workersCheck.value,
      });
      setBudgetCapDraft(String(budgetCheck.value));
      setMaxWorkersDraft(String(workersCheck.value));
      setStatusMsg(
        tx(
          `Saved workspace limits: $${budgetCheck.value}/mo cap, max ${workersCheck.value} concurrent machines.`,
          `已保存工作区配额：月度上限 $${budgetCheck.value}，最多 ${workersCheck.value} 台并发机器。`,
        ),
      );
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : tx('Failed to update workspace limits', '更新工作区配额失败'));
    } finally {
      setSavingQuota(false);
    }
  };

  const handleCreateInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    const budgetCheck = validateLocalizedInt(
      inviteBudgetDraft,
      'Invite Monthly Budget',
      '邀请月度预算',
      25,
      2000,
    );
    if (!budgetCheck.ok) {
      setErrorMsg(budgetCheck.error);
      return;
    }
    const workersCheck = validateLocalizedInt(
      inviteMaxWorkersDraft,
      'Invite Max Machines',
      '邀请最大机器数',
      1,
      100,
    );
    if (!workersCheck.ok) {
      setErrorMsg(workersCheck.error);
      return;
    }
    const hoursCheck = validateLocalizedInt(
      inviteExpiresHoursDraft,
      'Invite Expiry (hours)',
      '邀请有效期（小时）',
      1,
      720,
    );
    if (!hoursCheck.ok) {
      setErrorMsg(hoursCheck.error);
      return;
    }

    setCreatingInvite(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const created = await onCreateInvite({
        budget_usd_monthly: budgetCheck.value,
        max_concurrent_machines: workersCheck.value,
        expires_in_hours: hoursCheck.value,
      });
      setStatusMsg(
        tx(
          `Generated single-use invite code ${created.code}.`,
          `已生成一次性邀请码 ${created.code}。`,
        ),
      );
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : tx('Failed to generate invite code', '生成邀请码失败'));
    } finally {
      setCreatingInvite(false);
    }
  };

  const handleCopy = async (text: string, marker: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(marker);
      window.setTimeout(() => {
        setCopiedKey((curr) => (curr === marker ? null : curr));
      }, 2000);
    } catch {
      setErrorMsg(tx('Clipboard write blocked by browser permissions.', '浏览器权限阻止了剪贴板写入。'));
    }
  };

  return (
    <div className="space-y-4">
      {statusMsg && (
        <div className="rounded-md border border-emerald-500/30 bg-emerald-500/[0.08] px-4 py-2.5 text-xs font-mono text-emerald-200">
          {statusMsg}
        </div>
      )}
      {errorMsg && (
        <div className="rounded-md border border-rose-500/30 bg-rose-500/[0.08] px-4 py-2.5 text-xs text-rose-200">
          {errorMsg}
        </div>
      )}

      {/* 1. Multi-Account AI Credentials Vault */}
      <section className="exorig-panel rounded-lg overflow-hidden">
        <div className="px-5 py-3.5 border-b border-white/[0.07] flex flex-wrap items-center justify-between gap-3 bg-white/[0.015]">
          <div className="flex items-center gap-2.5">
            <div className="h-7 w-7 rounded-md bg-white/[0.04] border border-white/[0.08] flex items-center justify-center text-emerald-400">
              <KeyRound className="w-3.5 h-3.5" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-white tracking-tight">
                {tx('AI Accounts & Credentials Vault', 'AI 账号与凭证密钥库')}
              </h2>
              <p className="text-xs text-slate-500">
                {tx(
                  'Connect multiple subscriptions or API keys per agent · ExoRig load-balances across accounts automatically',
                  '为每个 Agent 绑定多个订阅或 API 密钥 · ExoRig 将自动在多账号间负载均衡',
                )}
              </p>
            </div>
          </div>
          <span className="inline-flex items-center gap-1 text-[10px] font-mono px-2 py-0.5 rounded bg-emerald-500/10 text-emerald-300 border border-emerald-500/25">
            <ShieldCheck className="w-3 h-3" />
            {tx('Zero-Echo Encrypted Vault', '零回显加密密钥库')}
          </span>
        </div>

        <div className="p-4 space-y-3">
          {PROVIDER_SECTIONS.map((sec) => {
            const list = credentials.filter((c) => c.provider === sec.provider);
            const isAdding = addingProvider === sec.provider;
            const syncCmd = `exorig credentials sync ${sec.cliAlias} --label "${accountLabel.trim() || sec.defaultLabelPlaceholder}"`;

            return (
              <div
                key={sec.provider}
                className="exorig-well rounded-md overflow-hidden"
              >
                <div className="px-4 py-3 border-b border-white/[0.06] flex flex-wrap items-center justify-between gap-2 bg-[#0B0E14]">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-semibold tracking-tight text-white">{sec.agentName}</span>
                      <span className="text-[11px] font-mono tabular-nums px-1.5 py-0.5 rounded bg-white/[0.04] text-slate-300 border border-white/[0.08]">
                        {tx(`${list.length} ${list.length === 1 ? 'account' : 'accounts'}`, `${list.length} 个账号`)}
                      </span>
                    </div>
                    <p className="text-[11px] text-slate-500">{isZh ? sec.subtitleZh : sec.subtitle}</p>
                  </div>

                  <button
                    type="button"
                    onClick={() => (isAdding ? closeAddDrawer() : openAddDrawer(sec.provider))}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-white/[0.04] hover:bg-white/[0.08] border border-white/[0.1] text-slate-200 text-xs font-medium transition cursor-pointer"
                  >
                    {isAdding ? <X className="w-3.5 h-3.5" /> : <Plus className="w-3.5 h-3.5 text-cyan-400" />}
                    {isAdding ? tx('Close', '收起') : tx('Add Account', '添加账号')}
                  </button>
                </div>

                {/* Add Account Drawer */}
                {isAdding && (
                  <form
                    onSubmit={(e) => void handleSubmitCredential(e)}
                    className="p-4 border-b border-white/[0.06] bg-[#0E1218] space-y-4 text-xs"
                  >
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                      <label className="space-y-1.5">
                        <span className="text-slate-300 font-medium">{tx('Account Label', '账号标签')}</span>
                        <input
                          required
                          value={accountLabel}
                          onChange={(e) => setAccountLabel(e.target.value)}
                          placeholder={sec.defaultLabelPlaceholder}
                          className="w-full px-3 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] text-slate-100 focus:outline-none focus:border-cyan-400/70 focus:ring-1 focus:ring-cyan-400/30"
                        />
                      </label>

                      <div className="space-y-1.5">
                        <span className="text-slate-300 font-medium block">{tx('Authentication Type', '认证方式')}</span>
                        <div className="grid grid-cols-2 gap-1.5">
                          <button
                            type="button"
                            onClick={() => setAuthTab('subscription')}
                            className={`px-3 py-1.5 rounded-md border font-medium transition cursor-pointer ${
                              authTab === 'subscription'
                                ? 'bg-cyan-400/[0.08] border-cyan-400/70 text-cyan-200'
                                : 'bg-[#080A0F] border-white/[0.08] text-slate-400 hover:border-white/[0.16]'
                            }`}
                          >
                            {tx('Subscription (OAuth)', '订阅账号（OAuth）')}
                          </button>
                          <button
                            type="button"
                            onClick={() => setAuthTab('api_key')}
                            className={`px-3 py-1.5 rounded-md border font-medium transition cursor-pointer ${
                              authTab === 'api_key'
                                ? 'bg-cyan-400/[0.08] border-cyan-400/70 text-cyan-200'
                                : 'bg-[#080A0F] border-white/[0.08] text-slate-400 hover:border-white/[0.16]'
                            }`}
                          >
                            {tx('API Key', 'API 密钥')}
                          </button>
                        </div>
                      </div>
                    </div>

                    {authTab === 'subscription' ? (
                      <div className="space-y-3">
                        {/* One-click CLI helper */}
                        <div className="exorig-well rounded-md p-3 space-y-2">
                          <div className="text-[11px] font-medium text-slate-300">
                            {tx('Quick connect from your laptop terminal:', '在本机终端一键同步连接：')}
                          </div>
                          {sec.setupCommand && (
                            <div className="flex items-center justify-between gap-2 rounded bg-[#0E1218] border border-white/[0.07] px-2.5 py-1.5 font-mono text-[11px] text-cyan-200">
                              <span className="truncate">{sec.setupCommand}</span>
                              <button
                                type="button"
                                onClick={() => void handleCopy(sec.setupCommand!, `setup-${sec.provider}`)}
                                className="inline-flex items-center gap-1 text-slate-400 hover:text-cyan-300 shrink-0 cursor-pointer"
                              >
                                {copiedKey === `setup-${sec.provider}` ? (
                                  <Check className="w-3.5 h-3.5 text-emerald-400" />
                                ) : (
                                  <Copy className="w-3.5 h-3.5" />
                                )}
                                {tx('Copy', '复制')}
                              </button>
                            </div>
                          )}
                          <div className="flex items-center justify-between gap-2 rounded bg-[#0E1218] border border-white/[0.07] px-2.5 py-1.5 font-mono text-[11px] text-emerald-200">
                            <span className="truncate">{syncCmd}</span>
                            <button
                              type="button"
                              onClick={() => void handleCopy(syncCmd, `sync-${sec.provider}`)}
                              className="inline-flex items-center gap-1 text-slate-400 hover:text-emerald-200 shrink-0 cursor-pointer"
                            >
                              {copiedKey === `sync-${sec.provider}` ? (
                                <Check className="w-3.5 h-3.5 text-emerald-400" />
                              ) : (
                                <Copy className="w-3.5 h-3.5" />
                              )}
                              {tx('Copy', '复制')}
                            </button>
                          </div>
                        </div>

                        {/* Antigravity supports both OAuth Token and Credentials JSON */}
                        {sec.provider === 'google' && (
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() => setGoogleSubMode('oauth_token')}
                              className={`px-2.5 py-1 rounded border text-[11px] cursor-pointer ${
                                googleSubMode === 'oauth_token'
                                  ? 'bg-white/[0.08] border-cyan-400/60 text-cyan-200'
                                  : 'border-white/[0.08] text-slate-400'
                              }`}
                            >
                              {tx('OAuth Token', 'OAuth 令牌')}
                            </button>
                            <button
                              type="button"
                              onClick={() => setGoogleSubMode('auth_bundle')}
                              className={`px-2.5 py-1 rounded border text-[11px] cursor-pointer ${
                                googleSubMode === 'auth_bundle'
                                  ? 'bg-white/[0.08] border-cyan-400/60 text-cyan-200'
                                  : 'border-white/[0.08] text-slate-400'
                              }`}
                            >
                              {tx('Credentials JSON File', '凭证 JSON 文件')}
                            </button>
                          </div>
                        )}

                        {resolveAuthMode(sec.provider) === 'auth_bundle' ? (
                          <div className="space-y-2">
                            <div className="flex flex-wrap items-center gap-2">
                              <label className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-white/[0.1] bg-white/[0.03] hover:bg-white/[0.06] text-slate-200 cursor-pointer">
                                <Upload className="w-3.5 h-3.5 text-cyan-400" />
                                <span>{tx('Upload', '上传')} {sec.bundleFileHint ?? tx('credentials JSON', '凭证 JSON')}</span>
                                <input
                                  type="file"
                                  accept=".json,application/json"
                                  className="hidden"
                                  onChange={(e) => handleFileUpload(e.target.files?.[0])}
                                />
                              </label>
                              {bundleFileName && (
                                <span className="text-[11px] font-mono text-emerald-300">
                                  {tx('Loaded:', '已加载：')} {bundleFileName}
                                </span>
                              )}
                            </div>
                            <textarea
                              rows={3}
                              value={bundleDraft}
                              onChange={(e) => setBundleDraft(e.target.value)}
                              placeholder={tx(
                                `Or paste JSON contents from ${sec.bundleFileHint ?? 'credentials file'}`,
                                `或直接粘贴 ${sec.bundleFileHint ?? '凭证文件'} 中的 JSON 内容`,
                              )}
                              autoComplete="off"
                              spellCheck={false}
                              className="w-full px-3 py-2 rounded-md bg-[#080A0F] border border-white/[0.1] font-mono text-[11px] text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/70 focus:ring-1 focus:ring-cyan-400/30"
                            />
                          </div>
                        ) : (
                          <input
                            type="password"
                            autoComplete="off"
                            spellCheck={false}
                            value={secretDraft}
                            onChange={(e) => setSecretDraft(e.target.value)}
                            placeholder={isZh ? sec.oauthPlaceholderZh : sec.oauthPlaceholder}
                            className="w-full px-3 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] font-mono text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/70 focus:ring-1 focus:ring-cyan-400/30"
                          />
                        )}
                      </div>
                    ) : (
                      <input
                        type="password"
                        autoComplete="off"
                        spellCheck={false}
                        value={secretDraft}
                        onChange={(e) => setSecretDraft(e.target.value)}
                        placeholder={sec.apiKeyPlaceholder}
                        className="w-full px-3 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] font-mono text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/70 focus:ring-1 focus:ring-cyan-400/30"
                      />
                    )}

                    <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                      <label className="inline-flex items-center gap-2 text-slate-300 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={markDefault}
                          onChange={(e) => setMarkDefault(e.target.checked)}
                        />
                        {tx(`Set as default account for ${sec.agentName}`, `设为 ${sec.agentName} 的默认账号`)}
                      </label>

                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={closeAddDrawer}
                          className="px-3 py-1.5 rounded-md border border-white/[0.09] bg-white/[0.03] hover:bg-white/[0.06] text-slate-300 cursor-pointer"
                        >
                          {tx('Cancel', '取消')}
                        </button>
                        <button
                          type="submit"
                          disabled={savingCred}
                          className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-md bg-cyan-400 hover:bg-cyan-300 disabled:opacity-40 text-slate-950 font-medium cursor-pointer"
                        >
                          <Save className="w-3.5 h-3.5" />
                          {savingCred ? tx('Saving...', '保存中…') : tx('Save Account', '保存账号')}
                        </button>
                      </div>
                    </div>
                  </form>
                )}

                {/* Saved Accounts List */}
                <div className="p-3 space-y-2">
                  {list.length === 0 ? (
                    <div className="px-3 py-4 text-center text-xs text-slate-500">
                      {tx(`No ${sec.agentName} accounts connected yet. Click `, `尚未绑定 ${sec.agentName} 账号。点击上方 `)}
                      <span className="text-slate-300">{tx('Add Account', '添加账号')}</span>{' '}
                      {tx('above to connect a subscription or API key.', '以绑定订阅凭证或 API 密钥。')}
                    </div>
                  ) : (
                    list.map((cred) => {
                      const isSub = cred.auth_mode !== 'api_key';
                      const busy = busyCredId === cred.credential_id;
                      return (
                        <div
                          key={cred.credential_id}
                          className="rounded-md border border-white/[0.08] bg-[#0E1218] px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-3"
                        >
                          <div className="space-y-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-xs font-semibold text-white">{cred.label}</span>
                              <span
                                className={`text-[10px] font-mono px-1.5 py-0.5 rounded border ${
                                  isSub
                                    ? 'bg-white/[0.04] text-violet-300 border-white/[0.09]'
                                    : 'bg-white/[0.04] text-cyan-300 border-white/[0.09]'
                                }`}
                              >
                                {isSub ? tx('Subscription', '订阅账号') : tx('API Key', 'API 密钥')}
                              </span>
                              {cred.is_default && (
                                <span className="inline-flex items-center gap-1 text-[10px] font-mono px-1.5 py-0.5 rounded bg-emerald-500/12 text-emerald-300 border border-emerald-500/25">
                                  <Star className="w-2.5 h-2.5 fill-current" />
                                  {tx('Default', '默认')}
                                </span>
                              )}
                              <span className="inline-flex items-center gap-1 text-[11px] font-mono tabular-nums text-slate-300">
                                <Lock className="w-3 h-3 text-slate-500" />
                                ••••{cred.last4 ?? '****'}
                              </span>
                            </div>
                            <div className="text-[11px] font-mono tabular-nums text-slate-500 flex items-center gap-2">
                              <span>
                                {tx(
                                  `${cred.active_workers ?? 0} active agents`,
                                  `${cred.active_workers ?? 0} 个运行中 Agent`,
                                )}
                              </span>
                              <span>·</span>
                              <span>{tx('updated', '更新于')} {cred.updated_at}</span>
                            </div>
                          </div>

                          <div className="flex items-center gap-2">
                            {!cred.is_default && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => void handleSetDefault(cred.credential_id)}
                                className="px-2.5 py-1 rounded-md border border-white/[0.09] bg-white/[0.03] hover:bg-white/[0.06] text-[11px] text-slate-200 disabled:opacity-40 cursor-pointer"
                              >
                                {tx('Set Default', '设为默认')}
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleDeleteCred(cred.credential_id, cred.label)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-white/[0.08] bg-white/[0.02] hover:bg-rose-500/[0.1] hover:border-rose-500/35 text-[11px] text-slate-400 hover:text-rose-300 disabled:opacity-40 cursor-pointer"
                            >
                              <Trash2 className="w-3 h-3" />
                              {tx('Remove', '移除')}
                            </button>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* 1.5 GitHub Connection */}
      <GitHubConnectionCard
        status={githubStatus}
        onDisconnectInstallation={onDisconnectGitHub}
        onSavePat={onSaveGitHubPat}
        onDeletePat={onDeleteGitHubPat}
      />

      {/* 2. Workspace Spend Cap & Concurrency Limits */}
      <section
        id="workspace-budget-settings"
        ref={focusBudget ? focusBudgetSection : undefined}
        tabIndex={-1}
        className="exorig-panel scroll-mt-20 rounded-lg overflow-hidden focus-visible:outline-cyan-300"
      >
        <div className="px-5 py-3.5 border-b border-white/[0.07] flex flex-wrap items-center justify-between gap-3 bg-white/[0.015]">
          <div className="flex items-center gap-2.5">
            <div className="h-7 w-7 rounded-md bg-white/[0.04] border border-white/[0.08] flex items-center justify-center text-cyan-400">
              <Sliders className="w-3.5 h-3.5" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-white tracking-tight">
                {tx('Workspace Spend Cap & Machine Limits', '工作区消费上限与机器配额')}
              </h2>
              <p className="text-xs text-slate-500">
                {tx('Workspace', '工作区')} <span className="font-mono text-cyan-400">{tenant.name || tenant.tenant_id}</span>
              </p>
            </div>
          </div>
          <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-white/[0.04] border border-white/[0.08] text-slate-300">
            {tx('role:', '角色：')}{' '}
            {isAdmin
              ? tx('admin', '管理员')
              : tenant.role === 'admin'
                ? tx('admin', '管理员')
                : tenant.role === 'member' || !tenant.role
                  ? tx('member', '成员')
                  : tenant.role}
          </span>
        </div>

        <form onSubmit={(e) => void handleSaveQuota(e)} className="p-5 grid grid-cols-1 md:grid-cols-3 gap-4 items-end">
          <label className="space-y-1.5 text-xs">
            <span className="text-slate-300 font-medium">{tx('Monthly USD Hard Cap', '月度消费上限（美元）')}</span>
            <input
              type="text"
              inputMode="numeric"
              pattern="[0-9]*"
              disabled={!isAdmin || savingQuota}
              value={budgetCapDraft}
              onChange={(e) => setBudgetCapDraft(sanitizeIntegerDraft(e.target.value))}
              onBlur={() => setBudgetCapDraft((prev) => normalizeIntegerDraftOnBlur(prev, 25, 5000))}
              placeholder="150"
              className="w-full px-3 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] font-mono tabular-nums text-sm text-white disabled:opacity-50 focus:outline-none focus:border-cyan-400/70 focus:ring-1 focus:ring-cyan-400/30"
            />
          </label>

          <label className="space-y-1.5 text-xs">
            <span className="text-slate-300 font-medium">{tx('Max Concurrent Machines', '最大并发机器数')}</span>
            <input
              type="text"
              inputMode="numeric"
              pattern="[0-9]*"
              disabled={!isAdmin || savingQuota}
              value={maxWorkersDraft}
              onChange={(e) => setMaxWorkersDraft(sanitizeIntegerDraft(e.target.value))}
              onBlur={() => setMaxWorkersDraft((prev) => normalizeIntegerDraftOnBlur(prev, 1, 100))}
              placeholder="4"
              className="w-full px-3 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] font-mono tabular-nums text-sm text-white disabled:opacity-50 focus:outline-none focus:border-cyan-400/70 focus:ring-1 focus:ring-cyan-400/30"
            />
          </label>

          <div className="flex items-center justify-end">
            <button
              type="submit"
              disabled={!isAdmin || savingQuota}
              className="w-full md:w-auto inline-flex items-center justify-center gap-1.5 px-4 py-1.5 rounded-md bg-cyan-400 hover:bg-cyan-300 disabled:opacity-40 text-slate-950 font-medium text-xs transition cursor-pointer"
            >
              <Save className="w-3.5 h-3.5" />
              {savingQuota ? tx('Saving...', '保存中…') : tx('Save Limits', '保存配额')}
            </button>
          </div>
        </form>
      </section>

      {/* 3. Friend Invites (Admin Only) */}
      <section className="exorig-panel rounded-lg overflow-hidden">
        <div className="px-5 py-3.5 border-b border-white/[0.07] flex flex-wrap items-center justify-between gap-3 bg-white/[0.015]">
          <div className="flex items-center gap-2.5">
            <div className="h-7 w-7 rounded-md bg-white/[0.04] border border-white/[0.08] flex items-center justify-center text-cyan-400">
              <UserPlus className="w-3.5 h-3.5" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-white tracking-tight">
                {tx('Friend & Teammate Invites', '团队与好友邀请')}
              </h2>
              <p className="text-xs text-slate-500">
                {tx(
                  'Mint single-use invite codes with their own isolated monthly spend cap',
                  '生成带独立月度消费上限的一次性邀请码',
                )}
              </p>
            </div>
          </div>
          {!isAdmin && (
            <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-amber-500/10 border border-amber-500/25 text-amber-300">
              {tx('Admin only', '仅管理员可用')}
            </span>
          )}
        </div>

        <div className="p-5 space-y-4">
          {isAdmin ? (
            <form
              onSubmit={(e) => void handleCreateInvite(e)}
              className="grid grid-cols-1 md:grid-cols-4 gap-3 items-end"
            >
              <label className="space-y-1 text-xs">
                <span className="text-slate-300">{tx('Monthly Budget ($)', '月度预算（$）')}</span>
                <input
                  type="text"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  value={inviteBudgetDraft}
                  onChange={(e) => setInviteBudgetDraft(sanitizeIntegerDraft(e.target.value))}
                  onBlur={() => setInviteBudgetDraft((prev) => normalizeIntegerDraftOnBlur(prev, 25, 2000))}
                  placeholder="150"
                  className="w-full px-3 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] font-mono tabular-nums text-xs text-white focus:outline-none focus:border-cyan-400/70"
                />
              </label>

              <label className="space-y-1 text-xs">
                <span className="text-slate-300">{tx('Max Machines', '最大机器数')}</span>
                <input
                  type="text"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  value={inviteMaxWorkersDraft}
                  onChange={(e) => setInviteMaxWorkersDraft(sanitizeIntegerDraft(e.target.value))}
                  onBlur={() => setInviteMaxWorkersDraft((prev) => normalizeIntegerDraftOnBlur(prev, 1, 100))}
                  placeholder="4"
                  className="w-full px-3 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] font-mono tabular-nums text-xs text-white focus:outline-none focus:border-cyan-400/70"
                />
              </label>

              <label className="space-y-1 text-xs">
                <span className="text-slate-300">{tx('Expires In (hours)', '有效期（小时）')}</span>
                <input
                  type="text"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  value={inviteExpiresHoursDraft}
                  onChange={(e) => setInviteExpiresHoursDraft(sanitizeIntegerDraft(e.target.value))}
                  onBlur={() => setInviteExpiresHoursDraft((prev) => normalizeIntegerDraftOnBlur(prev, 1, 720))}
                  placeholder="72"
                  className="w-full px-3 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] font-mono tabular-nums text-xs text-white focus:outline-none focus:border-cyan-400/70"
                />
              </label>

              <button
                type="submit"
                disabled={creatingInvite}
                className="inline-flex items-center justify-center gap-1.5 px-4 py-1.5 rounded-md bg-cyan-400 hover:bg-cyan-300 disabled:opacity-40 text-slate-950 font-medium text-xs transition cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                {creatingInvite ? tx('Generating...', '生成中…') : tx('Generate Invite', '生成邀请码')}
              </button>
            </form>
          ) : (
            <p className="text-xs text-slate-400">
              {tx('Only workspace administrators can generate invite codes.', '仅工作区管理员可生成邀请码。')}
            </p>
          )}

          {invites.length > 0 && (
            <div className="space-y-2">
              {invites.map((inv) => (
                <div
                  key={inv.code}
                  className="exorig-well rounded-md px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-3"
                >
                  <div className="space-y-0.5">
                    <div className="font-mono text-sm font-semibold text-cyan-300 tracking-wider">{inv.code}</div>
                    <div className="text-[11px] font-mono tabular-nums text-slate-400">
                      ${inv.budget_usd_monthly}{tx('/mo', '/月')} · {tx(`max ${inv.max_concurrent_machines} machines`, `最多 ${inv.max_concurrent_machines} 台机器`)} · {tx('expires', '过期时间')}{' '}
                      {inv.expires_at || '72h'}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        const agentPrompt = isZh
                          ? [
                              `请帮我使用邀请码 ${inv.code} 配置并接入 ExoRig。`,
                              '',
                              '请先阅读 https://app.exorig.dev/llms.txt 和 https://app.exorig.dev/skill.md，然后一步步引导我完成：',
                              '1. 安装 `exorig` CLI（macOS/Linux 执行 `curl -fsSL https://app.exorig.dev/install.sh | sh`，Windows 执行 `irm https://app.exorig.dev/install.ps1 | iex`），并按需注册 `exorig mcp` 作为 MCP 工具服务。',
                              '2. 运行 `exorig login --device`，让我在浏览器中批准设备登录。',
                              `3. 运行 \`exorig tenant redeem ${inv.code}\` 加入我的工作区。`,
                              '4. 询问我想绑定哪些本地 AI 订阅（Claude Code、Codex、Antigravity），并通过 `exorig credentials sync <claude|codex|antigravity> --label "..."` 安全同步（切勿读取或在对话中打印任何明文密钥）。',
                              '5. 连接 GitHub（`exorig git connect` 或 `exorig git sync --from-gh`），创建 ExoRig 项目（`exorig project create` + `exorig project repo add`），并帮我启动第一个云端 Agent。',
                            ].join('\n')
                          : [
                              `Help me set up ExoRig using my invite code: ${inv.code}`,
                              '',
                              'Read https://app.exorig.dev/llms.txt and https://app.exorig.dev/skill.md, then walk me through:',
                              '1. Install the `exorig` CLI (`curl -fsSL https://app.exorig.dev/install.sh | sh` on macOS/Linux or `irm https://app.exorig.dev/install.ps1 | iex` on Windows) and optionally register `exorig mcp` as an MCP tool server.',
                              '2. Run `exorig login --device` so I can approve sign-in in my browser.',
                              `3. Run \`exorig tenant redeem ${inv.code}\` to join my workspace.`,
                              '4. Ask which of my local AI subscriptions (Claude Code, Codex, Antigravity) I want to connect and run `exorig credentials sync <claude|codex|antigravity> --label "..."` (never read or print any secret tokens into chat).',
                              '5. Connect GitHub (`exorig git connect` or `exorig git sync --from-gh`), create an ExoRig project (`exorig project create` + `exorig project repo add`), and help me launch my first cloud agent.',
                            ].join('\n');
                        void handleCopy(agentPrompt, `prompt:${inv.code}`);
                      }}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-cyan-400 hover:bg-cyan-300 text-xs font-medium text-slate-950 transition cursor-pointer"
                    >
                      {copiedKey === `prompt:${inv.code}` ? (
                        <>
                          <Check className="w-3.5 h-3.5" />
                          {tx('Prompt Copied', '已复制引导提示词')}
                        </>
                      ) : (
                        <>
                          <Copy className="w-3.5 h-3.5" />
                          {tx('Copy Agent Setup Prompt', '复制 Agent 配置提示词')}
                        </>
                      )}
                    </button>

                    <button
                      type="button"
                      onClick={() => void handleCopy(inv.code, `code:${inv.code}`)}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-white/[0.09] bg-white/[0.03] hover:bg-white/[0.06] text-xs font-mono text-slate-200 transition cursor-pointer"
                    >
                      {copiedKey === `code:${inv.code}` ? (
                        <>
                          <Check className="w-3.5 h-3.5 text-emerald-400" />
                          {tx('Copied', '已复制')}
                        </>
                      ) : (
                        <>
                          <Copy className="w-3.5 h-3.5" />
                          {tx('Copy Code', '复制邀请码')}
                        </>
                      )}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>

      {/* 4. Local CLI & Coding Agent MCP Setup */}
      <section className="exorig-panel rounded-lg overflow-hidden">
        <div className="px-5 py-3.5 border-b border-white/[0.07] flex flex-wrap items-center justify-between gap-3 bg-white/[0.015]">
          <div className="flex items-center gap-2.5">
            <div className="h-7 w-7 rounded-md bg-white/[0.04] border border-white/[0.08] flex items-center justify-center text-cyan-400">
              <Terminal className="w-3.5 h-3.5" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-white tracking-tight">
                {tx('Local CLI & Coding Agent Setup', '本地 CLI 与编程 Agent 配置')}
              </h2>
              <p className="text-xs text-slate-500">
                {tx(
                  'Install the CLI, authenticate your terminal, and register the built-in ',
                  '安装 CLI、完成终端登录认证，并注册内置的 ',
                )}
                <code className="font-mono text-slate-300">exorig mcp</code>
                {tx(' server', ' 服务')}
              </p>
            </div>
          </div>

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
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-white/[0.09] bg-white/[0.03] hover:bg-white/[0.06] text-slate-200 hover:text-white text-xs font-medium transition cursor-pointer"
          >
            <BookOpen className="w-3.5 h-3.5 text-cyan-400" />
            {tx('View Full Docs & CLI', '查看完整文档与 CLI')}
          </button>
        </div>

        <div className="p-4 space-y-3 text-xs">
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-slate-300 font-medium">
                {tx('1. Install CLI & Agent Skill (macOS / Linux)', '1. 安装 CLI 与 Agent Skill（macOS / Linux）')}
              </span>
              <button
                type="button"
                onClick={() => void handleCopy('curl -fsSL https://app.exorig.dev/install.sh | sh', 'install-snippet')}
                className="inline-flex items-center gap-1 text-[11px] font-mono text-cyan-400 hover:text-cyan-300 cursor-pointer"
              >
                {copiedKey === 'install-snippet' ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                {copiedKey === 'install-snippet' ? tx('Copied', '已复制') : tx('Copy', '复制')}
              </button>
            </div>
            <pre className="exorig-well rounded-md px-3.5 py-2.5 font-mono text-xs text-cyan-200 overflow-x-auto">
              curl -fsSL https://app.exorig.dev/install.sh | sh
            </pre>
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-slate-300 font-medium">
                {tx('2. Authenticate CLI (Browser Device Approval)', '2. 登录认证 CLI（浏览器设备授权）')}
              </span>
              <button
                type="button"
                onClick={() => void handleCopy(cliLoginSnippet, 'cli-snippet')}
                className="inline-flex items-center gap-1 text-[11px] font-mono text-cyan-400 hover:text-cyan-300 cursor-pointer"
              >
                {copiedKey === 'cli-snippet' ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                {copiedKey === 'cli-snippet' ? tx('Copied', '已复制') : tx('Copy', '复制')}
              </button>
            </div>
            <pre className="exorig-well rounded-md px-3.5 py-2.5 font-mono text-xs text-cyan-200 overflow-x-auto">
              {cliLoginSnippet}
            </pre>
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-slate-300 font-medium">
                {tx('3. Register ExoRig MCP Server with Coding Agents', '3. 在编程 Agent 中注册 ExoRig MCP 服务')}
              </span>
              <button
                type="button"
                onClick={() => void handleCopy('claude mcp add exorig -- exorig mcp', 'mcp-snippet')}
                className="inline-flex items-center gap-1 text-[11px] font-mono text-cyan-400 hover:text-cyan-300 cursor-pointer"
              >
                {copiedKey === 'mcp-snippet' ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                {copiedKey === 'mcp-snippet' ? tx('Copied', '已复制') : tx('Copy', '复制')}
              </button>
            </div>
            <pre className="exorig-well rounded-md px-3.5 py-2.5 font-mono text-xs text-emerald-200 overflow-x-auto">
              {tx(
                'claude mcp add exorig -- exorig mcp\n# Or configure stdio command "exorig mcp" in Codex / Antigravity',
                'claude mcp add exorig -- exorig mcp\n# 或在 Codex / Antigravity 中配置 stdio 命令 "exorig mcp"',
              )}
            </pre>
          </div>
        </div>
      </section>
    </div>
  );
};
