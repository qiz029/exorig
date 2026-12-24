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
    <section className="rounded-xl border border-slate-800/90 bg-[#0e121b] flex flex-col overflow-hidden">
      {/* Header */}
      <div className="px-5 py-4 border-b border-slate-800/80 flex flex-wrap items-center justify-between gap-3 bg-[#111622]">
        <div className="flex items-center gap-2.5">
          <div className="h-8 w-8 rounded-lg bg-cyan-500/10 border border-cyan-500/25 flex items-center justify-center text-cyan-400">
            <Activity className="w-4 h-4" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-semibold text-white tracking-tight">Coordinator &amp; Agent Activity</h2>
              {pendingApprovals.length > 0 && (
                <span className="inline-flex items-center gap-1 text-[10px] font-mono px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-300 border border-amber-500/35">
                  {pendingApprovals.length} awaiting approval
                </span>
              )}
            </div>
            <p className="text-xs text-slate-400">
              Live plans, tool runs, code diffs &amp; in-context approvals
            </p>
          </div>
        </div>

        {/* Agent Selector + Filter */}
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-lg border border-slate-800 bg-[#090b10] p-0.5">
            {AGENT_OPTIONS.map((opt) => {
              const active = selectedAgent === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => onSelectAgent(opt.id)}
                  className={`px-2.5 py-1 rounded-md text-xs font-medium transition cursor-pointer ${
                    active
                      ? 'bg-cyan-500/20 text-cyan-200 border border-cyan-500/40'
                      : 'text-slate-400 hover:text-slate-200 border border-transparent'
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
              className="text-xs font-mono bg-[#090b10] border border-slate-800 rounded-lg px-2.5 py-1.5 text-slate-300 focus:outline-none focus:border-cyan-500"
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
      <div className="p-4 space-y-3 max-h-[600px] overflow-y-auto bg-[#0a0d14]/60">
        {/* Inline Approval Cards directly inside the activity stream */}
        {pendingApprovals.map((req) => (
          <div
            key={req.request_id}
            className="rounded-xl border border-amber-500/45 bg-amber-500/[0.06] p-4 space-y-3 shadow-sm"
          >
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="flex items-start gap-2.5">
                <div className="h-7 w-7 rounded-lg bg-amber-500/15 border border-amber-500/35 flex items-center justify-center text-amber-300 shrink-0 mt-0.5">
                  <ShieldQuestion className="w-4 h-4" />
                </div>
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs font-semibold text-white">{req.title}</span>
                    <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-200 border border-amber-500/30">
                      Approval Required
                    </span>
                  </div>
                  <div className="text-[11px] font-mono text-slate-400 mt-0.5">
                    {req.worker_name} ({req.agent}) · {req.requested_at}
                  </div>
                </div>
              </div>

              <span className="inline-flex items-center gap-1 text-[11px] font-mono px-2 py-1 rounded-lg bg-emerald-500/15 border border-emerald-500/30 text-emerald-300">
                <PauseCircle className="w-3.5 h-3.5" />
                GPU Paused · Saving ${req.saved_hourly_usd.toFixed(2)}/h
              </span>
            </div>

            <p className="text-xs text-slate-300 leading-relaxed">{req.description}</p>

            <div className="rounded-lg bg-[#090b10] border border-slate-800 px-3 py-2 font-mono text-[11px] text-cyan-200 overflow-x-auto">
              $ {req.command_preview}
            </div>

            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => onResolveApproval(req.request_id, 'rejected')}
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-rose-500/40 bg-rose-500/10 hover:bg-rose-500/20 text-rose-200 text-xs font-medium transition cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
                Reject
              </button>
              <button
                type="button"
                onClick={() => onResolveApproval(req.request_id, 'approved')}
                className="inline-flex items-center gap-1 px-3.5 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-xs font-semibold transition cursor-pointer"
              >
                <Check className="w-3.5 h-3.5" />
                Approve &amp; Resume
              </button>
            </div>
          </div>
        ))}

        {filteredEvents.length === 0 && pendingApprovals.length === 0 ? (
          <div className="rounded-xl border border-dashed border-slate-800 p-8 text-center space-y-2">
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
              className="rounded-lg border border-slate-800/90 bg-[#0e121b] p-3.5 space-y-2.5 hover:border-slate-700/90 transition"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  {evt.kind === 'plan' && <Sparkles className="w-3.5 h-3.5 text-cyan-400" />}
                  {evt.kind === 'tool_call' && <Wrench className="w-3.5 h-3.5 text-violet-400" />}
                  {evt.kind === 'diff' && <FileDiff className="w-3.5 h-3.5 text-emerald-400" />}
                  {evt.kind === 'message' && <Bot className="w-3.5 h-3.5 text-cyan-300" />}
                  {evt.kind === 'thought' && <Code2 className="w-3.5 h-3.5 text-slate-400" />}
                  {evt.kind === 'system' && <TerminalSquare className="w-3.5 h-3.5 text-amber-400" />}
                  <span className="text-xs font-semibold text-slate-100">{evt.title}</span>
                </div>

                <div className="flex items-center gap-1.5 text-[11px] font-mono">
                  <span className={`px-1.5 py-0.5 rounded border ${agentColor(evt.agent)}`}>{evt.agent}</span>
                  <span className="px-1.5 py-0.5 rounded bg-slate-800/80 text-slate-300">{evt.worker_name}</span>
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
                            ? 'text-slate-400 line-through'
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
                <div className="rounded-md bg-[#090b10] border border-slate-800/90 p-2.5 font-mono text-[11px] space-y-1">
                  <div className="flex items-center justify-between">
                    <span className="text-violet-300">{evt.tool_name}</span>
                    <span className="px-1.5 py-0.5 rounded text-[10px] bg-emerald-500/15 text-emerald-300">
                      {evt.tool_status ?? 'completed'}
                    </span>
                  </div>
                  {evt.tool_args && (
                    <pre className="text-slate-400 overflow-x-auto">{JSON.stringify(evt.tool_args, null, 2)}</pre>
                  )}
                </div>
              )}

              {evt.diff_file && evt.diff_lines && (
                <div className="rounded-md bg-[#090b10] border border-slate-800/90 overflow-hidden font-mono text-[11px]">
                  <div className="px-2.5 py-1.5 bg-slate-900/90 border-b border-slate-800 text-slate-300 flex items-center justify-between">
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
      <form onSubmit={handleSubmit} className="p-3.5 border-t border-slate-800/80 bg-[#111622] space-y-2">
        {workers.length > 0 && (
          <div className="flex items-center gap-2 text-[11px] font-mono text-slate-400">
            <span>Target:</span>
            <select
              aria-label="Target agent for prompt"
              value={targetWorkerId || workers[0]?.worker_id}
              onChange={(e) => setTargetWorkerId(e.target.value)}
              className="bg-[#090b10] border border-slate-700 rounded px-2 py-0.5 text-slate-200 focus:outline-none focus:border-cyan-500"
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
            className="flex-1 px-3.5 py-2 rounded-lg bg-[#090b10] border border-slate-700 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-cyan-500 disabled:opacity-50"
          />
          <button
            type="submit"
            disabled={disabled || !prompt.trim()}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-cyan-500 hover:bg-cyan-400 disabled:opacity-40 text-slate-950 font-semibold text-xs transition cursor-pointer"
          >
            <Send className="w-3.5 h-3.5" />
            Send
          </button>
        </div>
      </form>
    </section>
  );
};
