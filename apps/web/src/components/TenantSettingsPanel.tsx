import React, { useEffect, useState } from 'react';
import {
  Check,
  Copy,
  KeyRound,
  Lock,
  Plus,
  Save,
  ShieldCheck,
  Sliders,
  Terminal,
  Trash2,
  UserPlus,
} from 'lucide-react';
import type { ByokProvider, ByokProviderStatus, TenantInvite, TenantProfile } from '../types/exorig';

interface TenantSettingsPanelProps {
  tenant: TenantProfile;
  isAdmin: boolean;
  invites: TenantInvite[];
  byokProviders: ByokProviderStatus[];
  cliLoginSnippet: string;
  onUpdateTenant: (patch: { budget_usd_monthly: number; max_concurrent_machines: number }) => Promise<void>;
  onCreateInvite: (input: {
    budget_usd_monthly: number;
    max_concurrent_machines: number;
    expires_in_hours: number;
  }) => Promise<TenantInvite>;
  onSetByok: (provider: ByokProvider, apiKey: string) => Promise<void>;
  onDeleteByok: (provider: ByokProvider) => Promise<void>;
}

const PROVIDER_META: Array<{
  id: ByokProvider;
  label: string;
  agentLabel: string;
  placeholder: string;
  envHint: string;
}> = [
  {
    id: 'anthropic',
    label: 'Anthropic',
    agentLabel: 'Claude Code',
    placeholder: 'sk-ant-api03-...',
    envHint: 'ANTHROPIC_API_KEY',
  },
  {
    id: 'openai',
    label: 'OpenAI',
    agentLabel: 'Codex',
    placeholder: 'sk-proj-...',
    envHint: 'OPENAI_API_KEY',
  },
  {
    id: 'google',
    label: 'Google AI',
    agentLabel: 'Antigravity',
    placeholder: 'AIza...',
    envHint: 'GEMINI_API_KEY',
  },
];

export const TenantSettingsPanel: React.FC<TenantSettingsPanelProps> = ({
  tenant,
  isAdmin,
  invites,
  byokProviders,
  cliLoginSnippet,
  onUpdateTenant,
  onCreateInvite,
  onSetByok,
  onDeleteByok,
}) => {
  const [budgetCap, setBudgetCap] = useState<number>(tenant.budget_usd_monthly);
  const [maxWorkers, setMaxWorkers] = useState<number>(tenant.max_concurrent_machines);
  const [savingQuota, setSavingQuota] = useState(false);

  const [inviteBudget, setInviteBudget] = useState<number>(150);
  const [inviteMaxWorkers, setInviteMaxWorkers] = useState<number>(4);
  const [inviteExpiresHours, setInviteExpiresHours] = useState<number>(72);
  const [creatingInvite, setCreatingInvite] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const [keyDrafts, setKeyDrafts] = useState<Record<ByokProvider, string>>({
    anthropic: '',
    openai: '',
    google: '',
  });
  const [busyProvider, setBusyProvider] = useState<ByokProvider | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    setBudgetCap(tenant.budget_usd_monthly);
    setMaxWorkers(tenant.max_concurrent_machines);
  }, [tenant.budget_usd_monthly, tenant.max_concurrent_machines]);

  const handleSaveQuota = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingQuota(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      await onUpdateTenant({
        budget_usd_monthly: budgetCap,
        max_concurrent_machines: maxWorkers,
      });
      setStatusMsg(`Saved workspace limits: $${budgetCap}/mo cap, max ${maxWorkers} concurrent machines.`);
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to update workspace limits');
    } finally {
      setSavingQuota(false);
    }
  };

  const handleCreateInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreatingInvite(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const created = await onCreateInvite({
        budget_usd_monthly: inviteBudget,
        max_concurrent_machines: inviteMaxWorkers,
        expires_in_hours: inviteExpiresHours,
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

  const handleSaveByok = async (provider: ByokProvider) => {
    const raw = keyDrafts[provider].trim();
    if (!raw) return;
    setBusyProvider(provider);
    setErrorMsg(null);
    setStatusMsg(null);
    // Clear plaintext draft immediately before awaiting network response
    setKeyDrafts((prev) => ({ ...prev, [provider]: '' }));
    try {
      await onSetByok(provider, raw);
      setStatusMsg(`Stored ${provider} API key in encrypted workspace vault (masked status updated).`);
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : `Failed to store ${provider} key`);
    } finally {
      setBusyProvider(null);
    }
  };

  const handleDeleteByok = async (provider: ByokProvider) => {
    setBusyProvider(provider);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      await onDeleteByok(provider);
      setStatusMsg(`Removed ${provider} API key from workspace vault.`);
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : `Failed to delete ${provider} key`);
    } finally {
      setBusyProvider(null);
    }
  };

  const findProviderStatus = (provider: ByokProvider): ByokProviderStatus => {
    return byokProviders.find((p) => p.provider === provider) ?? { provider, configured: false };
  };

  return (
    <div className="space-y-5">
      {statusMsg && (
        <div className="rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-4 py-2.5 text-xs font-mono text-emerald-200">
          {statusMsg}
        </div>
      )}
      {errorMsg && (
        <div className="rounded-lg border border-rose-500/35 bg-rose-500/10 px-4 py-2.5 text-xs text-rose-200">
          {errorMsg}
        </div>
      )}

      {/* 1. AI API Keys (BYOK Vault) */}
      <section className="rounded-xl border border-slate-800/90 bg-[#0e121b] overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-800/80 flex flex-wrap items-center justify-between gap-3 bg-[#111622]">
          <div className="flex items-center gap-2.5">
            <div className="h-8 w-8 rounded-lg bg-emerald-500/10 border border-emerald-500/25 flex items-center justify-center text-emerald-400">
              <KeyRound className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-white tracking-tight">AI API Keys (BYOK Vault)</h2>
              <p className="text-xs text-slate-400">
                Encrypted per workspace · Keys are injected directly into your agents and never echoed back
              </p>
            </div>
          </div>
          <span className="inline-flex items-center gap-1 text-[11px] font-mono px-2.5 py-1 rounded-full bg-emerald-500/10 text-emerald-300 border border-emerald-500/30">
            <ShieldCheck className="w-3.5 h-3.5" />
            Zero-Echo Vault
          </span>
        </div>

        <div className="p-4 grid grid-cols-1 lg:grid-cols-3 gap-4">
          {PROVIDER_META.map((meta) => {
            const st = findProviderStatus(meta.id);
            const busy = busyProvider === meta.id;
            return (
              <div
                key={meta.id}
                className="rounded-xl border border-slate-800/90 bg-[#0a0d14] p-4 flex flex-col justify-between gap-3.5"
              >
                <div className="space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="text-sm font-semibold text-white">{meta.label}</div>
                      <div className="text-[11px] font-mono text-slate-400">
                        {meta.agentLabel} · {meta.envHint}
                      </div>
                    </div>
                    {st.configured ? (
                      <span className="inline-flex items-center gap-1 text-[11px] font-mono px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                        <Lock className="w-3 h-3" />
                        ••••{st.last4 ?? '****'}
                      </span>
                    ) : (
                      <span className="text-[11px] font-mono px-2 py-0.5 rounded-full bg-slate-800 text-slate-400 border border-slate-700">
                        not set
                      </span>
                    )}
                  </div>

                  {st.configured && st.updated_at && (
                    <div className="text-[10px] font-mono text-slate-500">Updated: {st.updated_at}</div>
                  )}
                </div>

                <div className="space-y-2">
                  <input
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    aria-label={`${meta.label} API key`}
                    value={keyDrafts[meta.id]}
                    onChange={(e) => setKeyDrafts((prev) => ({ ...prev, [meta.id]: e.target.value }))}
                    placeholder={st.configured ? `Rotate key (${meta.placeholder})` : meta.placeholder}
                    className="w-full px-3 py-2 rounded-lg bg-[#090b10] border border-slate-700 font-mono text-xs text-slate-100 placeholder:text-slate-600 focus:outline-none focus:border-cyan-500"
                  />

                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={busy || !keyDrafts[meta.id].trim()}
                      onClick={() => void handleSaveByok(meta.id)}
                      className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-cyan-500 hover:bg-cyan-400 disabled:opacity-40 text-slate-950 font-semibold text-xs transition cursor-pointer"
                    >
                      <Save className="w-3.5 h-3.5" />
                      {st.configured ? 'Rotate Key' : 'Save Key'}
                    </button>

                    {st.configured && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleDeleteByok(meta.id)}
                        title={`Delete ${meta.label} key`}
                        className="inline-flex items-center justify-center p-1.5 rounded-lg border border-rose-500/40 bg-rose-500/10 hover:bg-rose-500/20 text-rose-300 disabled:opacity-40 transition cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* 2. Workspace Spend Cap & Concurrency Limits */}
      <section className="rounded-xl border border-slate-800/90 bg-[#0e121b] overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-800/80 flex flex-wrap items-center justify-between gap-3 bg-[#111622]">
          <div className="flex items-center gap-2.5">
            <div className="h-8 w-8 rounded-lg bg-cyan-500/10 border border-cyan-500/25 flex items-center justify-center text-cyan-400">
              <Sliders className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-white tracking-tight">Workspace Spend Cap &amp; Machine Limits</h2>
              <p className="text-xs text-slate-400">
                Workspace <span className="font-mono text-cyan-300">{tenant.name || tenant.tenant_id}</span>
              </p>
            </div>
          </div>
          <span className="text-[11px] font-mono px-2.5 py-0.5 rounded-full bg-slate-800 border border-slate-700 text-slate-300">
            role: {isAdmin ? 'admin' : tenant.role ?? 'member'}
          </span>
        </div>

        <form onSubmit={(e) => void handleSaveQuota(e)} className="p-5 grid grid-cols-1 md:grid-cols-3 gap-4 items-end">
          <label className="space-y-1.5 text-xs">
            <span className="text-slate-300 font-medium">Monthly USD Hard Cap</span>
            <input
              type="number"
              min={25}
              max={5000}
              step={5}
              disabled={!isAdmin || savingQuota}
              value={budgetCap}
              onChange={(e) => setBudgetCap(Number(e.target.value))}
              className="w-full px-3 py-2 rounded-lg bg-[#090b10] border border-slate-700 font-mono text-sm text-white disabled:opacity-50 focus:outline-none focus:border-cyan-500"
            />
          </label>

          <label className="space-y-1.5 text-xs">
            <span className="text-slate-300 font-medium">Max Concurrent Machines</span>
            <input
              type="number"
              min={1}
              max={32}
              disabled={!isAdmin || savingQuota}
              value={maxWorkers}
              onChange={(e) => setMaxWorkers(Number(e.target.value))}
              className="w-full px-3 py-2 rounded-lg bg-[#090b10] border border-slate-700 font-mono text-sm text-white disabled:opacity-50 focus:outline-none focus:border-cyan-500"
            />
          </label>

          <div className="flex items-center justify-end">
            <button
              type="submit"
              disabled={!isAdmin || savingQuota}
              className="w-full md:w-auto inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-lg bg-cyan-500 hover:bg-cyan-400 disabled:opacity-40 text-slate-950 font-semibold text-xs transition cursor-pointer"
            >
              <Save className="w-3.5 h-3.5" />
              {savingQuota ? 'Saving...' : 'Save Limits'}
            </button>
          </div>
        </form>
      </section>

      {/* 3. Friend Invites (Admin Only) */}
      <section className="rounded-xl border border-slate-800/90 bg-[#0e121b] overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-800/80 flex flex-wrap items-center justify-between gap-3 bg-[#111622]">
          <div className="flex items-center gap-2.5">
            <div className="h-8 w-8 rounded-lg bg-violet-500/10 border border-violet-500/25 flex items-center justify-center text-violet-400">
              <UserPlus className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-white tracking-tight">Friend &amp; Teammate Invites</h2>
              <p className="text-xs text-slate-400">
                Mint single-use invite codes with their own isolated monthly spend cap
              </p>
            </div>
          </div>
          {!isAdmin && (
            <span className="text-[11px] font-mono px-2.5 py-0.5 rounded bg-amber-500/10 border border-amber-500/30 text-amber-300">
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
                  type="number"
                  min={25}
                  max={2000}
                  value={inviteBudget}
                  onChange={(e) => setInviteBudget(Number(e.target.value))}
                  className="w-full px-3 py-2 rounded-lg bg-[#090b10] border border-slate-700 font-mono text-xs text-white"
                />
              </label>

              <label className="space-y-1 text-xs">
                <span className="text-slate-300">Max Machines</span>
                <input
                  type="number"
                  min={1}
                  max={16}
                  value={inviteMaxWorkers}
                  onChange={(e) => setInviteMaxWorkers(Number(e.target.value))}
                  className="w-full px-3 py-2 rounded-lg bg-[#090b10] border border-slate-700 font-mono text-xs text-white"
                />
              </label>

              <label className="space-y-1 text-xs">
                <span className="text-slate-300">Expires In (hours)</span>
                <input
                  type="number"
                  min={1}
                  max={720}
                  value={inviteExpiresHours}
                  onChange={(e) => setInviteExpiresHours(Number(e.target.value))}
                  className="w-full px-3 py-2 rounded-lg bg-[#090b10] border border-slate-700 font-mono text-xs text-white"
                />
              </label>

              <button
                type="submit"
                disabled={creatingInvite}
                className="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-lg bg-violet-500 hover:bg-violet-400 disabled:opacity-40 text-slate-950 font-semibold text-xs transition cursor-pointer"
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
                  className="rounded-lg border border-slate-800 bg-[#0a0d14] px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-3"
                >
                  <div className="space-y-0.5">
                    <div className="font-mono text-sm font-semibold text-cyan-300 tracking-wider">{inv.code}</div>
                    <div className="text-[11px] font-mono text-slate-400">
                      ${inv.budget_usd_monthly}/mo · max {inv.max_concurrent_machines} machines · expires{' '}
                      {inv.expires_at || '72h'}
                    </div>
                  </div>

                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void handleCopy(inv.code, `code:${inv.code}`)}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-700 bg-slate-900 hover:bg-slate-800 text-xs font-mono text-slate-200 transition cursor-pointer"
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

      {/* 4. Local CLI Setup Snippet */}
      <section className="rounded-xl border border-slate-800/90 bg-[#0e121b] overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-800/80 flex items-center justify-between bg-[#111622]">
          <div className="flex items-center gap-2.5">
            <div className="h-8 w-8 rounded-lg bg-slate-800 border border-slate-700 flex items-center justify-center text-cyan-400">
              <Terminal className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-white tracking-tight">Local CLI Setup</h2>
              <p className="text-xs text-slate-400">Authenticate your terminal with the same ExoRig account</p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => void handleCopy(cliLoginSnippet, 'cli-snippet')}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-700 bg-slate-900 hover:bg-slate-800 text-xs font-mono text-slate-200 transition cursor-pointer"
          >
            {copiedKey === 'cli-snippet' ? (
              <>
                <Check className="w-3.5 h-3.5 text-emerald-400" />
                Copied
              </>
            ) : (
              <>
                <Copy className="w-3.5 h-3.5" />
                Copy Command
              </>
            )}
          </button>
        </div>

        <div className="p-4">
          <pre className="rounded-lg bg-[#090b10] border border-slate-800 px-3.5 py-3 font-mono text-xs text-cyan-200 overflow-x-auto">
            {cliLoginSnippet}
          </pre>
        </div>
      </section>
    </div>
  );
};
