import React, { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  AlertTriangle,
  Box,
  Camera,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  Cpu,
  Crown,
  Download,
  ExternalLink,
  FileJson,
  FileText,
  Film,
  FolderOpen,
  GitPullRequest,
  HardDrive,
  Image as ImageIcon,
  Layers,
  Loader2,
  Maximize2,
  MessageSquare,
  Minimize2,
  Monitor,
  MoreHorizontal,
  Pause,
  Play,
  Plus,
  RefreshCw,
  ScrollText,
  Send,
  Server,
  SplitSquareHorizontal,
  Square,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import type {
  ActualMachineProvider,
  AgentType,
  ComputeTier,
  CredentialProfileMetadata,
  CredentialProvider,
  DataDiskType,
  DisplayMode,
  InterruptWorkerResponse,
  ListWorkerArtifactsResponse,
  MachineOS,
  MachinePreset,
  MachineProviderKind,
  PricingMode,
  PullWorkerArtifactResponse,
  PullWorkerArtifactsDirResponse,
  PushWorkerResult,
  SteerWorkerResponse,
  SyncWorkerMode,
  SyncWorkerResult,
  SpawnWorkerInput,
  UnpushedCommitsDetails,
  WorkerArtifact,
  WorkerLogEntry,
  WorkerLogsResponse,
  WorkerRecord,
  WorkerState,
} from '../types/exorig';
import {
  formatUsd,
  normalizeIntegerDraftOnBlur,
  sanitizeIntegerDraft,
} from '../utils/numericInput';
import { AGENT_BRAND, AgentLogo, OsLogo } from './AgentLogo';
import {
  DURATION_FAST,
  DURATION_MENU,
  DURATION_PANEL,
  EXORIG_EASE,
  ScaleBar,
} from './MotionPrimitives';
import { ArtifactMediaLightbox } from './artifacts/ArtifactMediaLightbox';
import { ImageCompareModal } from './artifacts/ImageCompareModal';
import { artifactExtensionBadge, classifyArtifact } from './artifacts/mediaType';

interface WorkersGridPanelProps {
  workers: WorkerRecord[];
  credentials: CredentialProfileMetadata[];
  activeProjectId?: string;
  projectDefaultImage?: string;
  defaultPreset?: MachinePreset;
  defaultAgent?: AgentType;
  hardStopActive: boolean;
  externalOpenSpawn?: boolean;
  onExternalSpawnHandled?: () => void;
  onOpenDesktop: (worker: WorkerRecord) => void;
  onSnapshotAndSwitch: (
    workerId: string,
    nextAgent: AgentType,
    options?: { model?: string; effort?: string },
  ) => void;
  onSendPrompt?: (workerId: string, prompt: string) => Promise<void>;
  onQueuePrompt?: (workerId: string, prompt: string) => Promise<void>;
  onClearQueue?: (workerId: string) => Promise<void>;
  onPushWorker?: (
    workerId: string,
    opts?: { committed_only?: boolean; create_pr?: boolean; include_dirty?: boolean; dry_run?: boolean },
  ) => Promise<PushWorkerResult>;
  onSyncWorker?: (workerId: string, mode?: SyncWorkerMode) => Promise<SyncWorkerResult>;
  onInterruptWorker?: (workerId: string) => Promise<InterruptWorkerResponse>;
  onSteerWorker?: (workerId: string, prompt: string) => Promise<SteerWorkerResponse>;
  onFetchWorkerLogs?: (workerId: string, since: number, tail?: number) => Promise<WorkerLogsResponse>;
  onListArtifacts?: (workerId: string) => Promise<ListWorkerArtifactsResponse>;
  onPullArtifact?: (workerId: string, path: string, filename?: string) => Promise<PullWorkerArtifactResponse>;
  onPullArtifactsDir?: (
    workerId: string,
    dir: string,
    options?: { extensions?: string[]; max_files?: number },
  ) => Promise<PullWorkerArtifactsDirResponse>;
  onDeleteWorker?: (workerId: string, opts?: { force?: boolean }) => Promise<void>;
  onExtendWorkerTtl?: (workerId: string, addMinutes: number) => Promise<void>;
  onStopWorker: (workerId: string) => void;
  onResumeWorker: (workerId: string) => void;
  onSpawnWorker: (input: SpawnWorkerInput) => void;
}

type WorkerFilterTab = 'all' | 'active' | 'stopped';
type LogSourceFilter = 'all' | 'agent' | 'hub';

const MODEL_PRESETS_BY_AGENT: Record<AgentType, Array<{ value: string; label: string }>> = {
  'claude-code': [
    { value: '', label: 'Default' },
    { value: 'claude-opus-4-7', label: 'claude-opus-4-7' },
    { value: 'claude-sonnet-4-6', label: 'claude-sonnet-4-6' },
  ],
  codex: [
    { value: '', label: 'Default' },
    { value: 'gpt-5.4', label: 'gpt-5.4' },
    { value: 'o3', label: 'o3' },
  ],
  antigravity: [
    { value: '', label: 'Default' },
    { value: 'gemini-2.5-pro', label: 'gemini-2.5-pro' },
  ],
};

function effortOptionsForAgent(agent: AgentType): Array<{ value: string; label: string }> {
  if (agent === 'codex') {
    return [
      { value: '', label: 'Default' },
      { value: 'low', label: 'Low' },
      { value: 'medium', label: 'Medium' },
      { value: 'high', label: 'High' },
      { value: 'xhigh', label: 'Max' },
    ];
  }
  return [
    { value: '', label: 'Default' },
    { value: 'low', label: 'Low' },
    { value: 'medium', label: 'Medium' },
    { value: 'high', label: 'High' },
    { value: 'max', label: 'Max' },
  ];
}

const ROOT_DISK_PRESETS: Array<{ gb: number; label: string }> = [
  { gb: 150, label: '150 GB' },
  { gb: 500, label: '500 GB' },
  { gb: 1000, label: '1 TB' },
];

const DATA_DISK_PRESETS: Array<{ gb: number; label: string }> = [
  { gb: 0, label: 'None' },
  { gb: 500, label: '500 GB' },
  { gb: 1000, label: '1 TB' },
  { gb: 2000, label: '2 TB' },
  { gb: 4000, label: '4 TB' },
];

const DATA_DISK_TYPES: Array<{ value: DataDiskType; label: string; ratePerGb: number }> = [
  { value: 'st1', label: 'Throughput HDD (st1 · $0.045/GB)', ratePerGb: 0.045 },
  { value: 'sc1', label: 'Cold HDD (sc1 · $0.015/GB)', ratePerGb: 0.015 },
  { value: 'gp3', label: 'Fast SSD (gp3 · $0.08/GB)', ratePerGb: 0.08 },
];

function formatDiskBadgeSize(gb: number): string {
  if (gb >= 1000 && gb % 1000 === 0) return `${gb / 1000}TB`;
  return `${gb}GB`;
}

function estimateMonthlyStorageUsd(rootGb: number, dataGb: number, dataType: DataDiskType): {
  rootUsd: number;
  dataUsd: number;
  totalUsd: number;
} {
  const rootUsd = rootGb * 0.08;
  const rate = DATA_DISK_TYPES.find((t) => t.value === dataType)?.ratePerGb ?? 0.045;
  const dataUsd = dataGb > 0 ? dataGb * rate : 0;
  return { rootUsd, dataUsd, totalUsd: rootUsd + dataUsd };
}

function formatRuntimeDuration(totalSeconds?: number, uptimeMinutes?: number): string {
  const secs =
    totalSeconds !== undefined && totalSeconds > 0
      ? Math.floor(totalSeconds)
      : uptimeMinutes !== undefined && uptimeMinutes > 0
        ? Math.floor(uptimeMinutes * 60)
        : 0;
  if (secs <= 0) return '0m';
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function formatRemainingTtlMinutes(deadlineAt?: string): { minutes: number; label: string } | null {
  if (!deadlineAt) return null;
  const ms = Date.parse(deadlineAt);
  if (!Number.isFinite(ms)) return null;
  const remMin = Math.max(0, Math.floor((ms - Date.now()) / 60_000));
  if (remMin >= 60) {
    const h = Math.floor(remMin / 60);
    const m = remMin % 60;
    return { minutes: remMin, label: m > 0 ? `${h}h ${m}m left` : `${h}h left` };
  }
  return { minutes: remMin, label: `${remMin}m left` };
}

function truncatePreview(text: string, maxLen = 88): string {
  const singleLine = text.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= maxLen) return singleLine;
  return `${singleLine.slice(0, maxLen - 1)}…`;
}

function formatArtifactBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

const PRESET_CARDS: Array<{
  id: MachinePreset;
  legacyAlias?: MachinePreset;
  title: string;
  specs: string;
  hint: string;
  priceOd: string;
  priceSpot?: string;
  spotSupported: boolean;
  os: MachineOS;
  compute: ComputeTier;
  display: DisplayMode;
  vcpu: number;
  memory_gb: number;
  scratch_nvme: boolean;
}> = [
  {
    id: '4c8g',
    legacyAlias: 'code-cpu',
    title: '4c8g',
    specs: 'Linux · 4 vCPU · 8 GB RAM',
    hint: '$0.18/h OD ($0.07/h Spot) · Light coding, scripts, UI & unit tests',
    priceOd: '$0.18/h',
    priceSpot: '~$0.07/h',
    spotSupported: true,
    os: 'linux',
    compute: 'cpu-small',
    display: 'headless',
    vcpu: 4,
    memory_gb: 8,
    scratch_nvme: false,
  },
  {
    id: '8c16g',
    title: '8c16g',
    specs: 'Linux · 8 vCPU · 16 GB RAM',
    hint: '$0.36/h OD ($0.14/h Spot) · Heavy coding, parallel test suites & builds',
    priceOd: '$0.36/h',
    priceSpot: '~$0.14/h',
    spotSupported: true,
    os: 'linux',
    compute: 'cpu-large',
    display: 'headless',
    vcpu: 8,
    memory_gb: 16,
    scratch_nvme: false,
  },
  {
    id: '16c32g',
    title: '16c32g',
    specs: 'Linux · 16 vCPU · 32 GB RAM',
    hint: '$0.71/h OD ($0.29/h Spot) · Massive builds & simulations',
    priceOd: '$0.71/h',
    priceSpot: '~$0.29/h',
    spotSupported: true,
    os: 'linux',
    compute: 'cpu-large',
    display: 'headless',
    vcpu: 16,
    memory_gb: 32,
    scratch_nvme: false,
  },
  {
    id: 'gpu-4c16g',
    legacyAlias: 'gpu-render',
    title: 'gpu-4c16g',
    specs: 'Linux · L4 GPU · 4 vCPU · 16 GB',
    hint: '$0.81/h OD ($0.32/h Spot) · GPU rendering & visual QA',
    priceOd: '$0.81/h',
    priceSpot: '~$0.32/h',
    spotSupported: true,
    os: 'linux',
    compute: 'gpu-l4',
    display: 'headless',
    vcpu: 4,
    memory_gb: 16,
    scratch_nvme: true,
  },
  {
    id: 'gpu-8c32g',
    title: 'gpu-8c32g',
    specs: 'Linux · L4 GPU · 8 vCPU · 32 GB',
    hint: '$1.00/h OD ($0.40/h Spot) · Heavy GPU rendering + builds',
    priceOd: '$1.00/h',
    priceSpot: '~$0.40/h',
    spotSupported: true,
    os: 'linux',
    compute: 'gpu-l4',
    display: 'headless',
    vcpu: 8,
    memory_gb: 32,
    scratch_nvme: true,
  },
  {
    id: 'win-gpu-8c32g',
    legacyAlias: 'desktop-gpu',
    title: 'Windows GPU 8c32g',
    specs: 'Windows · L4 GPU · 8 vCPU · 32 GB · Remote Desktop',
    hint: '$1.35/h OD · Persistent 150 GB disk · Stop pauses GPU billing while keeping installed apps',
    priceOd: '$1.35/h',
    spotSupported: false,
    os: 'windows',
    compute: 'gpu-l4',
    display: 'virtual-gui',
    vcpu: 8,
    memory_gb: 32,
    scratch_nvme: true,
  },
];

function findPresetCard(presetId?: MachinePreset) {
  return (
    PRESET_CARDS.find((c) => c.id === presetId || c.legacyAlias === presetId) ?? PRESET_CARDS[0]
  );
}

function isWindowsDesktopPreset(presetId?: MachinePreset): boolean {
  return presetId === 'win-gpu-8c32g' || presetId === 'desktop-gpu';
}

function isCpuPreset(presetId?: MachinePreset): boolean {
  return (
    presetId === '4c8g' ||
    presetId === '8c16g' ||
    presetId === '16c32g' ||
    presetId === 'code-cpu'
  );
}

function estimateCodeCpuRateLabel(
  vcpu: number,
  provider: MachineProviderKind,
  pricing: PricingMode,
): string {
  const cores = Math.max(2, vcpu || 4);
  if (provider === 'modal') {
    const physicalCores = Math.max(0.5, Math.round((cores / 2) * 2) / 2);
    const memGb = cores * 2;
    const rate = physicalCores * 0.1419 + memGb * 0.024;
    return `Modal burst (${physicalCores} phys cores / ${cores} vCPU · ~$${rate.toFixed(2)}/h)`;
  }
  const od = cores >= 16 ? 0.714 : cores >= 8 ? 0.357 : cores >= 4 ? 0.1785 : 0.0893;
  const spot = od * 0.4;
  const instance = cores >= 16 ? 'c7i.4xlarge' : cores >= 8 ? 'c7i.2xlarge' : cores >= 4 ? 'c7i.xlarge' : 'c7i.large';
  if (pricing === 'spot') {
    return `AWS ${instance} ~$${spot.toFixed(2)}/h Spot ($${od.toFixed(2)}/h OD)`;
  }
  return `AWS ${instance} ~$${od.toFixed(2)}/h OD ($${spot.toFixed(2)}/h Spot)`;
}

const STATE_STYLES: Record<WorkerState, { label: string; badge: string; dot: string }> = {
  idle: { label: 'Idle', badge: 'bg-slate-800 text-slate-300 border-slate-700', dot: 'bg-slate-400' },
  booting: { label: 'Booting', badge: 'bg-sky-500/15 text-sky-300 border-sky-500/35', dot: 'bg-sky-400 animate-pulse' },
  provisioning: { label: 'Starting', badge: 'bg-sky-500/15 text-sky-300 border-sky-500/35', dot: 'bg-sky-400 animate-pulse' },
  restoring: { label: 'Restoring', badge: 'bg-indigo-500/15 text-indigo-300 border-indigo-500/35', dot: 'bg-indigo-400 animate-pulse' },
  running: { label: 'Running', badge: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35', dot: 'bg-emerald-400 animate-pulse' },
  awaiting_approval: { label: 'Awaiting Approval', badge: 'bg-amber-500/15 text-amber-300 border-amber-500/40', dot: 'bg-amber-400' },
  snapshotting: { label: 'Saving State', badge: 'bg-violet-500/15 text-violet-300 border-violet-500/35', dot: 'bg-violet-400 animate-pulse' },
  unreachable: { label: 'Unreachable', badge: 'bg-rose-500/15 text-rose-300 border-rose-500/40', dot: 'bg-rose-400' },
  stopped: { label: 'Stopped', badge: 'bg-slate-900 text-slate-400 border-slate-700', dot: 'bg-slate-500' },
};

function hardwareChipInfo(worker: WorkerRecord): { isGpu: boolean; label: string } {
  if (worker.spec.compute === 'gpu-a10g') {
    return { isGpu: true, label: 'NVIDIA A10G GPU' };
  }
  if (worker.spec.compute.startsWith('gpu-')) {
    return { isGpu: true, label: 'NVIDIA L4 GPU' };
  }
  const vcpu =
    worker.spec.vcpu ??
    (worker.spec.compute === 'cpu-large' ? 8 : 4);
  const mem =
    worker.spec.memory_gb ??
    (vcpu >= 16 ? 32 : vcpu >= 8 ? 16 : 8);
  return { isGpu: false, label: `${vcpu}c/${mem}GB` };
}

function providerForAgent(agent: AgentType): CredentialProvider {
  switch (agent) {
    case 'claude-code':
      return 'anthropic';
    case 'codex':
      return 'openai';
    case 'antigravity':
      return 'google';
  }
}

function providerBadgeInfo(provider?: ActualMachineProvider): { label: string; cls: string } | null {
  switch (provider) {
    case 'aws-ec2':
      return {
        label: 'AWS',
        cls: 'bg-amber-500/10 border-amber-500/30 text-amber-200',
      };
    case 'modal':
      return {
        label: 'Modal',
        cls: 'bg-emerald-500/10 border-emerald-500/30 text-emerald-200',
      };
    case 'mock':
      return {
        label: 'Simulated',
        cls: 'bg-slate-800 border-slate-700 text-slate-300',
      };
    default:
      return null;
  }
}

export const WorkersGridPanel: React.FC<WorkersGridPanelProps> = ({
  workers,
  credentials,
  activeProjectId,
  projectDefaultImage,
  defaultPreset = 'code-cpu',
  defaultAgent = 'claude-code',
  hardStopActive,
  externalOpenSpawn,
  onExternalSpawnHandled,
  onOpenDesktop,
  onSnapshotAndSwitch,
  onSendPrompt,
  onQueuePrompt,
  onClearQueue,
  onPushWorker,
  onSyncWorker,
  onInterruptWorker,
  onSteerWorker,
  onFetchWorkerLogs,
  onListArtifacts,
  onPullArtifact,
  onPullArtifactsDir,
  onDeleteWorker,
  onExtendWorkerTtl,
  onStopWorker,
  onResumeWorker,
  onSpawnWorker,
}) => {
  const [workerFilter, setWorkerFilter] = useState<WorkerFilterTab>('active');
  const [expandedDetailsByWorker, setExpandedDetailsByWorker] = useState<Record<string, boolean>>({});
  const [openMoreWorkerId, setOpenMoreWorkerId] = useState<string | null>(null);
  const [switchModalWorker, setSwitchModalWorker] = useState<WorkerRecord | null>(null);
  const [targetAgent, setTargetAgent] = useState<AgentType>('codex');
  const [switchModel, setSwitchModel] = useState<string>('');
  const [switchCustomModel, setSwitchCustomModel] = useState<string>('');
  const [switchEffort, setSwitchEffort] = useState<string>('');
  const [spawnModalOpen, setSpawnModalOpen] = useState(false);
  const [spawnModelChoice, setSpawnModelChoice] = useState<string>('');
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [pushingWorkerId, setPushingWorkerId] = useState<string | null>(null);
  const [pushOpenPrByWorker, setPushOpenPrByWorker] = useState<Record<string, boolean>>({});
  const [pushResults, setPushResults] = useState<Record<string, PushWorkerResult>>({});
  const [pushErrors, setPushErrors] = useState<Record<string, string>>({});
  const [syncingWorkerId, setSyncingWorkerId] = useState<string | null>(null);
  const [syncResults, setSyncResults] = useState<Record<string, SyncWorkerResult>>({});
  const [syncErrors, setSyncErrors] = useState<Record<string, string>>({});
  const [interruptingWorkerId, setInterruptingWorkerId] = useState<string | null>(null);
  const [steerOpenWorkerId, setSteerOpenWorkerId] = useState<string | null>(null);
  const [steerDrafts, setSteerDrafts] = useState<Record<string, string>>({});
  const [steeringWorkerId, setSteeringWorkerId] = useState<string | null>(null);
  const [collabMessages, setCollabMessages] = useState<Record<string, string>>({});
  const [promptDrafts, setPromptDrafts] = useState<Record<string, string>>({});
  const [sendingPromptWorkerId, setSendingPromptWorkerId] = useState<string | null>(null);
  const [openQueueWorkerId, setOpenQueueWorkerId] = useState<string | null>(null);
  const [queueDrafts, setQueueDrafts] = useState<Record<string, string>>({});
  const [queueBusyWorkerId, setQueueBusyWorkerId] = useState<string | null>(null);
  const [confirmDeleteWorkerId, setConfirmDeleteWorkerId] = useState<string | null>(null);
  const [deletingWorkerId, setDeletingWorkerId] = useState<string | null>(null);
  const [unpushedDeleteByWorker, setUnpushedDeleteByWorker] = useState<
    Record<string, UnpushedCommitsDetails>
  >({});

  // Logs drawer state
  const [openLogsWorkerId, setOpenLogsWorkerId] = useState<string | null>(null);
  const [logsByWorker, setLogsByWorker] = useState<Record<string, WorkerLogEntry[]>>({});
  const [logsLoading, setLogsLoading] = useState(false);
  const [logsError, setLogsError] = useState<string | null>(null);
  const [logSourceFilter, setLogSourceFilter] = useState<LogSourceFilter>('all');
  const [logAutoScroll, setLogAutoScroll] = useState(true);
  const [logExpanded, setLogExpanded] = useState(false);
  const [copiedLogs, setCopiedLogs] = useState(false);
  const logCursorRef = useRef<Record<string, number>>({});
  const logContainerRef = useRef<HTMLDivElement | null>(null);

  // Artifacts drawer & lightbox state
  const [openArtifactsWorkerId, setOpenArtifactsWorkerId] = useState<string | null>(null);
  const [artifactsByWorker, setArtifactsByWorker] = useState<Record<string, WorkerArtifact[]>>({});
  const [artifactsLoading, setArtifactsLoading] = useState(false);
  const [artifactsError, setArtifactsError] = useState<string | null>(null);
  const [pullMode, setPullMode] = useState<'file' | 'folder'>('file');
  const [pullPathDraft, setPullPathDraft] = useState('');
  const [pullingArtifact, setPullingArtifact] = useState(false);
  const [extendingTtlId, setExtendingTtlId] = useState<string | null>(null);
  const [lightboxArtifact, setLightboxArtifact] = useState<WorkerArtifact | null>(null);
  const [compareMode, setCompareMode] = useState(false);
  const [compareSelectedKeys, setCompareSelectedKeys] = useState<string[]>([]);
  const [comparePair, setComparePair] = useState<[WorkerArtifact, WorkerArtifact] | null>(null);

  const initialPreset = findPresetCard(defaultPreset);
  const initialIsDesktop = isWindowsDesktopPreset(defaultPreset);
  const [spawnForm, setSpawnForm] = useState<SpawnWorkerInput>({
    project_id: activeProjectId,
    name: 'agent-01',
    agent: defaultAgent,
    role: 'worker',
    model: '',
    effort: '',
    auto_push_branch: '',
    auto_push_committed_only: true,
    auto_push_create_pr: false,
    auto_collect_artifacts_dir: '',
    credential_id: 'auto',
    preset: defaultPreset,
    provider: 'auto',
    os: initialPreset.os,
    compute: initialPreset.compute,
    display: initialPreset.display,
    pricing: 'on-demand',
    image_id: '',
    vcpu: initialPreset.vcpu,
    memory_gb: initialPreset.memory_gb,
    root_disk_gb: initialIsDesktop ? 150 : undefined,
    data_disk_gb: 0,
    data_disk_type: 'st1',
    scratch_nvme: initialPreset.scratch_nvme,
    ttl_idle_minutes: 20,
    ttl_max_minutes: 240,
  });
  const [ttlIdleDraft, setTtlIdleDraft] = useState<string>('20');
  const [autoPushIntervalDraft, setAutoPushIntervalDraft] = useState<string>('15');

  useEffect(() => {
    if (externalOpenSpawn) {
      setSpawnModalOpen(true);
      onExternalSpawnHandled?.();
    }
  }, [externalOpenSpawn, onExternalSpawnHandled]);

  useEffect(() => {
    if (!openLogsWorkerId || !onFetchWorkerLogs) return;
    let cancelled = false;
    const workerId = openLogsWorkerId;

    const pollLogs = async (isInitial: boolean) => {
      if (isInitial) {
        setLogsLoading(true);
        setLogsError(null);
      }
      try {
        const since = logCursorRef.current[workerId] ?? 0;
        const res = await onFetchWorkerLogs(workerId, since, since === 0 ? 200 : undefined);
        if (cancelled) return;
        if (res.entries.length > 0) {
          setLogsByWorker((prev) => {
            const existing = prev[workerId] ?? [];
            const seen = new Set(existing.map((e) => e.seq));
            const merged = [...existing];
            for (const entry of res.entries) {
              if (!seen.has(entry.seq)) {
                merged.push(entry);
                seen.add(entry.seq);
              }
            }
            return { ...prev, [workerId]: merged.slice(-1000) };
          });
        }
        if (res.next_since > since) {
          logCursorRef.current[workerId] = res.next_since;
        }
        setLogsError(null);
      } catch (err: unknown) {
        if (!cancelled) {
          setLogsError(err instanceof Error ? err.message : 'Failed to fetch worker logs');
        }
      } finally {
        if (!cancelled && isInitial) {
          setLogsLoading(false);
        }
      }
    };

    void pollLogs(true);
    const timer = globalThis.setInterval(() => {
      void pollLogs(false);
    }, 2000);

    return () => {
      cancelled = true;
      globalThis.clearInterval(timer);
    };
  }, [openLogsWorkerId, onFetchWorkerLogs]);

  useEffect(() => {
    if (!logAutoScroll) return;
    const el = logContainerRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [logAutoScroll, openLogsWorkerId, logsByWorker]);

  useEffect(() => {
    if (!openArtifactsWorkerId || !onListArtifacts) return;
    let cancelled = false;
    const workerId = openArtifactsWorkerId;
    setArtifactsLoading(true);
    setArtifactsError(null);
    onListArtifacts(workerId)
      .then((res) => {
        if (!cancelled) {
          setArtifactsByWorker((prev) => ({ ...prev, [workerId]: res.artifacts }));
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setArtifactsError(err instanceof Error ? err.message : 'Failed to load artifacts');
        }
      })
      .finally(() => {
        if (!cancelled) setArtifactsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [openArtifactsWorkerId, onListArtifacts]);

  const isWorkerActive = (w: WorkerRecord) =>
    w.state === 'running' ||
    w.state === 'awaiting_approval' ||
    w.state === 'snapshotting' ||
    w.state === 'booting' ||
    w.state === 'provisioning' ||
    w.state === 'restoring' ||
    w.state === 'unreachable';

  const activeCount = workers.filter(isWorkerActive).length;
  const stoppedCount = workers.filter((w) => !isWorkerActive(w)).length;
  const visibleWorkers =
    workerFilter === 'active'
      ? workers.filter(isWorkerActive)
      : workerFilter === 'stopped'
        ? workers.filter((w) => !isWorkerActive(w))
        : workers;
  const activeForemen =
    workerFilter === 'active'
      ? visibleWorkers.filter((w) => w.role === 'foreman')
      : [];
  const activeNonForemen =
    workerFilter === 'active' && activeForemen.length > 0
      ? visibleWorkers.filter((w) => w.role !== 'foreman')
      : visibleWorkers;
  const orderedVisibleWorkers =
    activeForemen.length > 0 ? [...activeForemen, ...activeNonForemen] : visibleWorkers;

  const selectPreset = (presetId: MachinePreset) => {
    const p = findPresetCard(presetId);
    const desktop = isWindowsDesktopPreset(p.id);
    setSpawnForm((prev) => ({
      ...prev,
      preset: p.id,
      os: p.os,
      compute: p.compute,
      display: p.display,
      vcpu: p.vcpu,
      memory_gb: p.memory_gb,
      pricing: p.spotSupported ? prev.pricing : 'on-demand',
      root_disk_gb: desktop ? prev.root_disk_gb || 150 : undefined,
      data_disk_gb: desktop ? prev.data_disk_gb ?? 0 : 0,
      data_disk_type: desktop ? prev.data_disk_type ?? 'st1' : 'st1',
      scratch_nvme: p.scratch_nvme,
    }));
  };

  const openSwitchModal = (worker: WorkerRecord) => {
    setSwitchModalWorker(worker);
    const alternatives: AgentType[] = ['claude-code', 'codex', 'antigravity'];
    const nextAg = alternatives.find((a) => a !== worker.agent) ?? 'codex';
    setTargetAgent(nextAg);
    setSwitchModel('');
    setSwitchCustomModel('');
    setSwitchEffort(worker.effort ?? '');
  };

  const handleConfirmSwitch = () => {
    if (!switchModalWorker) return;
    const resolvedModel = switchModel === '__custom__' ? switchCustomModel.trim() : switchModel.trim();
    onSnapshotAndSwitch(switchModalWorker.worker_id, targetAgent, {
      ...(resolvedModel ? { model: resolvedModel } : {}),
      ...(switchEffort.trim() ? { effort: switchEffort.trim() } : {}),
    });
    setSwitchModalWorker(null);
  };

  const handleQueueSubmit = async (e: React.FormEvent, workerId: string) => {
    e.preventDefault();
    const text = (queueDrafts[workerId] ?? '').trim();
    if (!text || !onQueuePrompt) return;
    setQueueBusyWorkerId(workerId);
    try {
      await onQueuePrompt(workerId, text);
      setQueueDrafts((prev) => ({ ...prev, [workerId]: '' }));
    } finally {
      setQueueBusyWorkerId((curr) => (curr === workerId ? null : curr));
    }
  };

  const handleClearQueueClick = async (workerId: string) => {
    if (!onClearQueue) return;
    setQueueBusyWorkerId(workerId);
    try {
      await onClearQueue(workerId);
    } finally {
      setQueueBusyWorkerId((curr) => (curr === workerId ? null : curr));
    }
  };

  const handlePushBranch = async (workerId: string) => {
    if (!onPushWorker) return;
    setPushingWorkerId(workerId);
    setPushErrors((prev) => {
      const next = { ...prev };
      delete next[workerId];
      return next;
    });
    try {
      const res = await onPushWorker(workerId, {
        committed_only: true,
        create_pr: Boolean(pushOpenPrByWorker[workerId]),
      });
      setPushResults((prev) => ({ ...prev, [workerId]: res }));
    } catch (err: unknown) {
      setPushErrors((prev) => ({
        ...prev,
        [workerId]: err instanceof Error ? err.message : 'Failed to push worker branch',
      }));
    } finally {
      setPushingWorkerId((curr) => (curr === workerId ? null : curr));
    }
  };

  const handleSyncMain = async (workerId: string, mode: SyncWorkerMode = 'fetch') => {
    if (!onSyncWorker) return;
    setSyncingWorkerId(workerId);
    setSyncErrors((prev) => {
      const next = { ...prev };
      delete next[workerId];
      return next;
    });
    try {
      const res = await onSyncWorker(workerId, mode);
      setSyncResults((prev) => ({ ...prev, [workerId]: res }));
    } catch (err: unknown) {
      setSyncErrors((prev) => ({
        ...prev,
        [workerId]: err instanceof Error ? err.message : 'Failed to sync origin refs',
      }));
    } finally {
      setSyncingWorkerId((curr) => (curr === workerId ? null : curr));
    }
  };

  const handleInterruptClick = async (workerId: string) => {
    if (!onInterruptWorker) return;
    setInterruptingWorkerId(workerId);
    try {
      const res = await onInterruptWorker(workerId);
      setCollabMessages((prev) => ({
        ...prev,
        [workerId]: res.interrupted
          ? 'Interrupted active turn cleanly (session preserved).'
          : 'No active turn running.',
      }));
    } catch (err: unknown) {
      setCollabMessages((prev) => ({
        ...prev,
        [workerId]: err instanceof Error ? err.message : 'Failed to interrupt worker',
      }));
    } finally {
      setInterruptingWorkerId((curr) => (curr === workerId ? null : curr));
    }
  };

  const handleSteerSubmit = async (e: React.FormEvent, workerId: string) => {
    e.preventDefault();
    const text = (steerDrafts[workerId] ?? '').trim();
    if (!text || !onSteerWorker) return;
    setSteeringWorkerId(workerId);
    try {
      const res = await onSteerWorker(workerId, text);
      setSteerDrafts((prev) => ({ ...prev, [workerId]: '' }));
      setSteerOpenWorkerId(null);
      setCollabMessages((prev) => ({
        ...prev,
        [workerId]: res.queued_next
          ? 'Interrupted active turn and prioritized steer prompt next.'
          : 'Steered agent onto new instruction cleanly.',
      }));
    } catch (err: unknown) {
      setCollabMessages((prev) => ({
        ...prev,
        [workerId]: err instanceof Error ? err.message : 'Failed to steer worker',
      }));
    } finally {
      setSteeringWorkerId((curr) => (curr === workerId ? null : curr));
    }
  };

  const handleQuickPromptSubmit = async (e: React.FormEvent, workerId: string) => {
    e.preventDefault();
    const text = (promptDrafts[workerId] ?? '').trim();
    if (!text || !onSendPrompt) return;
    setSendingPromptWorkerId(workerId);
    try {
      await onSendPrompt(workerId, text);
      setPromptDrafts((prev) => ({ ...prev, [workerId]: '' }));
    } finally {
      setSendingPromptWorkerId((curr) => (curr === workerId ? null : curr));
    }
  };

  const handleConfirmDelete = async (workerId: string, force = false) => {
    if (!onDeleteWorker) return;
    setDeletingWorkerId(workerId);
    try {
      if (force) {
        await onDeleteWorker(workerId, { force: true });
      } else {
        await onDeleteWorker(workerId);
      }
      setConfirmDeleteWorkerId(null);
      setUnpushedDeleteByWorker((prev) => {
        if (!prev[workerId]) return prev;
        const next = { ...prev };
        delete next[workerId];
        return next;
      });
    } catch (err: unknown) {
      const apiErr = err as { code?: string; status?: number; details?: UnpushedCommitsDetails };
      if (apiErr && apiErr.code === 'unpushed_commits_present' && apiErr.details) {
        setUnpushedDeleteByWorker((prev) => ({
          ...prev,
          [workerId]: apiErr.details!,
        }));
        setConfirmDeleteWorkerId(null);
      } else {
        throw err;
      }
    } finally {
      setDeletingWorkerId((curr) => (curr === workerId ? null : curr));
    }
  };

  const handlePullArtifactSubmit = async (e: React.FormEvent, workerId: string) => {
    e.preventDefault();
    const cleanPath = pullPathDraft.trim();
    if (!cleanPath) return;
    if (pullMode === 'folder') {
      if (!onPullArtifactsDir) return;
      setPullingArtifact(true);
      setArtifactsError(null);
      try {
        const pulledDir = await onPullArtifactsDir(workerId, cleanPath);
        setArtifactsByWorker((prev) => {
          const list = prev[workerId] ?? [];
          const incoming: WorkerArtifact[] = pulledDir.uploaded.map((item) => ({
            key: item.key,
            filename: item.filename,
            content_type: item.content_type,
            size_bytes: item.size_bytes,
            preview_url: item.preview_url,
            last_modified: new Date().toISOString(),
          }));
          const incomingKeys = new Set(incoming.map((i) => i.key));
          return {
            ...prev,
            [workerId]: [...incoming, ...list.filter((a) => !incomingKeys.has(a.key))],
          };
        });
        if (pulledDir.errors && pulledDir.errors.length > 0 && pulledDir.uploaded.length === 0) {
          setArtifactsError(pulledDir.errors[0].error);
        }
        setPullPathDraft('');
      } catch (err: unknown) {
        setArtifactsError(err instanceof Error ? err.message : 'Failed to pull folder from machine');
      } finally {
        setPullingArtifact(false);
      }
      return;
    }

    if (!onPullArtifact) return;
    setPullingArtifact(true);
    setArtifactsError(null);
    try {
      const pulled = await onPullArtifact(workerId, cleanPath);
      setArtifactsByWorker((prev) => {
        const list = prev[workerId] ?? [];
        const nextItem: WorkerArtifact = {
          key: pulled.key,
          filename: pulled.filename,
          content_type: pulled.content_type,
          size_bytes: pulled.size_bytes,
          preview_url: pulled.preview_url,
          last_modified: new Date().toISOString(),
        };
        return {
          ...prev,
          [workerId]: [nextItem, ...list.filter((a) => a.key !== pulled.key)],
        };
      });
      setPullPathDraft('');
    } catch (err: unknown) {
      setArtifactsError(err instanceof Error ? err.message : 'Failed to pull artifact from machine');
    } finally {
      setPullingArtifact(false);
    }
  };

  const handleToggleCompareImage = (art: WorkerArtifact, allArtifacts: WorkerArtifact[]) => {
    setCompareSelectedKeys((prev) => {
      if (prev.includes(art.key)) {
        return prev.filter((k) => k !== art.key);
      }
      const next = [...prev, art.key];
      if (next.length === 2) {
        const first = allArtifacts.find((a) => a.key === next[0]);
        const second = allArtifacts.find((a) => a.key === next[1]);
        if (first && second) {
          setComparePair([first, second]);
        }
        return next;
      }
      return next.slice(-2);
    });
  };

  const handleCopyLogs = async (entries: WorkerLogEntry[]) => {
    const text = entries.map((e) => `[${e.timestamp}] [${e.source}] ${e.message}`).join('\n');
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard) {
        await navigator.clipboard.writeText(text);
      }
      setCopiedLogs(true);
      window.setTimeout(() => setCopiedLogs(false), 1800);
    } catch {
      // Ignore clipboard permission errors
    }
  };

  const handleSpawnSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const parsedTtl = Number.parseInt(ttlIdleDraft, 10);
    const ttlIdleMinutes =
      Number.isFinite(parsedTtl) ? Math.min(120, Math.max(5, parsedTtl)) : spawnForm.ttl_idle_minutes;
    const customImage = spawnForm.image_id?.trim() || undefined;
    const resolvedModel =
      spawnModelChoice === '__custom__'
        ? spawnForm.model?.trim() || undefined
        : spawnModelChoice.trim() || spawnForm.model?.trim() || undefined;
    const resolvedEffort = spawnForm.effort?.trim() || undefined;
    const resolvedAutoPushBranch = spawnForm.auto_push_branch?.trim() || undefined;
    const parsedAutoPushInterval = Number.parseInt(autoPushIntervalDraft, 10);
    const resolvedAutoPushInterval =
      resolvedAutoPushBranch && Number.isFinite(parsedAutoPushInterval)
        ? Math.min(240, Math.max(0, parsedAutoPushInterval))
        : undefined;
    const resolvedAutoArtifactsDir = spawnForm.auto_collect_artifacts_dir?.trim() || undefined;
    const isDesktop = isWindowsDesktopPreset(spawnForm.preset);
    const resolvedRootDiskGb = isDesktop ? Math.min(2000, Math.max(150, spawnForm.root_disk_gb ?? 150)) : undefined;
    const resolvedDataDiskGb = isDesktop && (spawnForm.data_disk_gb ?? 0) > 0 ? spawnForm.data_disk_gb : undefined;
    const resolvedDataDiskType = resolvedDataDiskGb ? spawnForm.data_disk_type ?? 'st1' : undefined;
    onSpawnWorker({
      ...spawnForm,
      model: resolvedModel,
      effort: resolvedEffort,
      auto_push_branch: resolvedAutoPushBranch,
      auto_push_committed_only: resolvedAutoPushBranch ? Boolean(spawnForm.auto_push_committed_only ?? true) : false,
      auto_push_create_pr: resolvedAutoPushBranch ? Boolean(spawnForm.auto_push_create_pr) : false,
      auto_push_interval_minutes: resolvedAutoPushInterval,
      auto_collect_artifacts_dir: resolvedAutoArtifactsDir,
      root_disk_gb: resolvedRootDiskGb,
      data_disk_gb: resolvedDataDiskGb,
      data_disk_type: resolvedDataDiskType,
      image_id: customImage,
      ttl_idle_minutes: ttlIdleMinutes,
      project_id: activeProjectId,
    });
    setSpawnModalOpen(false);
    setTtlIdleDraft(String(ttlIdleMinutes));
    setSpawnForm((prev) => ({
      ...prev,
      image_id: '',
      ttl_idle_minutes: ttlIdleMinutes,
      name: `agent-${Math.floor(10 + Math.random() * 89)}`,
    }));
  };

  return (
    <section className="exorig-panel rounded-lg overflow-hidden">
      <div className="px-4 py-3.5 border-b border-white/[0.07] flex flex-wrap items-center justify-between gap-3 bg-white/[0.015]">
        <div className="flex items-center gap-2.5">
          <div className="h-7 w-7 rounded-md bg-white/[0.04] border border-white/[0.08] flex items-center justify-center text-cyan-400">
            <Server className="w-3.5 h-3.5" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-semibold text-white tracking-tight">Project Agents &amp; Cloud Machines</h2>
              <span className="text-[11px] font-mono tabular-nums px-1.5 py-0.5 rounded bg-white/[0.04] text-slate-300 border border-white/[0.08]">
                {activeCount} running
              </span>
            </div>
            <p className="text-xs text-slate-500">
              Auto-snapshots state on idle · Pauses compute while waiting on you
            </p>
          </div>
        </div>

        <button
          type="button"
          disabled={hardStopActive}
          onClick={() => setSpawnModalOpen(true)}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-cyan-400 hover:bg-cyan-300 disabled:opacity-40 text-slate-950 text-xs font-medium transition cursor-pointer"
        >
          <Plus className="w-3.5 h-3.5" />
          New Agent
        </button>
      </div>

      <div className="p-4 space-y-3">
        {workers.length > 0 && (
          <div className="inline-flex flex-wrap items-center gap-0.5 exorig-well p-0.5 rounded-md text-[11px] font-mono tabular-nums">
            {(
              [
                { id: 'active', label: `Active (${activeCount})` },
                { id: 'stopped', label: `Stopped (${stoppedCount})` },
                { id: 'all', label: `All (${workers.length})` },
              ] as Array<{ id: WorkerFilterTab; label: string }>
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                aria-pressed={workerFilter === tab.id}
                onClick={() => setWorkerFilter(tab.id)}
                className={`px-2.5 py-1 rounded transition cursor-pointer ${
                  workerFilter === tab.id
                    ? 'bg-cyan-400/15 text-cyan-100 border border-cyan-400/35'
                    : 'text-slate-400 hover:text-slate-200 border border-transparent'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        )}

        {workers.length === 0 ? (
          <div className="rounded-lg border border-dashed border-white/[0.1] bg-[#080A0F]/60 p-8 text-center space-y-2.5">
            <Server className="w-6 h-6 text-slate-500 mx-auto" />
            <div className="text-xs font-medium text-slate-300">No cloud agents running</div>
            <p className="text-xs text-slate-500 max-w-xs mx-auto">
              Launch a 4c8g, 8c16g, GPU, or Windows Desktop machine with your chosen coding agent.
            </p>
            <button
              type="button"
              disabled={hardStopActive}
              onClick={() => setSpawnModalOpen(true)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-cyan-400 hover:bg-cyan-300 text-slate-950 text-xs font-medium transition cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              Launch First Agent
            </button>
          </div>
        ) : visibleWorkers.length === 0 ? (
          <div
            data-testid="workers-empty-active"
            className="rounded-lg border border-dashed border-white/[0.1] bg-[#080A0F]/60 p-6 text-center space-y-3"
          >
            <div className="text-xs font-medium text-slate-200">
              {workerFilter === 'active'
                ? 'All quiet · 0 active cloud machines'
                : `No ${workerFilter} agents in this view.`}
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2">
              {workerFilter === 'active' && stoppedCount > 0 && (
                <button
                  type="button"
                  onClick={() => setWorkerFilter('stopped')}
                  className="px-3 py-1.5 rounded-md border border-white/[0.12] bg-white/[0.04] hover:bg-white/[0.08] text-xs font-mono text-slate-200 transition cursor-pointer"
                >
                  View {stoppedCount} Stopped
                </button>
              )}
              <button
                type="button"
                disabled={hardStopActive}
                onClick={() => setSpawnModalOpen(true)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-cyan-400 hover:bg-cyan-300 disabled:opacity-40 text-slate-950 text-xs font-medium transition cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                New Agent
              </button>
            </div>
          </div>
        ) : (
          <div className="max-h-[760px] overflow-y-auto pr-1 space-y-2.5">
          {activeForemen.length > 0 && (
            <div
              data-testid="studio-foreman-topology"
              className="rounded-lg border border-violet-400/35 bg-gradient-to-b from-violet-500/[0.08] to-transparent p-3 space-y-2"
            >
              <div className="flex items-center justify-between gap-2 text-[10px] font-mono uppercase tracking-wider text-violet-300">
                <span className="inline-flex items-center gap-1.5">
                  <Crown className="w-3 h-3 text-violet-300" />
                  Cloud Foreman Command Node
                </span>
                <span className="text-slate-400">
                  Orchestrating {activeNonForemen.length} active{' '}
                  {activeNonForemen.length === 1 ? 'machine' : 'machines'}
                </span>
              </div>
              {activeNonForemen.length > 0 && (
                <svg
                  data-testid="foreman-topology-lines"
                  viewBox="0 0 320 26"
                  className="w-full h-5 overflow-visible"
                  aria-hidden="true"
                >
                  <path
                    d="M160 0 V10 M160 10 C160 18 60 10 60 26 M160 10 V26 M160 10 C160 18 260 10 260 26"
                    fill="none"
                    stroke="rgba(167, 139, 250, 0.45)"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                  />
                  <circle cx="160" cy="10" r="2.5" fill="#A78BFA" />
                </svg>
              )}
            </div>
          )}

          {orderedVisibleWorkers.map((worker) => {
            const st = STATE_STYLES[worker.state];
            const runtimeStr = formatRuntimeDuration(worker.total_billed_seconds, worker.uptime_minutes);
            const rawLogs = logsByWorker[worker.worker_id] ?? [];
            const filteredLogs =
              logSourceFilter === 'all'
                ? rawLogs
                : rawLogs.filter((entry) => entry.source.toLowerCase() === logSourceFilter);
            const workerArtifacts = artifactsByWorker[worker.worker_id] ?? [];
            const pushedPrUrl = pushResults[worker.worker_id]?.pr_url ?? worker.last_pr_url;
            const pushedBranch = pushResults[worker.worker_id]?.branch ?? worker.last_pushed_branch;
            const active = isWorkerActive(worker) && worker.state !== 'unreachable';
            const detailsOpen = Boolean(expandedDetailsByWorker[worker.worker_id]);
            const moreOpen = openMoreWorkerId === worker.worker_id;
            const messageDrawerOpen = steerOpenWorkerId === worker.worker_id;
            const hasFullPromptText = Boolean(
              worker.active_prompt?.prompt ||
                worker.active_prompt?.preview ||
                (worker.current_task && worker.current_task !== 'Ready for instructions'),
            );
            const compactActivityText =
              worker.active_prompt?.preview ||
              worker.active_prompt?.prompt ||
              worker.current_task ||
              '';
            const badge = providerBadgeInfo(worker.actual_provider);
            const brand = AGENT_BRAND[worker.agent] ?? AGENT_BRAND['claude-code'];
            const hwChip = hardwareChipInfo(worker);
            const liveBeaconLabel =
              worker.state === 'running'
                ? worker.active_turn
                  ? 'Working'
                  : 'Idle'
                : st.label;
            const rateChip =
              worker.state === 'unreachable'
                ? '$0.00/h (billing stopped)'
                : worker.gpu_paused
                  ? '$0.00/h (paused)'
                  : `$${worker.hourly_rate_usd.toFixed(2)}/h`;

            return (
              <motion.div
                key={worker.worker_id}
                layout
                transition={{ duration: DURATION_PANEL, ease: EXORIG_EASE }}
                data-testid={`worker-card-${worker.worker_id}`}
                className={`exorig-worker-tile rounded-lg p-3 space-y-2.5 ${
                  worker.role === 'foreman'
                    ? 'border-violet-400/50 bg-violet-500/[0.04]'
                    : active
                      ? 'exorig-worker-tile-active'
                      : ''
                }`}
              >
                {/* Row 1: Agent Logo Medallion + Title + Role/State Beacon */}
                <div className="flex flex-wrap items-start justify-between gap-2.5">
                  <div className="flex items-start gap-2.5 min-w-0 flex-1">
                    {/* Prominent Agent Logo Medallion */}
                    <div
                      data-testid={`worker-agent-medallion-${worker.worker_id}`}
                      style={worker.active_turn ? { boxShadow: brand.glowStyle } : undefined}
                      className={`relative h-9 w-9 rounded-lg border flex items-center justify-center shrink-0 transition ${brand.bgCls} ${brand.ringCls}`}
                    >
                      <AgentLogo agent={worker.agent} size={20} />
                      <span
                        title={liveBeaconLabel}
                        className={`absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full border-2 border-[#0B0E14] ${st.dot} ${
                          worker.state === 'running' && worker.active_turn ? 'exorig-pulse-ring' : ''
                        }`}
                      />
                    </div>

                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-xs font-semibold tracking-tight text-white truncate max-w-[180px]">
                          {worker.name}
                        </span>
                        {worker.role === 'foreman' && (
                          <span
                            data-testid={`worker-role-badge-${worker.worker_id}`}
                            className="inline-flex items-center gap-1 text-[10px] font-mono font-semibold px-1.5 py-0.5 rounded bg-violet-500/20 border border-violet-400/50 text-violet-200"
                          >
                            <Crown className="w-2.5 h-2.5" />
                            Foreman
                          </span>
                        )}
                        <span className="text-[10px] font-mono text-slate-500">
                          {worker.worker_id}
                        </span>
                      </div>

                      {/* Visual Hardware Chassis Strip */}
                      <div
                        data-testid={`worker-chassis-${worker.worker_id}`}
                        className="flex flex-wrap items-center gap-1.5 text-[10px] font-mono tabular-nums"
                      >
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-white/[0.04] border border-white/[0.08] text-slate-300">
                          <OsLogo os={worker.spec.os} size={11} className="text-slate-300" />
                          <span className="capitalize">{worker.spec.os}</span>
                        </span>
                        <span
                          data-testid={
                            hwChip.isGpu
                              ? `worker-gpu-chip-${worker.worker_id}`
                              : `worker-cpu-chip-${worker.worker_id}`
                          }
                          className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border ${
                            hwChip.isGpu
                              ? 'bg-emerald-500/12 border-emerald-400/40 text-emerald-200'
                              : 'bg-white/[0.04] border-white/[0.09] text-slate-200'
                          }`}
                        >
                          <Cpu className={`w-2.5 h-2.5 ${hwChip.isGpu ? 'text-emerald-400' : 'text-cyan-400'}`} />
                          {hwChip.label}
                        </span>
                        <span className="px-1.5 py-0.5 rounded bg-white/[0.03] border border-white/[0.08] text-slate-300">
                          {badge ? `${badge.label} · ` : ''}
                          {worker.spec.pricing === 'spot' ? 'Spot' : 'On-Demand'} · {rateChip}
                        </span>
                      </div>
                    </div>
                  </div>

                  <span
                    className={`inline-flex items-center gap-1 text-[10px] font-mono px-2 py-0.5 rounded border shrink-0 ${st.badge}`}
                  >
                    <span className={`h-1.5 w-1.5 rounded-full ${st.dot}`} />
                    {st.label}
                  </span>
                </div>

                {/* Row 2: Crisp Monospace Telemetry Strip + Visual TTL Progress Gauge */}
                <div className="flex flex-wrap items-center gap-1.5 text-[10px] font-mono tabular-nums text-slate-400">
                  <span className="text-slate-200">{worker.agent}</span>
                  {(worker.model || worker.effort) && (
                    <span
                      data-testid={`worker-model-badge-${worker.worker_id}`}
                      className="px-1.5 py-0.5 rounded bg-white/[0.04] border border-white/[0.08] text-slate-300"
                    >
                      {[worker.model, worker.effort].filter(Boolean).join(' · ')}
                    </span>
                  )}
                  <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-white/[0.03] border border-white/[0.08] text-slate-300">
                    <Clock className="w-2.5 h-2.5 text-slate-500" />
                    {runtimeStr}
                  </span>
                  {worker.state === 'running' && worker.deadline_at && (() => {
                    const ttl = formatRemainingTtlMinutes(worker.deadline_at);
                    if (!ttl) return null;
                    const isLow = ttl.minutes <= 15 || Boolean(worker.ttl_warning_sent_at);
                    const maxMins = Math.max(30, worker.spec.ttl_max_minutes || 240);
                    const pctRemaining = Math.max(4, Math.min(100, Math.round((ttl.minutes / maxMins) * 100)));
                    return (
                      <span className="inline-flex items-center gap-1">
                        <span
                          data-testid={`worker-ttl-badge-${worker.worker_id}`}
                          title={`Deadline: ${worker.deadline_at}`}
                          className={`inline-flex items-center gap-1.5 px-1.5 py-0.5 rounded border ${
                            isLow
                              ? 'bg-amber-500/15 border-amber-500/45 text-amber-200'
                              : 'bg-white/[0.03] border-white/[0.08] text-slate-300'
                          }`}
                        >
                          <Clock className={`w-2.5 h-2.5 ${isLow ? 'text-amber-400' : 'text-cyan-400'}`} />
                          <span>{ttl.label}</span>
                          <ScaleBar
                            ratio={pctRemaining / 100}
                            data-testid={`worker-ttl-gauge-${worker.worker_id}`}
                            trackClassName="inline-block w-10 h-1.5 rounded-full bg-white/[0.08] overflow-hidden"
                            barClassName={isLow ? 'bg-amber-400' : 'bg-cyan-400'}
                          />
                        </span>
                        {onExtendWorkerTtl && (
                          <button
                            type="button"
                            data-testid={`worker-extend-ttl-${worker.worker_id}`}
                            disabled={extendingTtlId === worker.worker_id}
                            onClick={() => {
                              setExtendingTtlId(worker.worker_id);
                              void onExtendWorkerTtl(worker.worker_id, 120).finally(() =>
                                setExtendingTtlId((cur) => (cur === worker.worker_id ? null : cur)),
                              );
                            }}
                            title="Extend worker deadline by +2 hours"
                            className="px-1.5 py-0.5 rounded border border-cyan-400/35 bg-cyan-400/[0.08] hover:bg-cyan-400/20 text-cyan-200 disabled:opacity-40 cursor-pointer"
                          >
                            +2h
                          </button>
                        )}
                      </span>
                    );
                  })()}
                  {worker.estimated_cost_usd !== undefined && (
                    <span className="px-1.5 py-0.5 rounded bg-white/[0.03] border border-white/[0.08] text-cyan-300">
                      Est. {formatUsd(worker.estimated_cost_usd)}
                    </span>
                  )}
                  <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-white/[0.03] border border-white/[0.08] text-slate-300">
                    <Layers className="w-2.5 h-2.5 text-slate-400" />
                    snap #{worker.snapshot_seq}
                  </span>
                  {((worker.spec.data_disk_gb ?? 0) > 0 || (worker.spec.root_disk_gb ?? 0) > 150) && (
                    <span
                      data-testid={`worker-disk-badge-${worker.worker_id}`}
                      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-white/[0.03] border border-white/[0.08] text-slate-300"
                    >
                      <HardDrive className="w-2.5 h-2.5 text-cyan-400" />
                      C: {formatDiskBadgeSize(worker.spec.root_disk_gb ?? 150)}
                      {(worker.spec.data_disk_gb ?? 0) > 0
                        ? ` · D: ${formatDiskBadgeSize(worker.spec.data_disk_gb!)} ${worker.spec.data_disk_type ?? 'st1'}`
                        : ''}
                    </span>
                  )}
                  {(worker.prompt_queue?.length ?? 0) > 0 && (
                    <span
                      data-testid={`worker-queue-badge-${worker.worker_id}`}
                      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-cyan-400/[0.08] border border-cyan-400/30 text-cyan-300"
                    >
                      {worker.prompt_queue!.length} queued
                    </span>
                  )}
                  {worker.last_push_status === 'pushed' && (
                    <span
                      data-testid={`worker-push-status-${worker.worker_id}`}
                      className="px-1.5 py-0.5 rounded bg-emerald-500/12 border border-emerald-500/30 text-emerald-300"
                    >
                      Pushed
                    </span>
                  )}
                  {worker.last_push_status === 'no_changes' && (
                    <span
                      data-testid={`worker-push-status-${worker.worker_id}`}
                      className="px-1.5 py-0.5 rounded bg-white/[0.04] border border-white/[0.1] text-slate-300"
                    >
                      Up to date
                    </span>
                  )}
                  {worker.last_push_status === 'failed' && (
                    <span
                      data-testid={`worker-push-status-${worker.worker_id}`}
                      title={worker.last_push_error || 'Last push failed'}
                      className="px-1.5 py-0.5 rounded bg-rose-500/12 border border-rose-500/35 text-rose-300"
                    >
                      Push failed
                    </span>
                  )}
                  {pushedPrUrl ? (
                    <a
                      href={pushedPrUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-500/[0.08] border border-emerald-500/25 text-emerald-300 hover:border-emerald-400/50 transition"
                    >
                      <GitPullRequest className="w-2.5 h-2.5" />
                      {pushedBranch || 'Open PR'}
                      <ExternalLink className="w-2.5 h-2.5" />
                    </a>
                  ) : pushedBranch ? (
                    <span className="px-1.5 py-0.5 rounded bg-white/[0.03] border border-white/[0.08] text-emerald-300">
                      {pushedBranch}
                    </span>
                  ) : null}
                </div>

                {/* Row 3: Collapsed Single-Line Activity Strip + On-Demand Details Toggle */}
                {hasFullPromptText && (
                  <div className="space-y-1.5">
                    <div
                      data-testid={
                        worker.active_prompt
                          ? `worker-active-prompt-${worker.worker_id}`
                          : `worker-activity-strip-${worker.worker_id}`
                      }
                      className={`rounded-md px-2.5 py-1.5 text-[11px] flex items-center justify-between gap-2 ${
                        worker.active_prompt
                          ? 'border border-cyan-400/25 bg-cyan-400/[0.05] text-cyan-100'
                          : 'exorig-well text-slate-400'
                      }`}
                    >
                      <span className="truncate min-w-0">
                        {worker.active_prompt && (
                          <span className="font-mono text-[10px] uppercase tracking-wider text-cyan-300 mr-1.5">
                            Running
                            {worker.active_prompt.elapsed_sec !== undefined
                              ? ` (${formatRuntimeDuration(worker.active_prompt.elapsed_sec)})`
                              : ''}
                            :
                          </span>
                        )}
                        {truncatePreview(compactActivityText, 88)}
                      </span>
                      <button
                        type="button"
                        data-testid={`worker-details-toggle-${worker.worker_id}`}
                        onClick={() =>
                          setExpandedDetailsByWorker((prev) => ({
                            ...prev,
                            [worker.worker_id]: !prev[worker.worker_id],
                          }))
                        }
                        className="inline-flex items-center gap-0.5 text-[10px] font-mono text-cyan-400 hover:text-cyan-300 shrink-0 cursor-pointer"
                      >
                        {detailsOpen ? 'Hide' : 'Details'}
                        {detailsOpen ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
                      </button>
                    </div>

                    {detailsOpen && (
                      <div
                        data-testid={`worker-details-drawer-${worker.worker_id}`}
                        className="exorig-well rounded-md p-2.5 space-y-2 text-[11px] text-slate-300"
                      >
                        {worker.active_prompt && (
                          <div className="space-y-0.5">
                            <div className="font-mono text-[10px] uppercase tracking-wider text-cyan-300">
                              Active Prompt
                            </div>
                            <p className="whitespace-pre-wrap break-words leading-relaxed">
                              {worker.active_prompt.prompt || worker.active_prompt.preview}
                            </p>
                          </div>
                        )}
                        {worker.current_task &&
                          worker.current_task !== worker.active_prompt?.prompt && (
                            <div className="space-y-0.5">
                              <div className="font-mono text-[10px] uppercase tracking-wider text-slate-500">
                                Objective / Task
                              </div>
                              <p className="whitespace-pre-wrap break-words leading-relaxed">
                                {worker.current_task}
                              </p>
                            </div>
                          )}
                        {(worker.prompt_queue?.length ?? 0) > 0 && (
                          <div className="space-y-1 pt-1 border-t border-white/[0.06]">
                            <div className="font-mono text-[10px] uppercase tracking-wider text-slate-500">
                              Queued ({worker.prompt_queue!.length})
                            </div>
                            {worker.prompt_queue!.map((q, idx) => (
                              <div key={q.id || idx} className="font-mono text-[10px] text-slate-400">
                                #{idx + 1} {q.prompt}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {worker.state === 'unreachable' && (
                  <div
                    data-testid={`worker-unreachable-banner-${worker.worker_id}`}
                    className="rounded-md border border-rose-500/35 bg-rose-500/[0.08] px-3 py-2 text-[11px] text-rose-200 flex items-start gap-2"
                  >
                    <AlertTriangle className="w-3.5 h-3.5 text-rose-400 shrink-0 mt-0.5" />
                    <div>
                      <span className="font-semibold text-rose-100">Machine unreachable · Billing stopped: </span>
                      <span>
                        {worker.error_message ||
                          'Health checks failed 3 consecutive times. Resume from latest snapshot or stop cleanly.'}
                      </span>
                    </div>
                  </div>
                )}

                {worker.error_message && worker.state !== 'unreachable' && (
                  <div className="rounded-md border border-rose-500/30 bg-rose-500/[0.08] px-3 py-2 text-[11px] text-rose-200">
                    {worker.error_message}
                  </div>
                )}

                {worker.last_snapshot_error && (
                  <div className="rounded-md border border-amber-500/30 bg-amber-500/[0.08] px-3 py-2 text-[11px] text-amber-200 flex items-start gap-2">
                    <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
                    <div>
                      <span className="font-semibold text-amber-100">Snapshot warning: </span>
                      <span>{worker.last_snapshot_error}</span>
                    </div>
                  </div>
                )}

                {/* Row 4: Compact Primary Action Dock + More ▾ Toggle */}
                <div className="flex flex-wrap items-center gap-1.5 pt-2 border-t border-white/[0.06]">
                  {(worker.spec.display === 'virtual-gui' || worker.spec.os === 'windows') && (
                    <button
                      type="button"
                      disabled={worker.state !== 'running'}
                      onClick={() => onOpenDesktop(worker)}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-cyan-400 hover:bg-cyan-300 disabled:bg-white/[0.04] disabled:text-slate-500 text-slate-950 font-medium text-xs transition cursor-pointer"
                    >
                      <Monitor className="w-3 h-3" />
                      Open Desktop
                    </button>
                  )}

                  {onFetchWorkerLogs && (
                    <button
                      type="button"
                      onClick={() =>
                        setOpenLogsWorkerId((curr) => (curr === worker.worker_id ? null : worker.worker_id))
                      }
                      className={`inline-flex items-center gap-1 px-2 py-1 rounded-md border text-xs font-medium transition cursor-pointer ${
                        openLogsWorkerId === worker.worker_id
                          ? 'bg-white/[0.09] border-white/[0.2] text-white'
                          : 'bg-white/[0.03] hover:bg-white/[0.06] border-white/[0.08] text-slate-300 hover:text-white'
                      }`}
                    >
                      <ScrollText className="w-3 h-3 text-slate-400" />
                      Logs
                    </button>
                  )}

                  {onListArtifacts && (
                    <button
                      type="button"
                      onClick={() =>
                        setOpenArtifactsWorkerId((curr) => (curr === worker.worker_id ? null : worker.worker_id))
                      }
                      className={`inline-flex items-center gap-1 px-2 py-1 rounded-md border text-xs font-medium transition cursor-pointer ${
                        openArtifactsWorkerId === worker.worker_id
                          ? 'bg-white/[0.09] border-white/[0.2] text-white'
                          : 'bg-white/[0.03] hover:bg-white/[0.06] border-white/[0.08] text-slate-300 hover:text-white'
                      }`}
                    >
                      <ImageIcon className="w-3 h-3 text-slate-400" />
                      Artifacts
                    </button>
                  )}

                  {worker.state === 'running' && (onSendPrompt || onSteerWorker || onQueuePrompt) && (
                    <button
                      type="button"
                      data-testid={`worker-message-toggle-${worker.worker_id}`}
                      disabled={hardStopActive}
                      onClick={() =>
                        setSteerOpenWorkerId((curr) => (curr === worker.worker_id ? null : worker.worker_id))
                      }
                      className={`inline-flex items-center gap-1 px-2 py-1 rounded-md border text-xs font-medium transition cursor-pointer ${
                        messageDrawerOpen
                          ? 'bg-cyan-400/15 border-cyan-400/60 text-cyan-200'
                          : 'bg-white/[0.03] hover:bg-white/[0.06] border-white/[0.08] text-cyan-300'
                      }`}
                    >
                      <MessageSquare className="w-3 h-3" />
                      Message / Steer
                    </button>
                  )}

                  {worker.state !== 'stopped' && worker.state !== 'unreachable' && onPushWorker && (
                    <button
                      type="button"
                      title="Push committed changes to branch (opt into Open PR in More)"
                      disabled={pushingWorkerId === worker.worker_id}
                      onClick={() => void handlePushBranch(worker.worker_id)}
                      className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-white/[0.04] hover:bg-white/[0.08] border border-white/[0.1] text-slate-200 text-xs font-medium disabled:opacity-50 transition cursor-pointer"
                    >
                      {pushingWorkerId === worker.worker_id ? (
                        <Loader2 className="w-3 h-3 animate-spin" />
                      ) : (
                        <GitPullRequest className="w-3 h-3 text-emerald-400" />
                      )}
                      {pushingWorkerId === worker.worker_id
                        ? 'Pushing...'
                        : pushOpenPrByWorker[worker.worker_id]
                          ? 'Push + PR'
                          : 'Push'}
                    </button>
                  )}

                  {(worker.state === 'stopped' || worker.state === 'unreachable') && (
                    <button
                      type="button"
                      disabled={hardStopActive}
                      onClick={() => onResumeWorker(worker.worker_id)}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-cyan-400 hover:bg-cyan-300 text-slate-950 text-xs font-medium disabled:opacity-40 transition cursor-pointer"
                    >
                      <Play className="w-3 h-3" />
                      Resume
                    </button>
                  )}

                  {/* Secondary Controls Popover Toggle */}
                  <button
                    type="button"
                    data-testid={`worker-more-toggle-${worker.worker_id}`}
                    onClick={() =>
                      setOpenMoreWorkerId((curr) => (curr === worker.worker_id ? null : worker.worker_id))
                    }
                    className={`inline-flex items-center gap-1 px-2 py-1 rounded-md border text-xs font-medium transition cursor-pointer ${
                      moreOpen
                        ? 'bg-white/[0.09] border-white/[0.2] text-white'
                        : 'bg-white/[0.02] hover:bg-white/[0.06] border-white/[0.08] text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    <MoreHorizontal className="w-3 h-3" />
                    More
                  </button>

                  {worker.state === 'stopped' ? (
                    <div className="ml-auto flex items-center gap-1.5">
                      {onDeleteWorker &&
                        (confirmDeleteWorkerId === worker.worker_id ? (
                          <div className="inline-flex items-center gap-1 rounded-md border border-rose-500/35 bg-rose-500/[0.08] px-1.5 py-0.5 text-[11px]">
                            <button
                              type="button"
                              disabled={deletingWorkerId === worker.worker_id}
                              onClick={() => void handleConfirmDelete(worker.worker_id)}
                              className="px-2 py-0.5 rounded bg-rose-500 hover:bg-rose-400 text-slate-950 font-semibold cursor-pointer"
                            >
                              {deletingWorkerId === worker.worker_id ? 'Deleting...' : 'Confirm'}
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteWorkerId(null)}
                              className="px-1.5 py-0.5 text-slate-300 hover:text-white cursor-pointer"
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteWorkerId(worker.worker_id)}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-white/[0.02] hover:bg-rose-500/[0.1] border border-white/[0.08] hover:border-rose-500/35 text-slate-400 hover:text-rose-300 text-xs font-medium transition cursor-pointer"
                          >
                            <Trash2 className="w-3 h-3" />
                            Delete
                          </button>
                        ))}
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => onStopWorker(worker.worker_id)}
                      className="ml-auto inline-flex items-center gap-1 px-2 py-1 rounded-md bg-white/[0.02] hover:bg-rose-500/[0.1] border border-white/[0.08] hover:border-rose-500/35 text-slate-400 hover:text-rose-300 text-xs font-medium transition cursor-pointer"
                    >
                      <Square className="w-3 h-3" />
                      Stop
                    </button>
                  )}
                </div>

                {/* Secondary Controls Row (opened via More ▾) */}
                <AnimatePresence initial={false}>
                  {moreOpen && (
                    <motion.div
                      key={`more-${worker.worker_id}`}
                      data-testid={`worker-more-menu-${worker.worker_id}`}
                      initial={{ opacity: 0, scale: 0.97, y: -4 }}
                      animate={{ opacity: 1, scale: 1, y: 0 }}
                      exit={{ opacity: 0, scale: 0.97, y: -4 }}
                      transition={{ duration: DURATION_MENU, ease: EXORIG_EASE }}
                      style={{ transformOrigin: 'top right' }}
                      className="exorig-well rounded-md px-2.5 py-2 flex flex-wrap items-center gap-1.5 text-xs"
                    >
                    {worker.state !== 'stopped' && worker.state !== 'unreachable' && onPushWorker && (
                      <label className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md border border-white/[0.08] bg-white/[0.03] text-slate-300 text-[11px] cursor-pointer">
                        <input
                          type="checkbox"
                          aria-label={`Open PR on push for ${worker.name}`}
                          data-testid={`worker-push-pr-toggle-${worker.worker_id}`}
                          checked={Boolean(pushOpenPrByWorker[worker.worker_id])}
                          onChange={(e) =>
                            setPushOpenPrByWorker((prev) => ({
                              ...prev,
                              [worker.worker_id]: e.target.checked,
                            }))
                          }
                          className="rounded border-white/[0.15] bg-[#0E1218]"
                        />
                        Open PR on push
                      </label>
                    )}

                    {worker.state === 'running' && onInterruptWorker && (
                      <button
                        type="button"
                        disabled={interruptingWorkerId === worker.worker_id}
                        onClick={() => void handleInterruptClick(worker.worker_id)}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-amber-500/12 hover:bg-amber-500/20 border border-amber-500/35 text-amber-200 text-xs font-medium disabled:opacity-40 transition cursor-pointer"
                      >
                        {interruptingWorkerId === worker.worker_id ? (
                          <Loader2 className="w-3 h-3 animate-spin" />
                        ) : (
                          <Pause className="w-3 h-3" />
                        )}
                        Interrupt
                      </button>
                    )}

                    {worker.state === 'running' && onSyncWorker && (
                      <div className="inline-flex items-center rounded-md border border-white/[0.08] bg-white/[0.03] overflow-hidden text-xs font-medium">
                        <button
                          type="button"
                          disabled={syncingWorkerId === worker.worker_id}
                          onClick={() => void handleSyncMain(worker.worker_id, 'fetch')}
                          className="inline-flex items-center gap-1 px-2 py-1 hover:bg-white/[0.06] text-slate-200 hover:text-white disabled:opacity-40 transition cursor-pointer"
                        >
                          {syncingWorkerId === worker.worker_id ? (
                            <Loader2 className="w-3 h-3 animate-spin text-cyan-400" />
                          ) : (
                            <RefreshCw className="w-3 h-3 text-cyan-400" />
                          )}
                          Fetch
                        </button>
                        <button
                          type="button"
                          disabled={syncingWorkerId === worker.worker_id}
                          onClick={() => void handleSyncMain(worker.worker_id, 'merge')}
                          className="px-2 py-1 border-l border-white/[0.08] hover:bg-white/[0.06] text-slate-300 hover:text-cyan-200 disabled:opacity-40 transition cursor-pointer"
                        >
                          Merge main
                        </button>
                      </div>
                    )}

                    {worker.state !== 'stopped' && onQueuePrompt && (
                      <button
                        type="button"
                        onClick={() =>
                          setOpenQueueWorkerId((curr) => (curr === worker.worker_id ? null : worker.worker_id))
                        }
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-white/[0.03] hover:bg-white/[0.06] border border-white/[0.08] text-slate-300 hover:text-white text-xs font-medium transition cursor-pointer"
                      >
                        Queue{(worker.prompt_queue?.length ?? 0) > 0 ? ` (${worker.prompt_queue!.length})` : ''}
                      </button>
                    )}

                    <button
                      type="button"
                      disabled={hardStopActive}
                      onClick={() => openSwitchModal(worker)}
                      className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-white/[0.03] hover:bg-white/[0.06] border border-white/[0.08] text-slate-300 hover:text-white text-xs font-medium disabled:opacity-40 transition cursor-pointer"
                    >
                      <RefreshCw className="w-3 h-3 text-slate-400" />
                      Switch Agent
                    </button>

                    {worker.state !== 'stopped' && onDeleteWorker && (
                      <button
                        type="button"
                        data-testid={`worker-more-delete-${worker.worker_id}`}
                        disabled={deletingWorkerId === worker.worker_id}
                        onClick={() => void handleConfirmDelete(worker.worker_id, false)}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-white/[0.02] hover:bg-rose-500/[0.12] border border-white/[0.08] hover:border-rose-500/40 text-slate-400 hover:text-rose-300 text-xs font-medium disabled:opacity-40 transition cursor-pointer"
                      >
                        <Trash2 className="w-3 h-3" />
                        Delete
                      </button>
                    )}
                    </motion.div>
                  )}
                </AnimatePresence>

                {/* Unpushed Commits Guard Warning on Delete (409 unpushed_commits_present) */}
                {unpushedDeleteByWorker[worker.worker_id] && (
                  <div
                    data-testid={`worker-unpushed-delete-warning-${worker.worker_id}`}
                    className="rounded-md border border-amber-500/40 bg-amber-500/[0.08] p-3 space-y-2 text-xs"
                  >
                    <div className="flex items-start gap-2 text-amber-200">
                      <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                      <div className="space-y-1 min-w-0">
                        <div className="font-semibold text-amber-100">
                          {unpushedDeleteByWorker[worker.worker_id].count} unpushed commit
                          {unpushedDeleteByWorker[worker.worker_id].count === 1 ? '' : 's'} on{' '}
                          <span className="font-mono">
                            {unpushedDeleteByWorker[worker.worker_id].branch || 'HEAD'}
                          </span>
                        </div>
                        <p className="text-[11px] text-amber-200/85">
                          Push this branch first to preserve work, or force delete to discard these local commits permanently.
                        </p>
                      </div>
                    </div>
                    {unpushedDeleteByWorker[worker.worker_id].commits.length > 0 && (
                      <ul className="rounded bg-[#080A0F]/80 border border-white/[0.08] px-2.5 py-1.5 space-y-1 font-mono text-[10px] text-slate-200">
                        {unpushedDeleteByWorker[worker.worker_id].commits.slice(0, 8).map((c) => (
                          <li key={c.hash || c.short_hash} className="truncate">
                            <span className="text-amber-300 mr-2">{c.short_hash || c.hash.slice(0, 7)}</span>
                            <span>{c.subject}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                    <div className="flex flex-wrap items-center justify-end gap-2">
                      <button
                        type="button"
                        onClick={() =>
                          setUnpushedDeleteByWorker((prev) => {
                            const next = { ...prev };
                            delete next[worker.worker_id];
                            return next;
                          })
                        }
                        className="px-2.5 py-1 rounded-md border border-white/[0.1] bg-white/[0.03] text-slate-300 hover:text-white text-[11px] cursor-pointer"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        data-testid={`worker-force-delete-${worker.worker_id}`}
                        disabled={deletingWorkerId === worker.worker_id}
                        onClick={() => void handleConfirmDelete(worker.worker_id, true)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-rose-500 hover:bg-rose-400 text-slate-950 font-semibold text-[11px] disabled:opacity-40 cursor-pointer"
                      >
                        {deletingWorkerId === worker.worker_id ? 'Deleting...' : 'Force Delete (discard commits)'}
                      </button>
                    </div>
                  </div>
                )}

                {/* On-Demand Message / Steer / Queue Drawer (Zero permanent clutter on cards!) */}
                {messageDrawerOpen && (
                  <div
                    data-testid={`worker-message-drawer-${worker.worker_id}`}
                    className="exorig-well rounded-md p-2.5 space-y-2"
                  >
                    {onSendPrompt && (
                      <form
                        onSubmit={(e) => void handleQuickPromptSubmit(e, worker.worker_id)}
                        className="flex items-center gap-2"
                      >
                        <input
                          type="text"
                          aria-label={`Quick prompt for ${worker.name}`}
                          value={promptDrafts[worker.worker_id] ?? ''}
                          onChange={(e) =>
                            setPromptDrafts((prev) => ({ ...prev, [worker.worker_id]: e.target.value }))
                          }
                          disabled={hardStopActive || sendingPromptWorkerId === worker.worker_id}
                          placeholder="Send follow-up instruction..."
                          className="flex-1 px-2.5 py-1.5 rounded-md bg-[#0E1218] border border-white/[0.1] text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/70"
                        />
                        <button
                          type="submit"
                          disabled={
                            hardStopActive ||
                            sendingPromptWorkerId === worker.worker_id ||
                            !(promptDrafts[worker.worker_id] ?? '').trim()
                          }
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md bg-cyan-400 hover:bg-cyan-300 disabled:opacity-40 text-slate-950 text-xs font-medium transition cursor-pointer shrink-0"
                        >
                          {sendingPromptWorkerId === worker.worker_id ? (
                            <Loader2 className="w-3 h-3 animate-spin" />
                          ) : (
                            <Send className="w-3 h-3" />
                          )}
                          Send
                        </button>
                      </form>
                    )}

                    {onSteerWorker && (
                      <form
                        data-testid={`worker-steer-form-${worker.worker_id}`}
                        onSubmit={(e) => void handleSteerSubmit(e, worker.worker_id)}
                        className="flex items-center gap-2"
                      >
                        <input
                          type="text"
                          aria-label={`Steer prompt for ${worker.name}`}
                          value={steerDrafts[worker.worker_id] ?? ''}
                          onChange={(e) =>
                            setSteerDrafts((prev) => ({ ...prev, [worker.worker_id]: e.target.value }))
                          }
                          disabled={hardStopActive || steeringWorkerId === worker.worker_id}
                          placeholder="Interrupt active turn & steer immediately..."
                          className="flex-1 px-2.5 py-1.5 rounded-md bg-[#0E1218] border border-amber-400/30 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-amber-400/70"
                        />
                        <button
                          type="submit"
                          disabled={
                            hardStopActive ||
                            steeringWorkerId === worker.worker_id ||
                            !(steerDrafts[worker.worker_id] ?? '').trim()
                          }
                          className="px-2.5 py-1.5 rounded-md bg-amber-400/90 hover:bg-amber-300 disabled:opacity-40 text-slate-950 font-medium text-xs cursor-pointer shrink-0"
                        >
                          {steeringWorkerId === worker.worker_id ? 'Steering...' : 'Steer Now'}
                        </button>
                      </form>
                    )}
                  </div>
                )}

                {collabMessages[worker.worker_id] && (
                  <div
                    data-testid={`worker-collab-msg-${worker.worker_id}`}
                    className="rounded-md border border-amber-500/30 bg-amber-500/[0.06] px-3 py-1.5 text-[11px] font-mono text-amber-200"
                  >
                    {collabMessages[worker.worker_id]}
                  </div>
                )}

                {syncErrors[worker.worker_id] && (
                  <div className="rounded-md border border-rose-500/30 bg-rose-500/[0.08] px-3 py-2 text-[11px] text-rose-200">
                    {syncErrors[worker.worker_id]}
                  </div>
                )}

                {syncResults[worker.worker_id] && (
                  <div
                    data-testid={`worker-sync-result-${worker.worker_id}`}
                    className={`rounded-md px-3 py-2 text-[11px] font-mono ${
                      syncResults[worker.worker_id].conflict
                        ? 'border border-rose-500/35 bg-rose-500/[0.08] text-rose-200'
                        : 'border border-cyan-500/30 bg-cyan-500/[0.06] text-cyan-200'
                    }`}
                  >
                    {syncResults[worker.worker_id].repos && syncResults[worker.worker_id].repos!.length > 0
                      ? `Synced ${syncResults[worker.worker_id].repos!.length} repo(s): ${syncResults[worker.worker_id]
                          .repos!.map((r) => `${r.alias || r.mount_path || 'repo'} (${(r.head_after || r.head_sha)?.slice(0, 7) || r.status || 'ok'})`)
                          .join(', ')}`
                      : syncResults[worker.worker_id].head_before && syncResults[worker.worker_id].head_after
                        ? `${syncResults[worker.worker_id].mode || 'sync'}: ${syncResults[worker.worker_id].head_before!.slice(0, 7)} -> ${syncResults[worker.worker_id].head_after!.slice(0, 7)}${syncResults[worker.worker_id].message ? ` · ${syncResults[worker.worker_id].message}` : ''}`
                        : syncResults[worker.worker_id].message || 'Synced origin refs cleanly.'}
                  </div>
                )}

                {pushErrors[worker.worker_id] && (
                  <div className="rounded-md border border-rose-500/30 bg-rose-500/[0.08] px-3 py-2 text-[11px] text-rose-200">
                    {pushErrors[worker.worker_id]}
                  </div>
                )}

                {pushResults[worker.worker_id] && (
                  <div className="rounded-md border border-emerald-500/30 bg-emerald-500/[0.08] px-3 py-2 text-[11px] flex flex-wrap items-center justify-between gap-2">
                    <span className="font-mono text-emerald-200">
                      {pushResults[worker.worker_id].status === 'no_changes'
                        ? `No uncommitted changes on ${pushResults[worker.worker_id].branch ?? 'workspace'}`
                        : `Pushed ${pushResults[worker.worker_id].branch ?? 'branch'}${
                            pushResults[worker.worker_id].commit_sha
                              ? ` (${pushResults[worker.worker_id].commit_sha!.slice(0, 7)})`
                              : ''
                          }`}
                    </span>
                    {pushResults[worker.worker_id].pr_url && (
                      <a
                        href={pushResults[worker.worker_id].pr_url}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 font-medium text-cyan-300 hover:text-cyan-200 underline underline-offset-2"
                      >
                        Open PR on GitHub
                        {pushResults[worker.worker_id].pr_number
                          ? ` #${pushResults[worker.worker_id].pr_number}`
                          : ''}
                        <ExternalLink className="w-3 h-3" />
                      </a>
                    )}
                  </div>
                )}

                {openQueueWorkerId === worker.worker_id && onQueuePrompt && (
                  <div
                    data-testid={`worker-queue-drawer-${worker.worker_id}`}
                    className="exorig-well rounded-md p-3 space-y-2.5 text-xs"
                  >
                    <div className="flex items-center justify-between gap-2 text-[11px] font-mono">
                      <span className="text-slate-300">
                        Prompt Queue · {worker.prompt_queue?.length ?? 0} pending
                      </span>
                      {(worker.prompt_queue?.length ?? 0) > 0 && onClearQueue && (
                        <button
                          type="button"
                          disabled={queueBusyWorkerId === worker.worker_id}
                          onClick={() => void handleClearQueueClick(worker.worker_id)}
                          className="px-2 py-0.5 rounded border border-rose-500/30 bg-rose-500/[0.08] hover:bg-rose-500/[0.16] text-rose-300 text-[10px] cursor-pointer"
                        >
                          Clear Queue
                        </button>
                      )}
                    </div>

                    <form
                      onSubmit={(e) => void handleQueueSubmit(e, worker.worker_id)}
                      className="flex items-center gap-2"
                    >
                      <input
                        type="text"
                        aria-label={`Queue prompt for ${worker.name}`}
                        value={queueDrafts[worker.worker_id] ?? ''}
                        onChange={(e) =>
                          setQueueDrafts((prev) => ({ ...prev, [worker.worker_id]: e.target.value }))
                        }
                        disabled={hardStopActive || queueBusyWorkerId === worker.worker_id}
                        placeholder="Enqueue next autonomous step..."
                        className="flex-1 px-2.5 py-1.5 rounded-md bg-[#0E1218] border border-white/[0.1] text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/70"
                      />
                      <button
                        type="submit"
                        disabled={
                          hardStopActive ||
                          queueBusyWorkerId === worker.worker_id ||
                          !(queueDrafts[worker.worker_id] ?? '').trim()
                        }
                        className="px-2.5 py-1.5 rounded-md bg-cyan-400 hover:bg-cyan-300 disabled:opacity-40 text-slate-950 font-medium text-[11px] cursor-pointer shrink-0"
                      >
                        Enqueue
                      </button>
                    </form>

                    {worker.active_prompt && (
                      <div className="rounded bg-cyan-400/[0.07] border border-cyan-400/25 px-2.5 py-1.5 text-[11px] font-mono text-cyan-100">
                        <span className="text-cyan-300 font-semibold mr-1.5">
                          Running
                          {worker.active_prompt.elapsed_sec !== undefined
                            ? ` (${formatRuntimeDuration(worker.active_prompt.elapsed_sec)})`
                            : ''}
                          :
                        </span>
                        <span>{worker.active_prompt.preview || worker.active_prompt.prompt}</span>
                      </div>
                    )}

                    {(worker.prompt_queue?.length ?? 0) > 0 && (
                      <ol className="space-y-1 text-[11px] font-mono text-slate-300">
                        {worker.prompt_queue!.map((qItem, idx) => (
                          <li
                            key={qItem.id || idx}
                            className="rounded bg-[#0B0E14] border border-white/[0.06] px-2.5 py-1.5 flex items-center gap-2"
                          >
                            <span className="text-slate-500 tabular-nums">{idx + 1}.</span>
                            <span className="truncate">{qItem.prompt}</span>
                          </li>
                        ))}
                      </ol>
                    )}
                  </div>
                )}

                {openLogsWorkerId === worker.worker_id && (
                  <div
                    data-testid={`worker-logs-drawer-${worker.worker_id}`}
                    className="exorig-well rounded-md overflow-hidden"
                  >
                    <div className="px-3 py-2 border-b border-white/[0.06] bg-[#0B0E14] flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono text-slate-400">
                      <span className="flex items-center gap-1.5 tabular-nums">
                        <Terminal className="w-3 h-3 text-cyan-400" />
                        Live Output · {worker.worker_id}
                        <span className="text-slate-500">
                          ({logsLoading ? 'Loading...' : `${filteredLogs.length} lines`})
                        </span>
                      </span>

                      <div className="flex flex-wrap items-center gap-1.5">
                        <div className="inline-flex items-center rounded bg-[#080A0F] border border-white/[0.07] p-0.5">
                          {(['all', 'agent', 'hub'] as LogSourceFilter[]).map((src) => (
                            <button
                              key={src}
                              type="button"
                              aria-pressed={logSourceFilter === src}
                              onClick={() => setLogSourceFilter(src)}
                              className={`px-1.5 py-0.5 rounded text-[10px] capitalize cursor-pointer transition ${
                                logSourceFilter === src
                                  ? 'bg-white/[0.1] text-white'
                                  : 'text-slate-500 hover:text-slate-200'
                              }`}
                            >
                              {src}
                            </button>
                          ))}
                        </div>
                        <button
                          type="button"
                          onClick={() => setLogAutoScroll((v) => !v)}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-white/[0.08] bg-white/[0.03] hover:bg-white/[0.06] text-[10px] text-slate-300 cursor-pointer"
                        >
                          {logAutoScroll ? <Pause className="w-2.5 h-2.5" /> : <Play className="w-2.5 h-2.5" />}
                          {logAutoScroll ? 'Auto-scroll' : 'Paused'}
                        </button>
                        <button
                          type="button"
                          onClick={() => setLogExpanded((v) => !v)}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-white/[0.08] bg-white/[0.03] hover:bg-white/[0.06] text-[10px] text-slate-300 cursor-pointer"
                        >
                          {logExpanded ? <Minimize2 className="w-2.5 h-2.5" /> : <Maximize2 className="w-2.5 h-2.5" />}
                          {logExpanded ? 'Compact' : 'Expand'}
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleCopyLogs(filteredLogs)}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-white/[0.08] bg-white/[0.03] hover:bg-white/[0.06] text-[10px] text-slate-300 cursor-pointer"
                        >
                          {copiedLogs ? <Check className="w-2.5 h-2.5 text-emerald-400" /> : <Copy className="w-2.5 h-2.5" />}
                          {copiedLogs ? 'Copied' : 'Copy Logs'}
                        </button>
                      </div>
                    </div>
                    <div
                      ref={logContainerRef}
                      className={`${logExpanded ? 'max-h-[460px]' : 'max-h-56'} overflow-y-auto p-3 font-mono text-[11px] space-y-1 leading-relaxed bg-[#080A0F]`}
                    >
                      {logsError && <div className="text-rose-300">{logsError}</div>}
                      {filteredLogs.length === 0 && !logsLoading && !logsError ? (
                        <div className="text-slate-500">Waiting for worker output...</div>
                      ) : (
                        filteredLogs.map((entry) => (
                          <div
                            key={entry.seq}
                            className={
                              entry.level === 'error'
                                ? 'text-rose-300'
                                : entry.level === 'warn'
                                  ? 'text-amber-300'
                                  : 'text-slate-200'
                            }
                          >
                            <span className="text-slate-600 tabular-nums mr-1.5">[{entry.timestamp}]</span>
                            <span className="text-slate-400 mr-1.5">[{entry.source}]</span>
                            <span className="whitespace-pre-wrap break-words">{entry.message}</span>
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                )}

                {openArtifactsWorkerId === worker.worker_id && (() => {
                  const imageArtifacts = workerArtifacts.filter(
                    (a) => classifyArtifact(a) === 'image' && Boolean(a.preview_url),
                  );
                  const canCompare = imageArtifacts.length >= 2;
                  const canPull =
                    worker.state !== 'stopped' && (Boolean(onPullArtifact) || Boolean(onPullArtifactsDir));

                  return (
                    <div
                      data-testid={`worker-artifacts-drawer-${worker.worker_id}`}
                      className="exorig-well rounded-md overflow-hidden"
                    >
                      <div className="px-3 py-2 border-b border-white/[0.06] bg-[#0B0E14] flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono text-slate-300">
                        <span className="flex items-center gap-1.5">
                          <ImageIcon className="w-3.5 h-3.5 text-cyan-400" />
                          Artifacts · {worker.worker_id}
                        </span>
                        <div className="flex items-center gap-2">
                          {canCompare && (
                            <button
                              type="button"
                              aria-pressed={compareMode}
                              onClick={() => {
                                setCompareMode((v) => !v);
                                setCompareSelectedKeys([]);
                              }}
                              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[10px] transition cursor-pointer ${
                                compareMode
                                  ? 'bg-cyan-400/[0.12] border-cyan-400/70 text-cyan-200'
                                  : 'bg-white/[0.03] border-white/[0.09] text-slate-300 hover:border-white/[0.16]'
                              }`}
                            >
                              <SplitSquareHorizontal className="w-3 h-3" />
                              {compareMode ? `Compare (${compareSelectedKeys.length}/2)` : 'Compare'}
                            </button>
                          )}
                          <span className="text-slate-500 tabular-nums">
                            {artifactsLoading ? 'Loading...' : `${workerArtifacts.length} files`}
                          </span>
                        </div>
                      </div>

                      <div className="p-3 space-y-3">
                        {compareMode && canCompare && (
                          <div className="rounded-md border border-cyan-400/25 bg-cyan-400/[0.05] px-2.5 py-1.5 text-[11px] text-cyan-200 flex items-center justify-between gap-2">
                            <span>Select any 2 image artifacts to open Before / After compare slider.</span>
                            {compareSelectedKeys.length === 2 && (
                              <button
                                type="button"
                                onClick={() => {
                                  const first = workerArtifacts.find((a) => a.key === compareSelectedKeys[0]);
                                  const second = workerArtifacts.find((a) => a.key === compareSelectedKeys[1]);
                                  if (first && second) setComparePair([first, second]);
                                }}
                                className="px-2 py-0.5 rounded bg-cyan-400 text-slate-950 font-medium text-[10px] cursor-pointer shrink-0"
                              >
                                Open Compare
                              </button>
                            )}
                          </div>
                        )}

                        {canPull && (
                          <form
                            onSubmit={(e) => void handlePullArtifactSubmit(e, worker.worker_id)}
                            className="flex flex-wrap items-center gap-2"
                          >
                            {onPullArtifactsDir && (
                              <div className="inline-flex items-center rounded-md bg-[#080A0F] border border-white/[0.09] p-0.5 text-[10px] font-mono shrink-0">
                                <button
                                  type="button"
                                  aria-pressed={pullMode === 'file'}
                                  onClick={() => setPullMode('file')}
                                  className={`px-2 py-1 rounded transition cursor-pointer ${
                                    pullMode === 'file'
                                      ? 'bg-white/[0.1] text-white'
                                      : 'text-slate-400 hover:text-slate-200'
                                  }`}
                                >
                                  File
                                </button>
                                <button
                                  type="button"
                                  aria-pressed={pullMode === 'folder'}
                                  onClick={() => setPullMode('folder')}
                                  className={`inline-flex items-center gap-1 px-2 py-1 rounded transition cursor-pointer ${
                                    pullMode === 'folder'
                                      ? 'bg-white/[0.1] text-white'
                                      : 'text-slate-400 hover:text-slate-200'
                                  }`}
                                >
                                  <FolderOpen className="w-2.5 h-2.5" />
                                  Folder
                                </button>
                              </div>
                            )}
                            <input
                              type="text"
                              aria-label={
                                pullMode === 'folder'
                                  ? `Pull folder from ${worker.name}`
                                  : `Pull file from ${worker.name}`
                              }
                              value={pullPathDraft}
                              onChange={(e) => setPullPathDraft(e.target.value)}
                              placeholder={
                                pullMode === 'folder'
                                  ? 'Pull folder from machine (e.g. /workspace/output)'
                                  : 'Pull file from machine (e.g. /workspace/output/preview.png)'
                              }
                              className="flex-1 min-w-[180px] px-2.5 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] font-mono text-[11px] text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/70 focus:ring-1 focus:ring-cyan-400/30"
                            />
                            <button
                              type="submit"
                              disabled={pullingArtifact || !pullPathDraft.trim()}
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md bg-white/[0.05] hover:bg-white/[0.09] border border-white/[0.1] disabled:opacity-40 text-slate-200 text-[11px] font-medium cursor-pointer shrink-0"
                            >
                              {pullingArtifact ? (
                                <Loader2 className="w-3 h-3 animate-spin" />
                              ) : (
                                <Download className="w-3 h-3" />
                              )}
                              {pullingArtifact
                                ? 'Pulling...'
                                : pullMode === 'folder'
                                  ? 'Pull Folder'
                                  : 'Pull'}
                            </button>
                          </form>
                        )}

                        {artifactsError && <div className="text-xs text-rose-300">{artifactsError}</div>}

                        {workerArtifacts.length === 0 && !artifactsLoading ? (
                          <div className="text-[11px] text-slate-500 py-2 text-center">
                            No artifacts uploaded yet.
                          </div>
                        ) : (
                          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                            {workerArtifacts.map((art) => {
                              const kind = classifyArtifact(art);
                              const extBadge = artifactExtensionBadge(art.filename);
                              const compareIndex = compareSelectedKeys.indexOf(art.key);
                              const isSelectedForCompare = compareIndex >= 0;

                              return (
                                <div
                                  key={art.key}
                                  data-testid={`artifact-card-${art.filename}`}
                                  className={`rounded-md border bg-[#0B0E14] overflow-hidden flex flex-col transition ${
                                    isSelectedForCompare
                                      ? 'border-cyan-400/80 ring-1 ring-cyan-400/40'
                                      : 'border-white/[0.08] hover:border-white/[0.16]'
                                  }`}
                                >
                                  {kind === 'image' && art.preview_url ? (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        compareMode
                                          ? handleToggleCompareImage(art, workerArtifacts)
                                          : setLightboxArtifact(art)
                                      }
                                      className="relative h-24 bg-[#07090D] overflow-hidden flex items-center justify-center cursor-pointer hover:opacity-90 transition"
                                    >
                                      <img
                                        src={art.preview_url}
                                        alt={art.filename}
                                        className="w-full h-full object-cover"
                                      />
                                      {compareMode && (
                                        <span className="absolute top-1.5 right-1.5 px-1.5 py-0.5 rounded bg-black/80 border border-cyan-400/60 text-[9px] font-mono text-cyan-200">
                                          {compareIndex === 0
                                            ? 'Before'
                                            : compareIndex === 1
                                              ? 'After'
                                              : 'Pick'}
                                        </span>
                                      )}
                                    </button>
                                  ) : kind === 'video' && art.preview_url ? (
                                    <button
                                      type="button"
                                      aria-label={`Play video ${art.filename}`}
                                      onClick={() => setLightboxArtifact(art)}
                                      className="relative h-24 bg-[#07090D] overflow-hidden flex flex-col items-center justify-center gap-1.5 cursor-pointer hover:bg-[#0B0E14] transition group"
                                    >
                                      <span className="absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded bg-white/[0.07] border border-white/[0.12] text-[9px] font-mono text-cyan-300">
                                        {extBadge}
                                      </span>
                                      <div className="h-8 w-8 rounded-full bg-cyan-400/15 border border-cyan-400/50 flex items-center justify-center text-cyan-300 group-hover:bg-cyan-400/25 transition">
                                        <Play className="w-3.5 h-3.5 fill-current ml-0.5" />
                                      </div>
                                      <span className="text-[10px] font-mono text-slate-400 flex items-center gap-1">
                                        <Film className="w-2.5 h-2.5" />
                                        Play Video
                                      </span>
                                    </button>
                                  ) : kind === 'model3d' && art.preview_url ? (
                                    <button
                                      type="button"
                                      aria-label={`Inspect 3D ${art.filename}`}
                                      onClick={() => setLightboxArtifact(art)}
                                      className="relative h-24 bg-[#07090D] overflow-hidden flex flex-col items-center justify-center gap-1.5 cursor-pointer hover:bg-[#0B0E14] transition group"
                                    >
                                      <span className="absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded bg-white/[0.07] border border-white/[0.12] text-[9px] font-mono text-violet-300">
                                        .{extBadge.toLowerCase()}
                                      </span>
                                      <Box className="w-6 h-6 text-cyan-400 group-hover:scale-105 transition" />
                                      <span className="px-2 py-0.5 rounded bg-cyan-400/[0.1] border border-cyan-400/35 text-[10px] font-mono text-cyan-200">
                                        Inspect 3D
                                      </span>
                                    </button>
                                  ) : kind === 'report' && art.preview_url ? (
                                    <button
                                      type="button"
                                      aria-label={`View Report ${art.filename}`}
                                      onClick={() => setLightboxArtifact(art)}
                                      className="relative h-24 bg-[#07090D] overflow-hidden flex flex-col items-center justify-center gap-1.5 cursor-pointer hover:bg-[#0B0E14] transition group"
                                    >
                                      <span className="absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded bg-emerald-500/12 border border-emerald-500/30 text-[9px] font-mono text-emerald-300">
                                        Report
                                      </span>
                                      <FileJson className="w-6 h-6 text-emerald-400 group-hover:scale-105 transition" />
                                      <span className="px-2 py-0.5 rounded bg-white/[0.05] border border-white/[0.1] text-[10px] font-mono text-slate-200">
                                        View Report
                                      </span>
                                    </button>
                                  ) : (
                                    <div className="h-20 bg-[#07090D] flex items-center justify-center text-slate-500">
                                      <FileText className="w-5 h-5" />
                                    </div>
                                  )}
                                  <div className="p-2 flex items-center justify-between gap-1.5 text-[10px] font-mono tabular-nums border-t border-white/[0.06]">
                                    <div className="min-w-0">
                                      <div className="text-slate-200 truncate" title={art.filename}>
                                        {art.filename}
                                      </div>
                                      <div className="text-slate-500">{formatArtifactBytes(art.size_bytes)}</div>
                                    </div>
                                    {art.preview_url && (
                                      <a
                                        href={art.preview_url}
                                        target="_blank"
                                        rel="noreferrer"
                                        title="Download / Open"
                                        className="p-1 rounded hover:bg-white/[0.06] text-cyan-400 shrink-0"
                                      >
                                        <Download className="w-3 h-3" />
                                      </a>
                                    )}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })()}
              </motion.div>
            );
          })}
          {workerFilter === 'active' && stoppedCount > 0 && (
            <button
              type="button"
              data-testid="archived-machines-toggle"
              onClick={() => setWorkerFilter('stopped')}
              className="w-full py-2 px-3 rounded-md border border-dashed border-white/[0.1] bg-[#080A0F]/60 hover:bg-white/[0.04] hover:border-white/[0.18] text-[11px] font-mono text-slate-400 hover:text-slate-200 flex items-center justify-between transition cursor-pointer"
            >
              <span>Archived Machines ({stoppedCount})</span>
              <span>View ▸</span>
            </button>
          )}
          </div>
        )}
      </div>

      {/* Switch Agent Modal */}
      {switchModalWorker && (
        <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-md flex items-center justify-center p-4">
          <div className="w-full max-w-md exorig-modal rounded-lg overflow-hidden">
            <div className="px-5 py-3.5 border-b border-white/[0.08] flex items-center justify-between bg-white/[0.02]">
              <div className="flex items-center gap-2">
                <Camera className="w-4 h-4 text-cyan-400" />
                <h3 className="text-sm font-semibold tracking-tight text-white">Save Snapshot &amp; Switch Agent</h3>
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
                <span className="font-mono text-cyan-300">{switchModalWorker.name}</span> will snapshot its current
                session and workspace state to encrypted cloud storage, then hand off cleanly to the selected agent.
              </p>

              <div className="grid grid-cols-3 gap-2">
                {(['claude-code', 'codex', 'antigravity'] as AgentType[]).map((ag) => (
                  <button
                    key={ag}
                    type="button"
                    onClick={() => {
                      setTargetAgent(ag);
                      setSwitchModel('');
                      setSwitchCustomModel('');
                    }}
                    className={`px-2.5 py-2 rounded-md border text-xs font-mono transition cursor-pointer ${
                      targetAgent === ag
                        ? 'bg-cyan-400/[0.08] border-cyan-400/70 text-cyan-200'
                        : 'bg-[#080A0F] border-white/[0.08] text-slate-400 hover:border-white/[0.16]'
                    }`}
                  >
                    {ag}
                  </button>
                ))}
              </div>

              {/* Switch Model & Effort */}
              <div className="space-y-3 text-xs">
                <label className="block space-y-1.5">
                  <span className="text-slate-300 font-medium">Model (optional)</span>
                  <select
                    aria-label="Switch target model"
                    value={switchModel}
                    onChange={(e) => setSwitchModel(e.target.value)}
                    className="w-full px-3 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] font-mono text-xs text-slate-100 focus:outline-none focus:border-cyan-400/70"
                  >
                    {MODEL_PRESETS_BY_AGENT[targetAgent].map((opt) => (
                      <option key={opt.value || 'default'} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                    <option value="__custom__">Custom model ID...</option>
                  </select>
                  {switchModel === '__custom__' && (
                    <input
                      type="text"
                      aria-label="Switch custom model ID"
                      value={switchCustomModel}
                      onChange={(e) => setSwitchCustomModel(e.target.value)}
                      placeholder="Enter model ID"
                      className="w-full px-3 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] font-mono text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/70"
                    />
                  )}
                </label>

                <div className="space-y-1.5">
                  <span className="text-slate-300 font-medium block">Reasoning Effort</span>
                  <div className="grid grid-cols-5 gap-1">
                    {effortOptionsForAgent(targetAgent).map((ef) => (
                      <button
                        key={ef.label}
                        type="button"
                        aria-pressed={switchEffort === ef.value}
                        onClick={() => setSwitchEffort(ef.value)}
                        className={`px-2 py-1.5 rounded-md border text-[11px] font-medium transition cursor-pointer ${
                          switchEffort === ef.value
                            ? 'bg-cyan-400/[0.08] border-cyan-400/70 text-cyan-200'
                            : 'bg-[#080A0F] border-white/[0.08] text-slate-400 hover:border-white/[0.16]'
                        }`}
                      >
                        {ef.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setSwitchModalWorker(null)}
                  className="px-3.5 py-1.5 rounded-md border border-white/[0.09] bg-white/[0.03] hover:bg-white/[0.06] text-xs text-slate-300 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleConfirmSwitch}
                  className="px-4 py-1.5 rounded-md bg-cyan-400 hover:bg-cyan-300 text-slate-950 font-medium text-xs cursor-pointer"
                >
                  Snapshot &amp; Switch
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* + New Agent Modal with 3 Preset Machine Cards + Collapsible Advanced */}
      <AnimatePresence>
        {spawnModalOpen && (
          <motion.div
            key="spawn-modal-backdrop"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: DURATION_FAST, ease: EXORIG_EASE }}
            className="fixed inset-0 z-50 bg-black/75 backdrop-blur-md flex items-center justify-center p-4 overflow-y-auto"
          >
            <motion.div
              key="spawn-modal-surface"
              initial={{ opacity: 0, scale: 0.96, y: -8 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.97, y: -6 }}
              transition={{ duration: DURATION_MENU, ease: EXORIG_EASE }}
              style={{ transformOrigin: 'top right' }}
              className="w-full max-w-xl exorig-modal rounded-lg overflow-hidden my-6"
            >
            <div className="px-5 py-3.5 border-b border-white/[0.08] flex items-center justify-between bg-white/[0.02]">
              <div>
                <h3 className="text-sm font-semibold tracking-tight text-white">Launch Cloud Agent</h3>
                <p className="text-xs text-slate-400">Pick an agent and cloud machine preset</p>
              </div>
              <button
                type="button"
                onClick={() => setSpawnModalOpen(false)}
                className="text-slate-400 hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleSpawnSubmit} className="p-5 space-y-4 text-xs">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="space-y-1.5">
                  <span className="text-slate-300 font-medium">Agent Name</span>
                  <input
                    required
                    value={spawnForm.name}
                    onChange={(e) => setSpawnForm({ ...spawnForm, name: e.target.value })}
                    className="w-full px-3 py-2 rounded-md bg-[#080A0F] border border-white/[0.1] text-slate-100 font-mono focus:outline-none focus:border-cyan-400/70 focus:ring-1 focus:ring-cyan-400/30"
                  />
                </label>

                <div className="space-y-1.5">
                  <span className="text-slate-300 font-medium block">AI Coding Agent</span>
                  <div className="grid grid-cols-3 gap-1.5">
                    {(
                      [
                        { id: 'claude-code', label: 'Claude' },
                        { id: 'codex', label: 'Codex' },
                        { id: 'antigravity', label: 'Antigravity' },
                      ] as Array<{ id: AgentType; label: string }>
                    ).map((ag) => (
                      <button
                        key={ag.id}
                        type="button"
                        onClick={() => {
                          setSpawnModelChoice('');
                          setSpawnForm({ ...spawnForm, agent: ag.id, model: '', effort: '', credential_id: 'auto' });
                        }}
                        className={`px-2 py-2 rounded-md border font-medium transition cursor-pointer ${
                          spawnForm.agent === ag.id
                            ? 'bg-cyan-400/[0.08] border-cyan-400/70 text-cyan-200'
                            : 'bg-[#080A0F] border-white/[0.08] text-slate-400 hover:border-white/[0.16]'
                        }`}
                      >
                        {ag.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {/* Role Selector: Worker vs Cloud Foreman */}
              <div className="space-y-1.5" data-testid="spawn-role-selector">
                <span className="text-slate-300 font-medium block">Execution Role</span>
                <div className="grid grid-cols-2 gap-2">
                  {(
                    [
                      {
                        id: 'worker',
                        label: 'Worker',
                        desc: 'Executes assigned tasks & PRs on its own branch',
                      },
                      {
                        id: 'foreman',
                        label: 'Foreman',
                        desc: 'Autonomous project coordinator (auto-resumes, event wakeups, project-scoped)',
                      },
                    ] as const
                  ).map((opt) => {
                    const active = (spawnForm.role ?? 'worker') === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        aria-pressed={active}
                        data-testid={`spawn-role-${opt.id}`}
                        onClick={() => setSpawnForm({ ...spawnForm, role: opt.id })}
                        className={`text-left px-3 py-2 rounded-md border transition cursor-pointer ${
                          active
                            ? opt.id === 'foreman'
                              ? 'bg-violet-500/15 border-violet-400/70 text-violet-100'
                              : 'bg-cyan-400/[0.08] border-cyan-400/70 text-cyan-200'
                            : 'bg-[#080A0F] border-white/[0.08] text-slate-400 hover:border-white/[0.16]'
                        }`}
                      >
                        <div className="font-semibold text-xs">{opt.label}</div>
                        <div className="text-[10px] text-slate-400 mt-0.5 leading-snug">{opt.desc}</div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Model & Reasoning Effort */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="space-y-1.5">
                  <span className="text-slate-300 font-medium">Model</span>
                  <select
                    aria-label="Model"
                    value={spawnModelChoice}
                    onChange={(e) => {
                      const val = e.target.value;
                      setSpawnModelChoice(val);
                      setSpawnForm({ ...spawnForm, model: val === '__custom__' ? '' : val });
                    }}
                    className="w-full px-3 py-2 rounded-md bg-[#080A0F] border border-white/[0.1] font-mono text-xs text-slate-100 focus:outline-none focus:border-cyan-400/70 focus:ring-1 focus:ring-cyan-400/30"
                  >
                    {MODEL_PRESETS_BY_AGENT[spawnForm.agent].map((opt) => (
                      <option key={opt.value || 'default'} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                    <option value="__custom__">Custom model ID...</option>
                  </select>
                  {spawnModelChoice === '__custom__' && (
                    <input
                      type="text"
                      aria-label="Custom Model ID"
                      value={spawnForm.model ?? ''}
                      onChange={(e) => setSpawnForm({ ...spawnForm, model: e.target.value })}
                      placeholder="e.g. claude-opus-4-7 or gpt-5.4"
                      className="w-full px-3 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] font-mono text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/70"
                    />
                  )}
                </label>

                <div className="space-y-1.5">
                  <span className="text-slate-300 font-medium block">Reasoning Effort</span>
                  <div className="grid grid-cols-5 gap-1">
                    {effortOptionsForAgent(spawnForm.agent).map((ef) => {
                      const active = (spawnForm.effort ?? '') === ef.value;
                      return (
                        <button
                          key={ef.label}
                          type="button"
                          aria-pressed={active}
                          onClick={() => setSpawnForm({ ...spawnForm, effort: ef.value })}
                          className={`px-1.5 py-2 rounded-md border text-[11px] font-medium transition cursor-pointer ${
                            active
                              ? 'bg-cyan-400/[0.08] border-cyan-400/70 text-cyan-200'
                              : 'bg-[#080A0F] border-white/[0.08] text-slate-400 hover:border-white/[0.16]'
                          }`}
                        >
                          {ef.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>

              {/* Account Pool Selector */}
              <label className="block space-y-1.5">
                <span className="text-slate-300 font-medium">Account Pool</span>
                <select
                  aria-label="Select AI account for agent"
                  value={spawnForm.credential_id ?? 'auto'}
                  onChange={(e) => setSpawnForm({ ...spawnForm, credential_id: e.target.value })}
                  className="w-full px-3 py-2 rounded-md bg-[#080A0F] border border-white/[0.1] font-mono text-xs text-slate-100 focus:outline-none focus:border-cyan-400/70 focus:ring-1 focus:ring-cyan-400/30"
                >
                  <option value="auto">Auto (balance across accounts)</option>
                  {credentials
                    .filter((c) => c.provider === providerForAgent(spawnForm.agent))
                    .map((c) => (
                      <option key={c.credential_id} value={c.credential_id}>
                        {c.label} · {c.auth_mode === 'api_key' ? 'API Key' : 'Subscription'} (••••{c.last4 ?? '****'},{' '}
                        {c.active_workers ?? 0} active)
                      </option>
                    ))}
                </select>
              </label>

              {/* 6 Named Preset Machine Cards + One-Click Spot Toggle */}
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-slate-300 font-medium">Machine Preset</span>
                  {spawnForm.os === 'linux' && (
                    <button
                      type="button"
                      data-testid="spot-pricing-toggle"
                      aria-pressed={spawnForm.pricing === 'spot'}
                      onClick={() =>
                        setSpawnForm((prev) => ({
                          ...prev,
                          pricing: prev.pricing === 'spot' ? 'on-demand' : 'spot',
                        }))
                      }
                      className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border text-[11px] font-mono transition cursor-pointer ${
                        spawnForm.pricing === 'spot'
                          ? 'bg-emerald-500/15 border-emerald-400/60 text-emerald-200'
                          : 'bg-[#0A0D13] border-white/[0.1] text-slate-300 hover:border-white/[0.2]'
                      }`}
                    >
                      <span>{spawnForm.pricing === 'spot' ? 'Spot (-60%) ON' : 'Spot (-60%)'}</span>
                    </button>
                  )}
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  {PRESET_CARDS.map((card) => {
                    const selected =
                      spawnForm.preset === card.id ||
                      (card.legacyAlias !== undefined && spawnForm.preset === card.legacyAlias);
                    const showSpot = spawnForm.pricing === 'spot' && card.spotSupported && card.priceSpot;
                    return (
                      <button
                        key={card.id}
                        type="button"
                        data-testid={`preset-card-${card.id}`}
                        onClick={() => selectPreset(card.id)}
                        className={`p-2.5 rounded-lg border text-left transition cursor-pointer ${
                          selected
                            ? 'bg-cyan-400/[0.06] border-cyan-400/70 text-white'
                            : 'bg-[#0A0D13] border-white/[0.08] text-slate-300 hover:border-white/[0.16]'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-1">
                          <span className="font-mono font-semibold text-xs tracking-tight">{card.title}</span>
                          <span
                            className={`font-mono tabular-nums text-[11px] ${
                              showSpot ? 'text-emerald-300' : 'text-cyan-400'
                            }`}
                          >
                            {showSpot ? card.priceSpot : card.priceOd}
                          </span>
                        </div>
                        <div className="text-[11px] text-slate-400 mt-1 leading-snug">{card.specs}</div>
                        <div className="text-[10px] text-slate-400/90 mt-1.5 pt-1.5 border-t border-white/[0.06] leading-snug">
                          {card.hint}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Persistent Storage Config (Windows GPU Desktop) */}
              {isWindowsDesktopPreset(spawnForm.preset) && (() => {
                const rootGb = spawnForm.root_disk_gb ?? 150;
                const dataGb = spawnForm.data_disk_gb ?? 0;
                const dataType: DataDiskType = spawnForm.data_disk_type ?? 'st1';
                const est = estimateMonthlyStorageUsd(rootGb, dataGb, dataType);
                return (
                  <div
                    data-testid="desktop-storage-config"
                    className="exorig-well rounded-md p-3.5 space-y-3 text-xs"
                  >
                    <div className="flex items-center gap-2 text-slate-200 font-medium">
                      <HardDrive className="w-3.5 h-3.5 text-cyan-400" />
                      <span>Persistent Windows Storage</span>
                    </div>

                    <div className="space-y-1.5">
                      <span className="text-[11px] text-slate-400 block">System Disk (C:\, SSD)</span>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {ROOT_DISK_PRESETS.map((opt) => {
                          const active = rootGb === opt.gb;
                          return (
                            <button
                              key={opt.gb}
                              type="button"
                              aria-label={`System Disk ${opt.label}`}
                              aria-pressed={active}
                              onClick={() => setSpawnForm({ ...spawnForm, root_disk_gb: opt.gb })}
                              className={`px-2.5 py-1 rounded-md border font-mono tabular-nums text-[11px] transition cursor-pointer ${
                                active
                                  ? 'bg-cyan-400/[0.08] border-cyan-400/70 text-cyan-200'
                                  : 'bg-[#0E1218] border-white/[0.08] text-slate-300 hover:border-white/[0.16]'
                              }`}
                            >
                              {opt.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    <div className="space-y-1.5">
                      <span className="text-[11px] text-slate-400 block">Data Disk (D:\, Persistent HDD/SSD)</span>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {DATA_DISK_PRESETS.map((opt) => {
                          const active = dataGb === opt.gb;
                          return (
                            <button
                              key={opt.gb}
                              type="button"
                              aria-label={`Data Disk ${opt.label}`}
                              aria-pressed={active}
                              onClick={() => setSpawnForm({ ...spawnForm, data_disk_gb: opt.gb })}
                              className={`px-2.5 py-1 rounded-md border font-mono tabular-nums text-[11px] transition cursor-pointer ${
                                active
                                  ? 'bg-cyan-400/[0.08] border-cyan-400/70 text-cyan-200'
                                  : 'bg-[#0E1218] border-white/[0.08] text-slate-300 hover:border-white/[0.16]'
                              }`}
                            >
                              {opt.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    {dataGb > 0 && (
                      <label className="block space-y-1">
                        <span className="text-[11px] text-slate-400">Data Disk Type</span>
                        <select
                          aria-label="Data Disk Type"
                          value={dataType}
                          onChange={(e) =>
                            setSpawnForm({ ...spawnForm, data_disk_type: e.target.value as DataDiskType })
                          }
                          className="w-full px-2.5 py-1.5 rounded-md bg-[#0E1218] border border-white/[0.1] font-mono text-xs text-slate-100 focus:outline-none focus:border-cyan-400/70"
                        >
                          {DATA_DISK_TYPES.map((t) => (
                            <option key={t.value} value={t.value}>
                              {t.label}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}

                    <div
                      data-testid="desktop-storage-estimate"
                      className="pt-2 border-t border-white/[0.06] text-[11px] font-mono tabular-nums text-slate-300"
                    >
                      {`Est. persistent storage: $${est.totalUsd.toFixed(2)}/mo ($${est.rootUsd.toFixed(2)} C:${
                        dataGb > 0 ? ` + $${est.dataUsd.toFixed(2)} D:` : ''
                      }) · $0/h GPU when stopped`}
                    </div>
                  </div>
                );
              })()}

              {/* Collapsible Advanced Options */}
              <div className="exorig-well rounded-md overflow-hidden">
                <button
                  type="button"
                  onClick={() => setShowAdvanced((v) => !v)}
                  className="w-full px-3.5 py-2.5 flex items-center justify-between text-xs font-medium text-slate-300 hover:text-white cursor-pointer"
                >
                  <span>Advanced compute &amp; auto-stop options</span>
                  {showAdvanced ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
                </button>

                {showAdvanced && (
                  <div className="px-3.5 pb-3.5 pt-2 grid grid-cols-2 sm:grid-cols-5 gap-3 border-t border-white/[0.06]">
                    <label className="space-y-1 col-span-2 sm:col-span-2">
                      <span className="text-slate-400">Compute Provider</span>
                      <select
                        aria-label="Compute Provider"
                        value={spawnForm.provider}
                        onChange={(e) =>
                          setSpawnForm({ ...spawnForm, provider: e.target.value as MachineProviderKind })
                        }
                        className="w-full px-2.5 py-1.5 rounded-md bg-[#0E1218] border border-white/[0.1] font-mono text-slate-100 focus:outline-none focus:border-cyan-400/70"
                      >
                        <option value="auto">Auto (AWS + Modal)</option>
                        <option value="aws-ec2">AWS EC2</option>
                        <option value="modal">Modal GPU</option>
                      </select>
                    </label>

                    <label className="space-y-1">
                      <span className="text-slate-400">Pricing</span>
                      <select
                        value={spawnForm.pricing}
                        onChange={(e) => setSpawnForm({ ...spawnForm, pricing: e.target.value as PricingMode })}
                        className="w-full px-2.5 py-1.5 rounded-md bg-[#0E1218] border border-white/[0.1] font-mono text-slate-100 focus:outline-none focus:border-cyan-400/70"
                      >
                        <option value="on-demand">On-Demand</option>
                        <option value="spot">Spot (cheaper)</option>
                      </select>
                    </label>

                    <label className="space-y-1">
                      <span className="text-slate-400">Compute Tier</span>
                      <select
                        value={spawnForm.compute}
                        onChange={(e) => setSpawnForm({ ...spawnForm, compute: e.target.value as ComputeTier })}
                        className="w-full px-2.5 py-1.5 rounded-md bg-[#0E1218] border border-white/[0.1] font-mono text-slate-100 focus:outline-none focus:border-cyan-400/70"
                      >
                        <option value="cpu-small">cpu-small</option>
                        <option value="cpu-large">cpu-large</option>
                        <option value="gpu-l4">gpu-l4</option>
                        <option value="gpu-a10g">gpu-a10g</option>
                      </select>
                    </label>

                    <label className="space-y-1">
                      <span className="text-slate-400">Idle Auto-Stop (m)</span>
                      <input
                        type="text"
                        inputMode="numeric"
                        pattern="[0-9]*"
                        value={ttlIdleDraft}
                        onChange={(e) => setTtlIdleDraft(sanitizeIntegerDraft(e.target.value))}
                        onBlur={() => setTtlIdleDraft((prev) => normalizeIntegerDraftOnBlur(prev, 5, 120))}
                        placeholder="20"
                        className="w-full px-2.5 py-1.5 rounded-md bg-[#0E1218] border border-white/[0.1] font-mono tabular-nums text-slate-100 focus:outline-none focus:border-cyan-400/70"
                      />
                    </label>

                    <label className="flex items-center gap-2 pt-5 text-slate-300 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={spawnForm.scratch_nvme}
                        onChange={(e) => setSpawnForm({ ...spawnForm, scratch_nvme: e.target.checked })}
                        className="rounded border-white/[0.15] bg-[#0E1218]"
                      />
                      Fast NVMe Scratch
                    </label>

                    {isCpuPreset(spawnForm.preset) && (
                      <div className="space-y-1.5 col-span-2 sm:col-span-5">
                        <span className="text-slate-400 block">CPU Cores (Code CPU)</span>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {([4, 8, 16] as const).map((cores) => {
                            const active = (spawnForm.vcpu ?? 4) === cores;
                            return (
                              <button
                                key={cores}
                                type="button"
                                aria-pressed={active}
                                onClick={() =>
                                  setSpawnForm({
                                    ...spawnForm,
                                    vcpu: cores,
                                    memory_gb: cores * 2,
                                  })
                                }
                                className={`px-3 py-1.5 rounded-md border font-mono tabular-nums text-xs transition cursor-pointer ${
                                  active
                                    ? 'bg-cyan-400/[0.08] border-cyan-400/70 text-cyan-200'
                                    : 'bg-[#0E1218] border-white/[0.08] text-slate-300 hover:border-white/[0.16]'
                                }`}
                              >
                                {cores} vCPU
                              </button>
                            );
                          })}
                        </div>
                        <div
                          data-testid="code-cpu-rate-estimate"
                          className="text-[11px] font-mono tabular-nums text-slate-400"
                        >
                          {estimateCodeCpuRateLabel(
                            spawnForm.vcpu ?? 4,
                            spawnForm.provider,
                            spawnForm.pricing,
                          )}
                        </div>
                      </div>
                    )}

                    <label className="space-y-1 col-span-2 sm:col-span-5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-slate-400">Environment Image (optional)</span>
                        {projectDefaultImage?.trim() && (
                          <span className="text-[10px] font-mono text-cyan-400 truncate max-w-[300px]">
                            Inherited from project: {projectDefaultImage.trim()}
                          </span>
                        )}
                      </div>
                      <input
                        type="text"
                        value={spawnForm.image_id ?? ''}
                        onChange={(e) => setSpawnForm({ ...spawnForm, image_id: e.target.value })}
                        placeholder={
                          projectDefaultImage?.trim()
                            ? `Inherited: ${projectDefaultImage.trim()} (leave blank to use project default)`
                            : 'Default cloud image (or custom ECR/registry tag)'
                        }
                        spellCheck={false}
                        className="w-full px-2.5 py-1.5 rounded-md bg-[#0E1218] border border-white/[0.1] font-mono text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/70 focus:ring-1 focus:ring-cyan-400/30"
                      />
                    </label>

                    <label className="space-y-1 col-span-2 sm:col-span-2">
                      <span className="text-slate-400">Auto-Push Branch (optional)</span>
                      <input
                        type="text"
                        aria-label="Auto-Push Branch"
                        value={spawnForm.auto_push_branch ?? ''}
                        onChange={(e) => setSpawnForm({ ...spawnForm, auto_push_branch: e.target.value })}
                        placeholder="e.g. exorig/nightly-work"
                        spellCheck={false}
                        className="w-full px-2.5 py-1.5 rounded-md bg-[#0E1218] border border-white/[0.1] font-mono text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/70"
                      />
                    </label>

                    <label className="space-y-1 col-span-1 sm:col-span-1">
                      <span className="text-slate-400">Auto-push interval (min)</span>
                      <input
                        type="text"
                        inputMode="numeric"
                        pattern="[0-9]*"
                        aria-label="Auto-push interval (min)"
                        value={autoPushIntervalDraft}
                        onChange={(e) => setAutoPushIntervalDraft(sanitizeIntegerDraft(e.target.value))}
                        onBlur={() =>
                          setAutoPushIntervalDraft((prev) => normalizeIntegerDraftOnBlur(prev, 0, 240))
                        }
                        placeholder="15"
                        className="w-full px-2.5 py-1.5 rounded-md bg-[#0E1218] border border-white/[0.1] font-mono tabular-nums text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/70"
                      />
                    </label>

                    <label className="flex items-center gap-2 pt-5 col-span-1 sm:col-span-2 text-slate-300 cursor-pointer">
                      <input
                        type="checkbox"
                        aria-label="Committed changes only"
                        data-testid="spawn-auto-push-committed-only"
                        checked={Boolean(spawnForm.auto_push_committed_only ?? true)}
                        onChange={(e) =>
                          setSpawnForm({ ...spawnForm, auto_push_committed_only: e.target.checked })
                        }
                        className="rounded border-white/[0.15] bg-[#0E1218]"
                      />
                      Committed changes only
                    </label>

                    <label className="flex items-center gap-2 col-span-2 sm:col-span-5 text-slate-300 cursor-pointer">
                      <input
                        type="checkbox"
                        aria-label="Auto-open PR on auto-push"
                        data-testid="spawn-auto-push-create-pr"
                        checked={Boolean(spawnForm.auto_push_create_pr)}
                        onChange={(e) =>
                          setSpawnForm({ ...spawnForm, auto_push_create_pr: e.target.checked })
                        }
                        className="rounded border-white/[0.15] bg-[#0E1218]"
                      />
                      Auto-open PR on auto-push (off by default — pushes commits only)
                    </label>

                    <label className="space-y-1 col-span-2 sm:col-span-5">
                      <span className="text-slate-400">Auto-Collect Artifacts Dir (optional)</span>
                      <input
                        type="text"
                        aria-label="Auto-Collect Artifacts Dir"
                        value={spawnForm.auto_collect_artifacts_dir ?? ''}
                        onChange={(e) =>
                          setSpawnForm({ ...spawnForm, auto_collect_artifacts_dir: e.target.value })
                        }
                        placeholder="e.g. /workspace/output"
                        spellCheck={false}
                        className="w-full px-2.5 py-1.5 rounded-md bg-[#0E1218] border border-white/[0.1] font-mono text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/70"
                      />
                    </label>
                  </div>
                )}
              </div>

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setSpawnModalOpen(false)}
                  className="px-3.5 py-1.5 rounded-md border border-white/[0.09] bg-white/[0.03] hover:bg-white/[0.06] text-slate-300 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-4 py-1.5 rounded-md bg-cyan-400 hover:bg-cyan-300 text-slate-950 font-medium cursor-pointer"
                >
                  Launch Machine
                </button>
              </div>
            </form>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
      {/* Unified Rich Media & 3D Lightbox */}
      {lightboxArtifact && lightboxArtifact.preview_url && (
        <div data-testid="artifact-lightbox">
          <ArtifactMediaLightbox
            artifact={lightboxArtifact}
            onClose={() => setLightboxArtifact(null)}
          />
        </div>
      )}

      {/* Before / After Image Compare Modal */}
      {comparePair && (
        <ImageCompareModal
          before={comparePair[0]}
          after={comparePair[1]}
          onClose={() => setComparePair(null)}
        />
      )}
    </section>
  );
};
