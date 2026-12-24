import React, { useMemo, useState } from 'react';
import {
  Activity,
  Bot,
  Check,
  CheckCircle2,
  Circle,
  Code2,
  FileDiff,
  Loader2,
  PauseCircle,
  Send,
  ShieldQuestion,
  Sparkles,
  TerminalSquare,
  Wrench,
  X,
} from 'lucide-react';
import type { ActivityEvent, AgentType, ApprovalRequest, WorkerRecord } from '../types/exorig';

interface AcpStreamPanelProps {
  events: ActivityEvent[];
  approvals: ApprovalRequest[];
  workers: WorkerRecord[];
  selectedAgent: AgentType;
  onSelectAgent: (agent: AgentType) => void;
  onSendPrompt: (workerId: string, agent: AgentType, prompt: string) => void;
  onResolveApproval: (requestId: string, decision: 'approved' | 'rejected') => void;
  disabled?: boolean;
}

const AGENT_OPTIONS: Array<{ id: AgentType; label: string }> = [
  { id: 'claude-code', label: 'Claude Code' },
  { id: 'codex', label: 'Codex' },
  { id: 'antigravity', label: 'Antigravity' },
];

export const AcpStreamPanel: React.FC<AcpStreamPanelProps> = ({
  events,
  approvals,
  workers,
  selectedAgent,
  onSelectAgent,
  onSendPrompt,
  onResolveApproval,
  disabled,
}) => {
  const [prompt, setPrompt] = useState('');
  const [workerFilter, setWorkerFilter] = useState<string>('all');
  const [targetWorkerId, setTargetWorkerId] = useState<string>(workers[0]?.worker_id ?? '');

  const filteredEvents = useMemo(() => {
    if (workerFilter === 'all') return events;
    return events.filter((e) => e.worker_id === workerFilter);
  }, [events, workerFilter]);

  const pendingApprovals = useMemo(
    () => approvals.filter((a) => a.status === 'pending'),
    [approvals],
  );

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = prompt.trim();
    if (!cleaned || disabled) return;
    const resolvedTarget =
      workers.find((w) => w.worker_id === targetWorkerId)?.worker_id ??
      workers[0]?.worker_id ??
      'coordinator';
    onSendPrompt(resolvedTarget, selectedAgent, cleaned);
    setPrompt('');
  };

  const agentColor = (agent: AgentType): string => {
    switch (agent) {
      case 'claude-code':
        return 'text-amber-300 bg-amber-500/10 border-amber-500/30';
      case 'codex':
        return 'text-emerald-300 bg-emerald-500/10 border-emerald-500/30';
      case 'antigravity':
        return 'text-cyan-300 bg-cyan-500/10 border-cyan-500/30';
    }
  };

  return (
    <section className="exorig-panel rounded-lg flex flex-col overflow-hidden">
      {/* Header */}
      <div className="px-4 py-3.5 border-b border-white/[0.07] flex flex-wrap items-center justify-between gap-3 bg-white/[0.015]">
        <div className="flex items-center gap-2.5">
          <div className="h-7 w-7 rounded-md bg-white/[0.04] border border-white/[0.08] flex items-center justify-center text-cyan-400">
            <Activity className="w-3.5 h-3.5" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-semibold text-white tracking-tight">Coordinator &amp; Agent Activity</h2>
              {pendingApprovals.length > 0 && (
                <span className="inline-flex items-center gap-1 text-[10px] font-mono tabular-nums px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/30">
                  {pendingApprovals.length} awaiting approval
                </span>
              )}
            </div>
            <p className="text-xs text-slate-500">
              Live plans, tool runs, code diffs &amp; in-context approvals
            </p>
          </div>
        </div>

        {/* Agent Selector + Filter */}
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex exorig-well rounded-md p-0.5">
            {AGENT_OPTIONS.map((opt) => {
              const active = selectedAgent === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => onSelectAgent(opt.id)}
                  className={`px-2.5 py-1 rounded text-xs font-medium transition cursor-pointer ${
                    active
                      ? 'bg-white/[0.09] text-white'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>

          {workers.length > 0 && (
            <select
              aria-label="Filter stream by agent"
              value={workerFilter}
              onChange={(e) => setWorkerFilter(e.target.value)}
              className="text-xs font-mono bg-[#080A0F] border border-white/[0.1] rounded-md px-2.5 py-1 text-slate-300 focus:outline-none focus:border-cyan-400/70 focus:ring-1 focus:ring-cyan-400/30"
            >
              <option value="all">All Agents ({workers.length})</option>
              {workers.map((w) => (
                <option key={w.worker_id} value={w.worker_id}>
                  {w.name}
                </option>
              ))}
            </select>
          )}
        </div>
      </div>

      {/* Inline Approvals + Stream body */}
      <div className="p-4 space-y-3 max-h-[600px] overflow-y-auto bg-[#080A0F]/60">
        {/* Inline Approval Cards directly inside the activity stream */}
        {pendingApprovals.map((req) => (
          <div
            key={req.request_id}
            className="rounded-lg border border-amber-400/35 bg-amber-400/[0.04] p-4 space-y-3"
          >
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="flex items-start gap-2.5">
                <div className="h-7 w-7 rounded-md bg-amber-500/15 border border-amber-500/30 flex items-center justify-center text-amber-300 shrink-0 mt-0.5">
                  <ShieldQuestion className="w-4 h-4" />
                </div>
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs font-semibold text-white">{req.title}</span>
                    <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-200 border border-amber-500/30">
                      Approval Required
                    </span>
                  </div>
                  <div className="text-[11px] font-mono tabular-nums text-slate-400 mt-0.5">
                    {req.worker_name} ({req.agent}) · {req.requested_at}
                  </div>
                </div>
              </div>

              <span className="inline-flex items-center gap-1 text-[11px] font-mono tabular-nums px-2 py-0.5 rounded bg-emerald-500/10 border border-emerald-500/25 text-emerald-300">
                <PauseCircle className="w-3.5 h-3.5" />
                GPU Paused · Saving ${req.saved_hourly_usd.toFixed(2)}/h
              </span>
            </div>

            <p className="text-xs text-slate-300 leading-relaxed">{req.description}</p>

            <div className="exorig-well rounded-md px-3 py-2 font-mono text-[11px] text-cyan-200 overflow-x-auto">
              $ {req.command_preview}
            </div>

            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => onResolveApproval(req.request_id, 'rejected')}
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-md border border-rose-500/30 bg-rose-500/[0.08] hover:bg-rose-500/[0.16] text-rose-200 text-xs font-medium transition cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
                Reject
              </button>
              <button
                type="button"
                onClick={() => onResolveApproval(req.request_id, 'approved')}
                className="inline-flex items-center gap-1 px-3.5 py-1.5 rounded-md bg-cyan-400 hover:bg-cyan-300 text-slate-950 text-xs font-medium transition cursor-pointer"
              >
                <Check className="w-3.5 h-3.5" />
                Approve &amp; Resume
              </button>
            </div>
          </div>
        ))}

        {filteredEvents.length === 0 && pendingApprovals.length === 0 ? (
          <div className="rounded-lg border border-dashed border-white/[0.1] bg-[#080A0F]/60 p-8 text-center space-y-2">
            <Sparkles className="w-6 h-6 text-slate-500 mx-auto" />
            <div className="text-xs font-medium text-slate-300">No agent activity yet</div>
            <p className="text-xs text-slate-500 max-w-sm mx-auto">
              Launch an agent machine on the right or send a task below to start streaming plans, diffs, and approvals.
            </p>
          </div>
        ) : (
          filteredEvents.map((evt) => (
            <article
              key={evt.id}
              className="rounded-lg border border-white/[0.08] bg-[#0B0E14] p-3.5 space-y-2.5 hover:border-white/[0.14] transition"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  {evt.kind === 'plan' && <Sparkles className="w-3.5 h-3.5 text-cyan-400" />}
                  {evt.kind === 'tool_call' && <Wrench className="w-3.5 h-3.5 text-violet-400" />}
                  {evt.kind === 'diff' && <FileDiff className="w-3.5 h-3.5 text-emerald-400" />}
                  {evt.kind === 'message' && <Bot className="w-3.5 h-3.5 text-cyan-400" />}
                  {evt.kind === 'thought' && <Code2 className="w-3.5 h-3.5 text-slate-400" />}
                  {evt.kind === 'system' && <TerminalSquare className="w-3.5 h-3.5 text-amber-400" />}
                  <span className="text-xs font-semibold tracking-tight text-slate-100">{evt.title}</span>
                </div>

                <div className="flex items-center gap-1.5 text-[11px] font-mono tabular-nums">
                  <span className={`px-1.5 py-0.5 rounded border ${agentColor(evt.agent)}`}>{evt.agent}</span>
                  <span className="px-1.5 py-0.5 rounded bg-white/[0.04] border border-white/[0.07] text-slate-300">{evt.worker_name}</span>
                  <span className="text-slate-500">{evt.timestamp}</span>
                </div>
              </div>

              {evt.body && <p className="text-xs text-slate-300 leading-relaxed">{evt.body}</p>}

              {evt.plan_steps && (
                <ul className="space-y-1.5 pt-1">
                  {evt.plan_steps.map((step, idx) => (
                    <li key={idx} className="flex items-center gap-2 text-xs">
                      {step.status === 'done' && <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />}
                      {step.status === 'active' && (
                        <Loader2 className="w-3.5 h-3.5 text-cyan-400 animate-spin shrink-0" />
                      )}
                      {step.status === 'pending' && <Circle className="w-3.5 h-3.5 text-slate-600 shrink-0" />}
                      <span
                        className={
                          step.status === 'done'
                            ? 'text-slate-500 line-through'
                            : step.status === 'active'
                              ? 'text-cyan-100 font-medium'
                              : 'text-slate-400'
                        }
                      >
                        {step.label}
                      </span>
                    </li>
                  ))}
                </ul>
              )}

              {evt.tool_name && (
                <div className="exorig-well rounded-md p-2.5 font-mono text-[11px] space-y-1">
                  <div className="flex items-center justify-between">
                    <span className="text-violet-300">{evt.tool_name}</span>
                    <span className="px-1.5 py-0.5 rounded text-[10px] bg-emerald-500/12 text-emerald-300">
                      {evt.tool_status ?? 'completed'}
                    </span>
                  </div>
                  {evt.tool_args && (
                    <pre className="text-slate-400 overflow-x-auto">{JSON.stringify(evt.tool_args, null, 2)}</pre>
                  )}
                </div>
              )}

              {evt.diff_file && evt.diff_lines && (
                <div className="exorig-well rounded-md overflow-hidden font-mono text-[11px]">
                  <div className="px-2.5 py-1.5 bg-[#0E1218] border-b border-white/[0.06] text-slate-300 flex items-center justify-between">
                    <span>{evt.diff_file}</span>
                    <span className="text-[10px] text-slate-500">Patch preview</span>
                  </div>
                  <div className="p-2 space-y-0.5 overflow-x-auto">
                    {evt.diff_lines.map((line, i) => (
                      <div
                        key={i}
                        className={`px-2 py-0.5 rounded whitespace-pre ${
                          line.type === 'add'
                            ? 'bg-emerald-500/12 text-emerald-300'
                            : line.type === 'remove'
                              ? 'bg-rose-500/12 text-rose-300'
                              : 'text-slate-400'
                        }`}
                      >
                        {line.type === 'add' ? '+ ' : line.type === 'remove' ? '- ' : '  '}
                        {line.content}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </article>
          ))
        )}
      </div>

      {/* Prompt composer */}
      <form onSubmit={handleSubmit} className="p-3.5 border-t border-white/[0.07] bg-white/[0.015] space-y-2">
        {workers.length > 0 && (
          <div className="flex items-center gap-2 text-[11px] font-mono text-slate-400">
            <span>Target:</span>
            <select
              aria-label="Target agent for prompt"
              value={targetWorkerId || workers[0]?.worker_id}
              onChange={(e) => setTargetWorkerId(e.target.value)}
              className="bg-[#080A0F] border border-white/[0.1] rounded px-2 py-0.5 text-slate-200 focus:outline-none focus:border-cyan-400/70"
            >
              {workers.map((w) => (
                <option key={w.worker_id} value={w.worker_id}>
                  {w.name} · {w.agent} ({w.state})
                </option>
              ))}
            </select>
          </div>
        )}

        <div className="flex items-center gap-2">
          <input
            type="text"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            disabled={disabled}
            placeholder={
              disabled
                ? 'Monthly spend cap reached — prompts paused until limit is raised'
                : 'Describe a task for your project coordinator or agent...'
            }
            className="flex-1 px-3 py-2 rounded-md bg-[#080A0F] border border-white/[0.1] text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/70 focus:ring-1 focus:ring-cyan-400/30 disabled:opacity-50"
          />
          <button
            type="submit"
            disabled={disabled || !prompt.trim()}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-md bg-cyan-400 hover:bg-cyan-300 disabled:opacity-40 text-slate-950 font-medium text-xs transition cursor-pointer"
          >
            <Send className="w-3.5 h-3.5" />
            Send
          </button>
        </div>
      </form>
    </section>
  );
};
