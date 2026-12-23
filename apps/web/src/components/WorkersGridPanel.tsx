import React, { useState } from 'react';
import {
  Camera,
  Cpu,
  HardDrive,
  Monitor,
  OctagonAlert,
  Play,
  Plus,
  RefreshCw,
  Server,
  Square,
  Terminal,
  X,
} from 'lucide-react';
import type {
  AgentType,
  ComputeTier,
  DisplayMode,
  MachineOS,
  PricingMode,
  SpawnWorkerInput,
  WorkerRecord,
  WorkerState,
} from '../types/exorig';

interface WorkersGridPanelProps {
  workers: WorkerRecord[];
  hardStopActive: boolean;
  onOpenDcv: (worker: WorkerRecord) => void;
  onSnapshotAndSwitch: (workerId: string, nextAgent: AgentType) => void;
  onStopWorker: (workerId: string) => void;
  onResumeWorker: (workerId: string) => void;
  onEmergencyStopAll: () => void;
  onSpawnWorker: (input: SpawnWorkerInput) => void;
}

const STATE_STYLES: Record<WorkerState, { label: string; badge: string; dot: string }> = {
  idle: {
    label: 'idle',
    badge: 'bg-slate-800 text-slate-300 border-slate-700',
    dot: 'bg-slate-400',
  },
  provisioning: {
    label: 'provisioning',
    badge: 'bg-sky-500/15 text-sky-300 border-sky-500/35',
    dot: 'bg-sky-400 animate-pulse',
  },
  restoring: {
    label: 'restoring',
    badge: 'bg-indigo-500/15 text-indigo-300 border-indigo-500/35',
    dot: 'bg-indigo-400 animate-pulse',
  },
  running: {
    label: 'running',
    badge: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35',
    dot: 'bg-emerald-400 animate-pulse',
  },
  awaiting_approval: {
    label: 'awaiting_approval',
    badge: 'bg-amber-500/15 text-amber-300 border-amber-500/40',
    dot: 'bg-amber-400',
  },
  snapshotting: {
    label: 'snapshotting',
    badge: 'bg-violet-500/15 text-violet-300 border-violet-500/35',
    dot: 'bg-violet-400 animate-pulse',
  },
  stopped: {
    label: 'stopped',
    badge: 'bg-slate-900 text-slate-400 border-slate-700',
    dot: 'bg-slate-500',
  },
};

export const WorkersGridPanel: React.FC<WorkersGridPanelProps> = ({
  workers,
  hardStopActive,
  onOpenDcv,
  onSnapshotAndSwitch,
  onStopWorker,
  onResumeWorker,
  onEmergencyStopAll,
  onSpawnWorker,
}) => {
  const [switchModalWorker, setSwitchModalWorker] = useState<WorkerRecord | null>(null);
  const [targetAgent, setTargetAgent] = useState<AgentType>('codex');
  const [spawnModalOpen, setSpawnModalOpen] = useState(false);

  const [spawnForm, setSpawnForm] = useState<SpawnWorkerInput>({
    name: 'worker-gpu-06',
    agent: 'claude-code',
    os: 'windows',
    compute: 'gpu-l4',
    display: 'virtual-gui',
    pricing: 'spot',
    scratch_nvme: true,
    ttl_idle_minutes: 20,
    ttl_max_minutes: 240,
  });

  const activeCount = workers.filter((w) => w.state === 'running' || w.state === 'snapshotting').length;

  const openSwitchModal = (worker: WorkerRecord) => {
    setSwitchModalWorker(worker);
    const alternatives: AgentType[] = ['claude-code', 'codex', 'antigravity'];
    const next = alternatives.find((a) => a !== worker.agent) ?? 'codex';
    setTargetAgent(next);
  };

  const handleConfirmSwitch = () => {
    if (!switchModalWorker) return;
    onSnapshotAndSwitch(switchModalWorker.worker_id, targetAgent);
    setSwitchModalWorker(null);
  };

  const handleSpawnSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    onSpawnWorker(spawnForm);
    setSpawnModalOpen(false);
    setSpawnForm((prev) => ({
      ...prev,
      name: `worker-${prev.compute}-${Math.floor(10 + Math.random() * 89)}`,
    }));
  };

  return (
    <section className="rounded-xl border border-slate-800/90 bg-[#0e121b] overflow-hidden">
      <div className="px-5 py-4 border-b border-slate-800/80 flex flex-wrap items-center justify-between gap-3 bg-[#111622]">
        <div className="flex items-center gap-2.5">
          <div className="h-8 w-8 rounded-lg bg-emerald-500/10 border border-emerald-500/25 flex items-center justify-center text-emerald-400">
            <Server className="w-4 h-4" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-semibold text-white tracking-tight">Workers &amp; Machines Grid</h2>
              <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-slate-800 text-slate-300 border border-slate-700">
                {activeCount} active / {workers.length} total
              </span>
            </div>
            <p className="text-xs text-slate-400">
              Stateless EC2 compute decoupled from persistent S3 worker state · Zero public port 22
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={hardStopActive}
            onClick={() => setSpawnModalOpen(true)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-cyan-500/15 hover:bg-cyan-500/25 border border-cyan-500/40 text-cyan-200 text-xs font-semibold disabled:opacity-40 transition cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            Spawn Worker
          </button>
          <button
            type="button"
            onClick={onEmergencyStopAll}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/45 text-rose-200 text-xs font-semibold transition cursor-pointer"
          >
            <OctagonAlert className="w-3.5 h-3.5" />
            Emergency Stop All
          </button>
        </div>
      </div>

      <div className="p-4 grid grid-cols-1 xl:grid-cols-2 gap-3.5">
        {workers.map((worker) => {
          const st = STATE_STYLES[worker.state];
          const isGpu = worker.spec.compute.startsWith('gpu-');
          return (
            <div
              key={worker.worker_id}
              className="rounded-xl border border-slate-800/90 bg-[#0a0d14] p-4 flex flex-col justify-between gap-3.5 hover:border-slate-700 transition"
            >
              {/* Top row */}
              <div className="space-y-2.5">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-semibold text-white">{worker.name}</span>
                      <span className="text-[11px] font-mono text-slate-500">{worker.worker_id}</span>
                    </div>
                    <div className="flex items-center gap-2 mt-1 text-[11px] font-mono text-slate-400">
                      <span className="text-cyan-300">{worker.agent}</span>
                      <span>·</span>
                      <span>{worker.instance_type}</span>
                      <span>·</span>
                      <span className={worker.gpu_paused ? 'text-emerald-400' : 'text-slate-300'}>
                        {worker.gpu_paused ? '$0.00/hr (paused)' : `$${worker.hourly_rate_usd.toFixed(2)}/hr`}
                      </span>
                    </div>
                  </div>

                  <span
                    className={`inline-flex items-center gap-1.5 text-[11px] font-mono px-2.5 py-0.5 rounded-full border shrink-0 ${st.badge}`}
                  >
                    <span className={`h-1.5 w-1.5 rounded-full ${st.dot}`} />
                    {st.label}
                  </span>
                </div>

                {/* Spec tags */}
                <div className="flex flex-wrap gap-1.5 text-[11px] font-mono">
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-900 border border-slate-800 text-slate-300">
                    {worker.spec.os === 'windows' ? <Monitor className="w-3 h-3 text-sky-400" /> : <Terminal className="w-3 h-3 text-emerald-400" />}
                    {worker.spec.os}
                  </span>
                  <span
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border ${
                      isGpu
                        ? 'bg-violet-500/10 border-violet-500/30 text-violet-300'
                        : 'bg-slate-900 border-slate-800 text-slate-300'
                    }`}
                  >
                    <Cpu className="w-3 h-3" />
                    {worker.spec.compute}
                  </span>
                  <span
                    className={`px-2 py-0.5 rounded border ${
                      worker.spec.display === 'virtual-gui'
                        ? 'bg-cyan-500/10 border-cyan-500/30 text-cyan-300'
                        : 'bg-slate-900 border-slate-800 text-slate-400'
                    }`}
                  >
                    {worker.spec.display}
                  </span>
                  <span className="px-2 py-0.5 rounded bg-slate-900 border border-slate-800 text-slate-400">
                    {worker.spec.pricing}
                  </span>
                  {worker.spec.scratch_nvme && (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-900 border border-slate-800 text-slate-400">
                      <HardDrive className="w-3 h-3" />
                      nvme
                    </span>
                  )}
                </div>

                {/* Task & S3 Snapshot metadata */}
                <div className="rounded-lg bg-[#0e121b] border border-slate-800/80 px-3 py-2 text-xs text-slate-300 space-y-1">
                  <div className="line-clamp-2">{worker.current_task}</div>
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] font-mono text-slate-500 pt-0.5">
                    <span>S3 Snapshot #{worker.snapshot_seq} (tar.zst + handoff.json)</span>
                    <span>
                      Idle TTL {worker.spec.ttl_idle_minutes}m · Max {worker.spec.ttl_max_minutes}m
                    </span>
                  </div>
                </div>
              </div>

              {/* Actions */}
              <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-slate-800/70">
                {worker.spec.display === 'virtual-gui' && (
                  <button
                    type="button"
                    disabled={!worker.dcv_available || worker.state !== 'running'}
                    onClick={() => onOpenDcv(worker)}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-cyan-500 hover:bg-cyan-400 disabled:bg-slate-800 disabled:text-slate-500 text-slate-950 font-semibold text-xs transition cursor-pointer"
                  >
                    <Monitor className="w-3.5 h-3.5" />
                    Open NICE DCV Stream
                  </button>
                )}

                <button
                  type="button"
                  disabled={hardStopActive}
                  onClick={() => openSwitchModal(worker)}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-slate-800/90 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs font-medium disabled:opacity-40 transition cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5 text-violet-300" />
                  Snapshot &amp; Switch Agent
                </button>

                {worker.state === 'stopped' ? (
                  <button
                    type="button"
                    disabled={hardStopActive}
                    onClick={() => onResumeWorker(worker.worker_id)}
                    className="ml-auto inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/35 text-emerald-300 text-xs font-medium disabled:opacity-40 transition cursor-pointer"
                  >
                    <Play className="w-3.5 h-3.5" />
                    Resume
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => onStopWorker(worker.worker_id)}
                    className="ml-auto inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-900 hover:bg-rose-500/15 border border-slate-700 hover:border-rose-500/40 text-slate-300 hover:text-rose-200 text-xs font-medium transition cursor-pointer"
                  >
                    <Square className="w-3 h-3" />
                    Stop
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* Snapshot & Switch Agent Modal */}
      {switchModalWorker && (
        <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="w-full max-w-md rounded-xl border border-slate-700 bg-[#0e121b] shadow-2xl overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between bg-[#111622]">
              <div className="flex items-center gap-2">
                <Camera className="w-4 h-4 text-violet-400" />
                <h3 className="text-sm font-semibold text-white">Snapshot &amp; Switch Agent</h3>
              </div>
              <button
                type="button"
                onClick={() => setSwitchModalWorker(null)}
                className="text-slate-400 hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 space-y-4">
              <p className="text-xs text-slate-300 leading-relaxed">
                Worker <span className="font-mono text-cyan-300">{switchModalWorker.name}</span> will upload a dual-track
                S3 snapshot (native state archive + standardized <code className="font-mono">handoff.json</code>) and
                reattach via ACP{' '}
                <code className="font-mono text-emerald-300">
                  {targetAgent === switchModalWorker.agent ? 'session/load' : 'session/new + handoff.json'}
                </code>
                .
              </p>

              <div className="space-y-1.5">
                <label className="text-xs font-medium text-slate-300">Target Agent Adapter</label>
                <div className="grid grid-cols-3 gap-2">
                  {(['claude-code', 'codex', 'antigravity'] as AgentType[]).map((ag) => (
                    <button
                      key={ag}
                      type="button"
                      onClick={() => setTargetAgent(ag)}
                      className={`px-2.5 py-2 rounded-lg border text-xs font-mono transition cursor-pointer ${
                        targetAgent === ag
                          ? 'bg-cyan-500/20 border-cyan-400 text-cyan-200'
                          : 'bg-[#090b10] border-slate-800 text-slate-400 hover:border-slate-600'
                      }`}
                    >
                      {ag}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setSwitchModalWorker(null)}
                  className="px-3.5 py-2 rounded-lg border border-slate-700 text-xs text-slate-300 hover:bg-slate-800 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleConfirmSwitch}
                  className="px-4 py-2 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-semibold text-xs cursor-pointer"
                >
                  Snapshot &amp; Switch
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Spawn Worker Modal */}
      {spawnModalOpen && (
        <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="w-full max-w-lg rounded-xl border border-slate-700 bg-[#0e121b] shadow-2xl overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between bg-[#111622]">
              <h3 className="text-sm font-semibold text-white">Spawn L1 Cloud Worker</h3>
              <button
                type="button"
                onClick={() => setSpawnModalOpen(false)}
                className="text-slate-400 hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleSpawnSubmit} className="p-5 space-y-4 text-xs">
              <div className="grid grid-cols-2 gap-3">
                <label className="space-y-1">
                  <span className="text-slate-300">Worker Name</span>
                  <input
                    required
                    value={spawnForm.name}
                    onChange={(e) => setSpawnForm({ ...spawnForm, name: e.target.value })}
                    className="w-full px-3 py-2 rounded-lg bg-[#090b10] border border-slate-700 text-slate-100 font-mono"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-slate-300">ACP Agent</span>
                  <select
                    value={spawnForm.agent}
                    onChange={(e) => setSpawnForm({ ...spawnForm, agent: e.target.value as AgentType })}
                    className="w-full px-3 py-2 rounded-lg bg-[#090b10] border border-slate-700 text-slate-100 font-mono"
                  >
                    <option value="claude-code">claude-code</option>
                    <option value="codex">codex</option>
                    <option value="antigravity">antigravity</option>
                  </select>
                </label>
              </div>

              <div className="grid grid-cols-3 gap-3">
                <label className="space-y-1">
                  <span className="text-slate-300">OS</span>
                  <select
                    value={spawnForm.os}
                    onChange={(e) => setSpawnForm({ ...spawnForm, os: e.target.value as MachineOS })}
                    className="w-full px-3 py-2 rounded-lg bg-[#090b10] border border-slate-700 text-slate-100 font-mono"
                  >
                    <option value="windows">windows</option>
                    <option value="linux">linux</option>
                  </select>
                </label>
                <label className="space-y-1">
                  <span className="text-slate-300">Compute Tier</span>
                  <select
                    value={spawnForm.compute}
                    onChange={(e) => setSpawnForm({ ...spawnForm, compute: e.target.value as ComputeTier })}
                    className="w-full px-3 py-2 rounded-lg bg-[#090b10] border border-slate-700 text-slate-100 font-mono"
                  >
                    <option value="gpu-l4">gpu-l4</option>
                    <option value="gpu-a10g">gpu-a10g</option>
                    <option value="cpu-small">cpu-small</option>
                    <option value="cpu-large">cpu-large</option>
                  </select>
                </label>
                <label className="space-y-1">
                  <span className="text-slate-300">Display Mode</span>
                  <select
                    value={spawnForm.display}
                    onChange={(e) => setSpawnForm({ ...spawnForm, display: e.target.value as DisplayMode })}
                    className="w-full px-3 py-2 rounded-lg bg-[#090b10] border border-slate-700 text-slate-100 font-mono"
                  >
                    <option value="virtual-gui">virtual-gui</option>
                    <option value="headless">headless</option>
                  </select>
                </label>
              </div>

              <div className="grid grid-cols-3 gap-3">
                <label className="space-y-1">
                  <span className="text-slate-300">Pricing</span>
                  <select
                    value={spawnForm.pricing}
                    onChange={(e) => setSpawnForm({ ...spawnForm, pricing: e.target.value as PricingMode })}
                    className="w-full px-3 py-2 rounded-lg bg-[#090b10] border border-slate-700 text-slate-100 font-mono"
                  >
                    <option value="spot">spot</option>
                    <option value="on-demand">on-demand</option>
                  </select>
                </label>
                <label className="space-y-1">
                  <span className="text-slate-300">Idle TTL (min)</span>
                  <input
                    type="number"
                    min={5}
                    max={120}
                    value={spawnForm.ttl_idle_minutes}
                    onChange={(e) => setSpawnForm({ ...spawnForm, ttl_idle_minutes: Number(e.target.value) })}
                    className="w-full px-3 py-2 rounded-lg bg-[#090b10] border border-slate-700 text-slate-100 font-mono"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-slate-300">Max TTL (min)</span>
                  <input
                    type="number"
                    min={30}
                    max={480}
                    value={spawnForm.ttl_max_minutes}
                    onChange={(e) => setSpawnForm({ ...spawnForm, ttl_max_minutes: Number(e.target.value) })}
                    className="w-full px-3 py-2 rounded-lg bg-[#090b10] border border-slate-700 text-slate-100 font-mono"
                  />
                </label>
              </div>

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setSpawnModalOpen(false)}
                  className="px-3.5 py-2 rounded-lg border border-slate-700 text-slate-300 hover:bg-slate-800 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-semibold cursor-pointer"
                >
                  Provision Machine
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </section>
  );
};
