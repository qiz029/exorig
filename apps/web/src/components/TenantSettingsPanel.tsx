import React, { useEffect, useState } from 'react';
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
  defaultLabelPlaceholder: string;
  apiKeyPlaceholder: string;
  oauthPlaceholder: string;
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
    defaultLabelPlaceholder: 'Claude Max #1',
    apiKeyPlaceholder: 'sk-ant-api03-...',
    oauthPlaceholder: 'Paste token from `claude setup-token`',
    setupCommand: 'claude setup-token',
    supportsBundle: false,
    supportsOAuthToken: true,
  },
  {
    provider: 'openai',
    agentName: 'Codex',
    cliAlias: 'codex',
    subtitle: 'OpenAI subscriptions (auth.json) & API keys',
    defaultLabelPlaceholder: 'Codex Pro #1',
    apiKeyPlaceholder: 'sk-proj-...',
    oauthPlaceholder: 'Paste auth.json contents or upload file below',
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
    defaultLabelPlaceholder: 'Antigravity Main',
    apiKeyPlaceholder: 'AIza...',
    oauthPlaceholder: 'Paste OAuth token or upload oauth_creds.json',
    bundleFileHint: '~/.gemini/oauth_creds.json',
    supportsBundle: true,
    supportsOAuthToken: true,
  },
];

export const TenantSettingsPanel: React.FC<TenantSettingsPanelProps> = ({
  tenant,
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
        ? section?.defaultLabelPlaceholder ?? 'Primary Account'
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
      setErrorMsg('Please enter an account label.');
      return;
    }

    const mode = resolveAuthMode(addingProvider);
    const rawSecret = secretDraft.trim();
    const rawBundle = bundleDraft.trim();

    if (mode === 'auth_bundle') {
      if (!rawBundle) {
        setErrorMsg('Please upload or paste the credentials JSON file.');
        return;
      }
      try {
        JSON.parse(rawBundle);
      } catch {
        setErrorMsg('Uploaded credentials bundle is not valid JSON.');
        return;
      }
    } else if (!rawSecret) {
      setErrorMsg(mode === 'api_key' ? 'Please enter an API key.' : 'Please paste your OAuth token.');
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
      setStatusMsg(`Saved "${label}" in encrypted workspace vault. Plaintext is never stored in browser or echoed back.`);
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save account credential');
    } finally {
      setSavingCred(false);
    }
  };

  const handleSetDefault = async (credentialId: string) => {
    setBusyCredId(credentialId);
    setErrorMsg(null);
    try {
      await onSetDefaultCredential(credentialId);
      setStatusMsg('Updated default account.');
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to set default account');
    } finally {
      setBusyCredId(null);
    }
  };

  const handleDeleteCred = async (credentialId: string, label: string) => {
    setBusyCredId(credentialId);
    setErrorMsg(null);
    try {
      await onDeleteCredential(credentialId);
      setStatusMsg(`Removed "${label}" from workspace vault.`);
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to remove account');
    } finally {
      setBusyCredId(null);
    }
  };

  const handleSaveQuota = async (e: React.FormEvent) => {
    e.preventDefault();
    const budgetCheck = validateIntegerDraft(budgetCapDraft, 'Monthly USD Hard Cap', 25, 5000);
    if (!budgetCheck.ok) {
      setErrorMsg(budgetCheck.error);
      return;
    }
    const workersCheck = validateIntegerDraft(maxWorkersDraft, 'Max Concurrent Machines', 1, 100);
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
        `Saved workspace limits: $${budgetCheck.value}/mo cap, max ${workersCheck.value} concurrent machines.`,
      );
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to update workspace limits');
    } finally {
      setSavingQuota(false);
    }
  };

  const handleCreateInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    const budgetCheck = validateIntegerDraft(inviteBudgetDraft, 'Invite Monthly Budget', 25, 2000);
    if (!budgetCheck.ok) {
      setErrorMsg(budgetCheck.error);
      return;
    }
    const workersCheck = validateIntegerDraft(inviteMaxWorkersDraft, 'Invite Max Machines', 1, 100);
    if (!workersCheck.ok) {
      setErrorMsg(workersCheck.error);
      return;
    }
    const hoursCheck = validateIntegerDraft(inviteExpiresHoursDraft, 'Invite Expiry (hours)', 1, 720);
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
      setStatusMsg(`Generated single-use invite code ${created.code}.`);
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to generate invite code');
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
      setErrorMsg('Clipboard write blocked by browser permissions.');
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
              <h2 className="text-sm font-semibold text-white tracking-tight">AI Accounts &amp; Credentials Vault</h2>
              <p className="text-xs text-slate-500">
                Connect multiple subscriptions or API keys per agent · ExoRig load-balances across accounts automatically
              </p>
            </div>
          </div>
          <span className="inline-flex items-center gap-1 text-[10px] font-mono px-2 py-0.5 rounded bg-emerald-500/10 text-emerald-300 border border-emerald-500/25">
            <ShieldCheck className="w-3 h-3" />
            Zero-Echo Encrypted Vault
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
                        {list.length} {list.length === 1 ? 'account' : 'accounts'}
                      </span>
                    </div>
                    <p className="text-[11px] text-slate-500">{sec.subtitle}</p>
                  </div>

                  <button
                    type="button"
                    onClick={() => (isAdding ? closeAddDrawer() : openAddDrawer(sec.provider))}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-white/[0.04] hover:bg-white/[0.08] border border-white/[0.1] text-slate-200 text-xs font-medium transition cursor-pointer"
                  >
                    {isAdding ? <X className="w-3.5 h-3.5" /> : <Plus className="w-3.5 h-3.5 text-cyan-400" />}
                    {isAdding ? 'Close' : 'Add Account'}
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
                        <span className="text-slate-300 font-medium">Account Label</span>
                        <input
                          required
                          value={accountLabel}
                          onChange={(e) => setAccountLabel(e.target.value)}
                          placeholder={sec.defaultLabelPlaceholder}
                          className="w-full px-3 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] text-slate-100 focus:outline-none focus:border-cyan-400/70 focus:ring-1 focus:ring-cyan-400/30"
                        />
                      </label>

                      <div className="space-y-1.5">
                        <span className="text-slate-300 font-medium block">Authentication Type</span>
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
                            Subscription (OAuth)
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
                            API Key
                          </button>
                        </div>
                      </div>
                    </div>

                    {authTab === 'subscription' ? (
                      <div className="space-y-3">
                        {/* One-click CLI helper */}
                        <div className="exorig-well rounded-md p-3 space-y-2">
                          <div className="text-[11px] font-medium text-slate-300">
                            Quick connect from your laptop terminal:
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
                                Copy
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
                              Copy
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
                              OAuth Token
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
                              Credentials JSON File
                            </button>
                          </div>
                        )}

                        {resolveAuthMode(sec.provider) === 'auth_bundle' ? (
                          <div className="space-y-2">
                            <div className="flex flex-wrap items-center gap-2">
                              <label className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-white/[0.1] bg-white/[0.03] hover:bg-white/[0.06] text-slate-200 cursor-pointer">
                                <Upload className="w-3.5 h-3.5 text-cyan-400" />
                                <span>Upload {sec.bundleFileHint ?? 'credentials JSON'}</span>
                                <input
                                  type="file"
                                  accept=".json,application/json"
                                  className="hidden"
                                  onChange={(e) => handleFileUpload(e.target.files?.[0])}
                                />
                              </label>
                              {bundleFileName && (
                                <span className="text-[11px] font-mono text-emerald-300">
                                  Loaded: {bundleFileName}
                                </span>
                              )}
                            </div>
                            <textarea
                              rows={3}
                              value={bundleDraft}
                              onChange={(e) => setBundleDraft(e.target.value)}
                              placeholder={`Or paste JSON contents from ${sec.bundleFileHint ?? 'credentials file'}`}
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
                            placeholder={sec.oauthPlaceholder}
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
                        Set as default account for {sec.agentName}
                      </label>

                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={closeAddDrawer}
                          className="px-3 py-1.5 rounded-md border border-white/[0.09] bg-white/[0.03] hover:bg-white/[0.06] text-slate-300 cursor-pointer"
                        >
                          Cancel
                        </button>
                        <button
                          type="submit"
                          disabled={savingCred}
                          className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-md bg-cyan-400 hover:bg-cyan-300 disabled:opacity-40 text-slate-950 font-medium cursor-pointer"
                        >
                          <Save className="w-3.5 h-3.5" />
                          {savingCred ? 'Saving...' : 'Save Account'}
                        </button>
                      </div>
                    </div>
                  </form>
                )}

                {/* Saved Accounts List */}
                <div className="p-3 space-y-2">
                  {list.length === 0 ? (
                    <div className="px-3 py-4 text-center text-xs text-slate-500">
                      No {sec.agentName} accounts connected yet. Click <span className="text-slate-300">Add Account</span>{' '}
                      above to connect a subscription or API key.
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
                                {isSub ? 'Subscription' : 'API Key'}
                              </span>
                              {cred.is_default && (
                                <span className="inline-flex items-center gap-1 text-[10px] font-mono px-1.5 py-0.5 rounded bg-emerald-500/12 text-emerald-300 border border-emerald-500/25">
                                  <Star className="w-2.5 h-2.5 fill-current" />
                                  Default
                                </span>
                              )}
                              <span className="inline-flex items-center gap-1 text-[11px] font-mono tabular-nums text-slate-300">
                                <Lock className="w-3 h-3 text-slate-500" />
                                ••••{cred.last4 ?? '****'}
                              </span>
                            </div>
                            <div className="text-[11px] font-mono tabular-nums text-slate-500 flex items-center gap-2">
                              <span>{cred.active_workers ?? 0} active agents</span>
                              <span>·</span>
                              <span>updated {cred.updated_at}</span>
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
                                Set Default
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleDeleteCred(cred.credential_id, cred.label)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-white/[0.08] bg-white/[0.02] hover:bg-rose-500/[0.1] hover:border-rose-500/35 text-[11px] text-slate-400 hover:text-rose-300 disabled:opacity-40 cursor-pointer"
                            >
                              <Trash2 className="w-3 h-3" />
                              Remove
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
      <section className="exorig-panel rounded-lg overflow-hidden">
        <div className="px-5 py-3.5 border-b border-white/[0.07] flex flex-wrap items-center justify-between gap-3 bg-white/[0.015]">
          <div className="flex items-center gap-2.5">
            <div className="h-7 w-7 rounded-md bg-white/[0.04] border border-white/[0.08] flex items-center justify-center text-cyan-400">
              <Sliders className="w-3.5 h-3.5" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-white tracking-tight">Workspace Spend Cap &amp; Machine Limits</h2>
              <p className="text-xs text-slate-500">
                Workspace <span className="font-mono text-cyan-400">{tenant.name || tenant.tenant_id}</span>
              </p>
            </div>
          </div>
          <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-white/[0.04] border border-white/[0.08] text-slate-300">
            role: {isAdmin ? 'admin' : tenant.role ?? 'member'}
          </span>
        </div>

        <form onSubmit={(e) => void handleSaveQuota(e)} className="p-5 grid grid-cols-1 md:grid-cols-3 gap-4 items-end">
          <label className="space-y-1.5 text-xs">
            <span className="text-slate-300 font-medium">Monthly USD Hard Cap</span>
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
            <span className="text-slate-300 font-medium">Max Concurrent Machines</span>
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
              {savingQuota ? 'Saving...' : 'Save Limits'}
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
              <h2 className="text-sm font-semibold text-white tracking-tight">Friend &amp; Teammate Invites</h2>
              <p className="text-xs text-slate-500">
                Mint single-use invite codes with their own isolated monthly spend cap
              </p>
            </div>
          </div>
          {!isAdmin && (
            <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-amber-500/10 border border-amber-500/25 text-amber-300">
              Admin only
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
                <span className="text-slate-300">Monthly Budget ($)</span>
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
                <span className="text-slate-300">Max Machines</span>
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
                <span className="text-slate-300">Expires In (hours)</span>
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
                {creatingInvite ? 'Generating...' : 'Generate Invite'}
              </button>
            </form>
          ) : (
            <p className="text-xs text-slate-400">
              Only workspace administrators can generate invite codes.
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
                      ${inv.budget_usd_monthly}/mo · max {inv.max_concurrent_machines} machines · expires{' '}
                      {inv.expires_at || '72h'}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        const agentPrompt = [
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
                          Prompt Copied
                        </>
                      ) : (
                        <>
                          <Copy className="w-3.5 h-3.5" />
                          Copy Agent Setup Prompt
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
                          Copied
                        </>
                      ) : (
                        <>
                          <Copy className="w-3.5 h-3.5" />
                          Copy Code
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
              <h2 className="text-sm font-semibold text-white tracking-tight">Local CLI &amp; Coding Agent Setup</h2>
              <p className="text-xs text-slate-500">
                Install the CLI, authenticate your terminal, and register the built-in <code className="font-mono text-slate-300">exorig mcp</code> server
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
            View Full Docs &amp; CLI
          </button>
        </div>

        <div className="p-4 space-y-3 text-xs">
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-slate-300 font-medium">1. Install CLI &amp; Agent Skill (macOS / Linux)</span>
              <button
                type="button"
                onClick={() => void handleCopy('curl -fsSL https://app.exorig.dev/install.sh | sh', 'install-snippet')}
                className="inline-flex items-center gap-1 text-[11px] font-mono text-cyan-400 hover:text-cyan-300 cursor-pointer"
              >
                {copiedKey === 'install-snippet' ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                {copiedKey === 'install-snippet' ? 'Copied' : 'Copy'}
              </button>
            </div>
            <pre className="exorig-well rounded-md px-3.5 py-2.5 font-mono text-xs text-cyan-200 overflow-x-auto">
              curl -fsSL https://app.exorig.dev/install.sh | sh
            </pre>
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-slate-300 font-medium">2. Authenticate CLI (Browser Device Approval)</span>
              <button
                type="button"
                onClick={() => void handleCopy(cliLoginSnippet, 'cli-snippet')}
                className="inline-flex items-center gap-1 text-[11px] font-mono text-cyan-400 hover:text-cyan-300 cursor-pointer"
              >
                {copiedKey === 'cli-snippet' ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                {copiedKey === 'cli-snippet' ? 'Copied' : 'Copy'}
              </button>
            </div>
            <pre className="exorig-well rounded-md px-3.5 py-2.5 font-mono text-xs text-cyan-200 overflow-x-auto">
              {cliLoginSnippet}
            </pre>
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-slate-300 font-medium">3. Register ExoRig MCP Server with Coding Agents</span>
              <button
                type="button"
                onClick={() => void handleCopy('claude mcp add exorig -- exorig mcp', 'mcp-snippet')}
                className="inline-flex items-center gap-1 text-[11px] font-mono text-cyan-400 hover:text-cyan-300 cursor-pointer"
              >
                {copiedKey === 'mcp-snippet' ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                {copiedKey === 'mcp-snippet' ? 'Copied' : 'Copy'}
              </button>
            </div>
            <pre className="exorig-well rounded-md px-3.5 py-2.5 font-mono text-xs text-emerald-200 overflow-x-auto">
              {`claude mcp add exorig -- exorig mcp\n# Or configure stdio command "exorig mcp" in Codex / Antigravity`}
            </pre>
          </div>
        </div>
      </section>
    </div>
  );
};
