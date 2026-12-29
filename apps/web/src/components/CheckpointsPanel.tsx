import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Box,
  CalendarClock,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  DollarSign,
  Download,
  FileJson,
  FileText,
  Film,
  Flag,
  GitBranch,
  GitCommit,
  Image as ImageIcon,
  Layers,
  ListChecks,
  Loader2,
  Lock,
  Paperclip,
  Play,
  Plus,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  SplitSquareHorizontal,
  Trash2,
  Upload,
  User,
  Bot,
  X,
} from 'lucide-react';
import { ApiError } from '../api/client';
import { useI18n } from '../i18n/I18nContext';
import type {
  CheckpointArtifactBinding,
  CheckpointArtifactInput,
  CheckpointArtifactKind,
  CheckpointCadencePolicy,
  CheckpointTooSoonDetails,
  CreateProjectCheckpointInput,
  FileLock,
  ProjectCheckpointRecord,
  PromoteCheckpointShowcaseResponse,
  WorkerArtifact,
} from '../types/exorig';
import { ArtifactMediaLightbox } from './artifacts/ArtifactMediaLightbox';
import { ImageCompareModal } from './artifacts/ImageCompareModal';
import { Model3DViewer } from './artifacts/Model3DViewer';
import { ReportArtifactCard } from './artifacts/ReportArtifactCard';
import { artifactExtensionBadge, classifyArtifact } from './artifacts/mediaType';

export interface ProjectWorkerArtifactOption extends WorkerArtifact {
  worker_id: string;
  worker_name?: string;
}

export interface CheckpointsPanelProps {
  projectId?: string;
  projectName?: string;
  checkpoints: ProjectCheckpointRecord[];
  policy: CheckpointCadencePolicy;
  hoursSinceLast?: number | null;
  nextAllowedAt?: string | null;
  milestoneDue?: boolean;
  loading?: boolean;
  locks: FileLock[];
  workerArtifacts?: ProjectWorkerArtifactOption[];
  onLoadWorkerArtifacts?: () => Promise<ProjectWorkerArtifactOption[]>;
  onCreateCheckpoint: (
    input: CreateProjectCheckpointInput,
  ) => Promise<{ checkpoint: ProjectCheckpointRecord; policy?: CheckpointCadencePolicy }>;
  onPresignAndUpload: (
    file: File,
  ) => Promise<CheckpointArtifactInput & { preview_url?: string }>;
  onAttachArtifacts: (
    checkpointId: string,
    artifacts: CheckpointArtifactInput[],
  ) => Promise<ProjectCheckpointRecord>;
  onUpdatePolicy: (patch: {
    min_interval_hours?: number;
    target_interval_hours?: number;
  }) => Promise<CheckpointCadencePolicy>;
  onPromoteToShowcase: (checkpointId: string) => Promise<PromoteCheckpointShowcaseResponse>;
  onDeleteCheckpoint: (checkpointId: string) => Promise<void>;
  onRefresh?: () => Promise<void> | void;
}

interface StagedArtifactItem extends CheckpointArtifactInput {
  preview_url?: string;
  source?: 'upload' | 'worker';
}

const CADENCE_HOUR_PRESETS = [5, 6, 8, 10, 12] as const;

function formatBytes(bytes?: number): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes <= 0) return '—';
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    return `${Math.round(bytes / 1024)} KB`;
  }
  return `${bytes} B`;
}

function formatHours(hours: number): string {
  if (!Number.isFinite(hours)) return '0';
  const rounded = Math.round(hours * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

function formatTimestamp(iso: string, isZh: boolean): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  try {
    return d.toLocaleString(isZh ? 'zh-CN' : 'en-US', {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso.slice(0, 16).replace('T', ' ');
  }
}

function resolveArtifactKind(art: CheckpointArtifactBinding): CheckpointArtifactKind {
  if (
    art.kind === 'image' ||
    art.kind === 'video' ||
    art.kind === 'model3d' ||
    art.kind === 'report' ||
    art.kind === 'other'
  ) {
    return art.kind;
  }
  return classifyArtifact({
    filename: art.filename || art.key,
    content_type: art.content_type || '',
  });
}

function resolveArtifactUrl(art: CheckpointArtifactBinding): string {
  return art.preview_url || art.url || '';
}

function toWorkerArtifact(art: CheckpointArtifactBinding): WorkerArtifact {
  return {
    key: art.key,
    filename: art.filename || art.key.split('/').pop() || 'artifact',
    content_type: art.content_type || 'application/octet-stream',
    size_bytes: art.size_bytes ?? 0,
    preview_url: resolveArtifactUrl(art) || undefined,
  };
}

function parseTooSoonError(err: unknown): CheckpointTooSoonDetails | null {
  if (!(err instanceof ApiError)) return null;
  if (err.status !== 409 && err.code !== 'milestone_too_soon') return null;

  let parsed: CheckpointTooSoonDetails | null = null;
  if (err.details && typeof err.details === 'object') {
    parsed = err.details as CheckpointTooSoonDetails;
  } else if (err.rawBody) {
    try {
      const obj = JSON.parse(err.rawBody) as CheckpointTooSoonDetails;
      if (obj && typeof obj === 'object') parsed = obj;
    } catch {
      // ignore invalid JSON
    }
  }
  return {
    error: parsed?.error ?? err.code ?? 'milestone_too_soon',
    message: parsed?.message ?? err.message,
    min_interval_hours: parsed?.min_interval_hours,
    remaining_hours: parsed?.remaining_hours,
    next_allowed_at: parsed?.next_allowed_at,
  };
}

// Safe, deterministic inline Markdown renderer (inline code, bold, italic)
function renderInlineMarkdown(text: string): React.ReactNode[] {
  const tokens: React.ReactNode[] = [];
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*)/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let keyIdx = 0;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIdx) {
      tokens.push(text.slice(lastIdx, match.index));
    }
    const raw = match[0];
    if (raw.startsWith('`') && raw.endsWith('`')) {
      tokens.push(
        <code
          key={`md-i-${keyIdx++}`}
          className="px-1.5 py-0.5 rounded bg-[#080A0F] border border-white/[0.08] font-mono text-[12px] text-cyan-300"
        >
          {raw.slice(1, -1)}
        </code>,
      );
    } else if (raw.startsWith('**') && raw.endsWith('**')) {
      tokens.push(
        <strong key={`md-i-${keyIdx++}`} className="font-semibold text-white">
          {raw.slice(2, -2)}
        </strong>,
      );
    } else if (raw.startsWith('*') && raw.endsWith('*')) {
      tokens.push(
        <em key={`md-i-${keyIdx++}`} className="italic text-slate-200">
          {raw.slice(1, -1)}
        </em>,
      );
    }
    lastIdx = match.index + raw.length;
  }

  if (lastIdx < text.length) {
    tokens.push(text.slice(lastIdx));
  }
  return tokens.length > 0 ? tokens : [text];
}

const MilestoneMarkdown: React.FC<{ markdown: string }> = ({ markdown }) => {
  const blocks = useMemo(() => {
    const lines = (markdown || '').replace(/\r\n/g, '\n').split('\n');
    const out: Array<
      | { type: 'heading'; level: 1 | 2 | 3; text: string }
      | { type: 'ul'; items: string[] }
      | { type: 'ol'; items: string[] }
      | { type: 'code'; lang?: string; content: string }
      | { type: 'p'; text: string }
    > = [];

    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      const trimmed = line.trim();

      if (!trimmed) {
        i += 1;
        continue;
      }

      if (trimmed.startsWith('```')) {
        const lang = trimmed.slice(3).trim() || undefined;
        const codeLines: string[] = [];
        i += 1;
        while (i < lines.length && !lines[i].trim().startsWith('```')) {
          codeLines.push(lines[i]);
          i += 1;
        }
        if (i < lines.length) i += 1;
        out.push({ type: 'code', lang, content: codeLines.join('\n') });
        continue;
      }

      const headingMatch = /^(#{1,3})\s+(.+)$/.exec(trimmed);
      if (headingMatch) {
        const level = Math.min(3, headingMatch[1].length) as 1 | 2 | 3;
        out.push({ type: 'heading', level, text: headingMatch[2].trim() });
        i += 1;
        continue;
      }

      if (/^[-*+]\s+/.test(trimmed)) {
        const items: string[] = [];
        while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
          items.push(lines[i].trim().replace(/^[-*+]\s+/, ''));
          i += 1;
        }
        out.push({ type: 'ul', items });
        continue;
      }

      if (/^\d+\.\s+/.test(trimmed)) {
        const items: string[] = [];
        while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
          items.push(lines[i].trim().replace(/^\d+\.\s+/, ''));
          i += 1;
        }
        out.push({ type: 'ol', items });
        continue;
      }

      const paraLines: string[] = [trimmed];
      i += 1;
      while (
        i < lines.length &&
        lines[i].trim() !== '' &&
        !lines[i].trim().startsWith('```') &&
        !/^(#{1,3})\s+/.test(lines[i].trim()) &&
        !/^[-*+]\s+/.test(lines[i].trim()) &&
        !/^\d+\.\s+/.test(lines[i].trim())
      ) {
        paraLines.push(lines[i].trim());
        i += 1;
      }
      out.push({ type: 'p', text: paraLines.join(' ') });
    }

    return out;
  }, [markdown]);

  if (blocks.length === 0) return null;

  return (
    <div className="space-y-2.5 text-[13px] leading-[1.65] text-slate-300">
      {blocks.map((block, idx) => {
        if (block.type === 'heading') {
          if (block.level === 1) {
            return (
              <h4
                key={idx}
                className="font-display text-[15px] font-semibold text-white tracking-tight pt-1"
              >
                {renderInlineMarkdown(block.text)}
              </h4>
            );
          }
          if (block.level === 2) {
            return (
              <h5
                key={idx}
                className="font-display text-[13.5px] font-semibold text-slate-100 tracking-tight pt-0.5"
              >
                {renderInlineMarkdown(block.text)}
              </h5>
            );
          }
          return (
            <h6
              key={idx}
              className="text-xs font-mono uppercase tracking-[0.08em] text-cyan-300/90 pt-0.5"
            >
              {renderInlineMarkdown(block.text)}
            </h6>
          );
        }

        if (block.type === 'ul') {
          return (
            <ul key={idx} className="space-y-1.5 pl-1">
              {block.items.map((item, j) => (
                <li key={j} className="flex items-start gap-2.5 leading-[1.65]">
                  <span className="mt-[9px] h-1.5 w-1.5 rounded-full bg-cyan-400/80 shrink-0" />
                  <span>{renderInlineMarkdown(item)}</span>
                </li>
              ))}
            </ul>
          );
        }

        if (block.type === 'ol') {
          return (
            <ol key={idx} className="space-y-1.5 pl-1">
              {block.items.map((item, j) => (
                <li key={j} className="flex items-start gap-2.5 leading-[1.65]">
                  <span className="font-mono text-[11px] tabular-nums text-cyan-400/85 mt-0.5 shrink-0">
                    {j + 1}.
                  </span>
                  <span>{renderInlineMarkdown(item)}</span>
                </li>
              ))}
            </ol>
          );
        }

        if (block.type === 'code') {
          return (
            <pre
              key={idx}
              className="exorig-well rounded-md p-3 text-[11.5px] font-mono text-slate-200 overflow-x-auto leading-relaxed"
            >
              <code>{block.content}</code>
            </pre>
          );
        }

        return (
          <p key={idx} className="leading-[1.65] text-slate-300 text-pretty">
            {renderInlineMarkdown(block.text)}
          </p>
        );
      })}
    </div>
  );
};

export const CheckpointsPanel: React.FC<CheckpointsPanelProps> = ({
  projectName,
  checkpoints,
  policy,
  hoursSinceLast = null,
  nextAllowedAt = null,
  milestoneDue = false,
  loading = false,
  locks,
  workerArtifacts = [],
  onLoadWorkerArtifacts,
  onCreateCheckpoint,
  onPresignAndUpload,
  onAttachArtifacts,
  onUpdatePolicy,
  onPromoteToShowcase,
  onDeleteCheckpoint,
  onRefresh,
}) => {
  // CRITICAL: All hooks strictly at the top of the component
  const { tx, isZh } = useI18n();

  // Cadence policy popover state
  const [cadenceOpen, setCadenceOpen] = useState(false);
  const [draftMinHours, setDraftMinHours] = useState<number>(policy.min_interval_hours || 5);
  const [draftTargetHours, setDraftTargetHours] = useState<number>(
    policy.target_interval_hours || 8,
  );
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [policyError, setPolicyError] = useState<string | null>(null);

  // Lightbox, before/after compare, and expanded 3D model state
  const [lightboxArtifact, setLightboxArtifact] = useState<WorkerArtifact | null>(null);
  const [comparePair, setComparePair] = useState<{
    before: WorkerArtifact;
    after: WorkerArtifact;
  } | null>(null);
  const [expanded3dKeys, setExpanded3dKeys] = useState<Record<string, boolean>>({});

  // Record Milestone modal state
  const [recordOpen, setRecordOpen] = useState(false);
  const [recordTitle, setRecordTitle] = useState('');
  const [recordExplanation, setRecordExplanation] = useState('');
  const [recordBranch, setRecordBranch] = useState('');
  const [recordCommits, setRecordCommits] = useState('');
  const [recordStaged, setRecordStaged] = useState<StagedArtifactItem[]>([]);
  const [recordForce, setRecordForce] = useState(false);
  const [recordSubmitting, setRecordSubmitting] = useState(false);
  const [recordUploading, setRecordUploading] = useState(false);
  const [recordError, setRecordError] = useState<string | null>(null);
  const [tooSoonWarning, setTooSoonWarning] = useState<CheckpointTooSoonDetails | null>(null);
  const recordFileInputRef = useRef<HTMLInputElement | null>(null);

  // Attach Artifact modal state
  const [attachTargetCp, setAttachTargetCp] = useState<ProjectCheckpointRecord | null>(null);
  const [attachStaged, setAttachStaged] = useState<StagedArtifactItem[]>([]);
  const [attachUploading, setAttachUploading] = useState(false);
  const [attachSubmitting, setAttachSubmitting] = useState(false);
  const [attachError, setAttachError] = useState<string | null>(null);
  const attachFileInputRef = useRef<HTMLInputElement | null>(null);

  // Project worker artifacts pool (for binding inside Record & Attach modals)
  const [loadedWorkerArtifacts, setLoadedWorkerArtifacts] =
    useState<ProjectWorkerArtifactOption[]>(workerArtifacts);
  const [loadingWorkerArtifacts, setLoadingWorkerArtifacts] = useState(false);

  // Per-card action state
  const [promotingId, setPromotingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [actionBanner, setActionBanner] = useState<{
    tone: 'ok' | 'err';
    text: string;
  } | null>(null);

  useEffect(() => {
    setDraftMinHours(policy.min_interval_hours || 5);
    setDraftTargetHours(policy.target_interval_hours || 8);
  }, [policy.min_interval_hours, policy.target_interval_hours]);

  useEffect(() => {
    setLoadedWorkerArtifacts(workerArtifacts);
  }, [workerArtifacts]);

  // Sort checkpoints newest-first for timeline display
  const sortedCheckpoints = useMemo(() => {
    return [...checkpoints].sort((a, b) => {
      const ta = new Date(a.created_at).getTime();
      const tb = new Date(b.created_at).getTime();
      if (Number.isNaN(ta) || Number.isNaN(tb)) return 0;
      return tb - ta;
    });
  }, [checkpoints]);

  // Determine cooldown & status pill metrics
  const minInterval = policy.min_interval_hours || 5;
  const targetInterval = policy.target_interval_hours || 8;

  const cooldownRemainingHours = useMemo(() => {
    if (sortedCheckpoints.length === 0) return 0;
    if (nextAllowedAt) {
      const diffMs = new Date(nextAllowedAt).getTime() - Date.now();
      if (Number.isFinite(diffMs) && diffMs > 0) {
        return diffMs / (1000 * 60 * 60);
      }
    }
    if (hoursSinceLast !== null && hoursSinceLast < minInterval) {
      return Math.max(0, minInterval - hoursSinceLast);
    }
    return 0;
  }, [sortedCheckpoints.length, nextAllowedAt, hoursSinceLast, minInterval]);

  const isInCooldown = sortedCheckpoints.length > 0 && cooldownRemainingHours > 0;

  const nextMilestoneRemainingHours = useMemo(() => {
    if (sortedCheckpoints.length === 0 || milestoneDue) return 0;
    if (isInCooldown) return cooldownRemainingHours;
    if (hoursSinceLast !== null && hoursSinceLast < targetInterval) {
      return Math.max(0, targetInterval - hoursSinceLast);
    }
    return 0;
  }, [sortedCheckpoints.length, milestoneDue, isInCooldown, cooldownRemainingHours, hoursSinceLast, targetInterval]);

  const refreshWorkerArtifactsPool = async () => {
    if (!onLoadWorkerArtifacts) return;
    setLoadingWorkerArtifacts(true);
    try {
      const items = await onLoadWorkerArtifacts();
      setLoadedWorkerArtifacts(items);
    } catch {
      // non-fatal
    } finally {
      setLoadingWorkerArtifacts(false);
    }
  };

  const handleOpenRecordModal = () => {
    setRecordTitle('');
    setRecordExplanation('');
    setRecordBranch('');
    setRecordCommits('');
    setRecordStaged([]);
    setRecordForce(false);
    setRecordError(null);
    setTooSoonWarning(null);
    setRecordOpen(true);
    void refreshWorkerArtifactsPool();
  };

  const handleOpenAttachModal = (cp: ProjectCheckpointRecord) => {
    setAttachTargetCp(cp);
    setAttachStaged([]);
    setAttachError(null);
    void refreshWorkerArtifactsPool();
  };

  const handleSelectMinPreset = (hours: number) => {
    setDraftMinHours(hours);
    if (draftTargetHours < hours) {
      setDraftTargetHours(hours);
    }
  };

  const handleSelectTargetPreset = (hours: number) => {
    setDraftTargetHours(hours);
    if (draftMinHours > hours) {
      setDraftMinHours(hours);
    }
  };

  const handleSavePolicy = async () => {
    setSavingPolicy(true);
    setPolicyError(null);
    try {
      await onUpdatePolicy({
        min_interval_hours: draftMinHours,
        target_interval_hours: draftTargetHours,
      });
      setCadenceOpen(false);
    } catch (err: unknown) {
      setPolicyError(
        err instanceof Error
          ? err.message
          : tx('Failed to update cadence policy.', '更新节奏策略失败。'),
      );
    } finally {
      setSavingPolicy(false);
    }
  };

  const handleUploadFiles = async (
    files: FileList | null,
    target: 'record' | 'attach',
  ) => {
    if (!files || files.length === 0) return;
    const setUploading = target === 'record' ? setRecordUploading : setAttachUploading;
    const setStaged = target === 'record' ? setRecordStaged : setAttachStaged;
    const setErr = target === 'record' ? setRecordError : setAttachError;

    setUploading(true);
    setErr(null);
    try {
      const uploaded: StagedArtifactItem[] = [];
      for (const file of Array.from(files)) {
        const res = await onPresignAndUpload(file);
        uploaded.push({
          ...res,
          filename: res.filename || file.name,
          content_type: res.content_type || file.type || 'application/octet-stream',
          size_bytes: res.size_bytes ?? file.size,
          source: 'upload',
        });
      }
      setStaged((prev) => {
        const existingKeys = new Set(prev.map((x) => x.key));
        return [...prev, ...uploaded.filter((u) => !existingKeys.has(u.key))];
      });
    } catch (err: unknown) {
      setErr(
        err instanceof Error
          ? err.message
          : tx('Artifact upload failed.', '产物上传失败。'),
      );
    } finally {
      setUploading(false);
      if (target === 'record' && recordFileInputRef.current) {
        recordFileInputRef.current.value = '';
      }
      if (target === 'attach' && attachFileInputRef.current) {
        attachFileInputRef.current.value = '';
      }
    }
  };

  const toggleWorkerArtifactSelection = (
    art: ProjectWorkerArtifactOption,
    target: 'record' | 'attach',
  ) => {
    const setStaged = target === 'record' ? setRecordStaged : setAttachStaged;
    setStaged((prev) => {
      if (prev.some((item) => item.key === art.key)) {
        return prev.filter((item) => item.key !== art.key);
      }
      return [
        ...prev,
        {
          key: art.key,
          filename: art.filename,
          content_type: art.content_type,
          size_bytes: art.size_bytes,
          worker_id: art.worker_id,
          preview_url: art.preview_url,
          source: 'worker',
        },
      ];
    });
  };

  const handleSubmitRecord = async (e: React.FormEvent) => {
    e.preventDefault();
    const title = recordTitle.trim();
    const explanation = recordExplanation.trim();
    if (!title || !explanation) {
      setRecordError(
        tx(
          'Please enter both a milestone title and an explanation.',
          '请填写里程碑标题和进展说明。',
        ),
      );
      return;
    }

    setRecordSubmitting(true);
    setRecordError(null);
    try {
      const commitShas = recordCommits
        .split(/[,\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const artifacts: CheckpointArtifactInput[] = recordStaged.map((item) => ({
        key: item.key,
        filename: item.filename,
        content_type: item.content_type,
        size_bytes: item.size_bytes,
        ...(item.worker_id ? { worker_id: item.worker_id } : {}),
        ...(item.caption?.trim() ? { caption: item.caption.trim() } : {}),
      }));

      await onCreateCheckpoint({
        title,
        explanation_md: explanation,
        ...(artifacts.length > 0 ? { artifacts } : {}),
        ...(recordBranch.trim() ? { branch: recordBranch.trim() } : {}),
        ...(commitShas.length > 0 ? { commit_shas: commitShas } : {}),
        ...(recordForce ? { force: true } : {}),
      });
      setRecordOpen(false);
      setTooSoonWarning(null);
      setActionBanner({
        tone: 'ok',
        text: tx(`Recorded milestone "${title}".`, `已记录里程碑「${title}」。`),
      });
    } catch (err: unknown) {
      const tooSoon = parseTooSoonError(err);
      if (tooSoon) {
        setTooSoonWarning(tooSoon);
        setRecordError(null);
      } else {
        setRecordError(
          err instanceof Error
            ? err.message
            : tx('Failed to record milestone.', '记录里程碑失败。'),
        );
      }
    } finally {
      setRecordSubmitting(false);
    }
  };

  const handleSubmitAttach = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!attachTargetCp) return;
    if (attachStaged.length === 0) {
      setAttachError(
        tx(
          'Upload a file or select at least one worker artifact to attach.',
          '请上传本地文件或勾选至少一个云端产物进行追加。',
        ),
      );
      return;
    }

    setAttachSubmitting(true);
    setAttachError(null);
    try {
      const payload: CheckpointArtifactInput[] = attachStaged.map((item) => ({
        key: item.key,
        filename: item.filename,
        content_type: item.content_type,
        size_bytes: item.size_bytes,
        ...(item.worker_id ? { worker_id: item.worker_id } : {}),
        ...(item.caption?.trim() ? { caption: item.caption.trim() } : {}),
      }));
      await onAttachArtifacts(attachTargetCp.checkpoint_id, payload);
      setAttachTargetCp(null);
      setAttachStaged([]);
      setActionBanner({
        tone: 'ok',
        text: tx(
          `Attached ${payload.length} artifact${payload.length === 1 ? '' : 's'}.`,
          `已追加 ${payload.length} 个产物。`,
        ),
      });
    } catch (err: unknown) {
      setAttachError(
        err instanceof Error
          ? err.message
          : tx('Failed to attach artifacts.', '追加产物失败。'),
      );
    } finally {
      setAttachSubmitting(false);
    }
  };

  const handlePromote = async (cp: ProjectCheckpointRecord) => {
    setPromotingId(cp.checkpoint_id);
    setActionBanner(null);
    try {
      const res = await onPromoteToShowcase(cp.checkpoint_id);
      setActionBanner({
        tone: 'ok',
        text: isZh
          ? `已转存为展示页草稿（同步 ${res.staged_media_count} 个媒体文件）。`
          : `Promoted to Showcase draft (${res.staged_media_count} media item${res.staged_media_count === 1 ? '' : 's'} staged).`,
      });
    } catch (err: unknown) {
      setActionBanner({
        tone: 'err',
        text:
          err instanceof Error
            ? err.message
            : tx('Failed to promote milestone to Showcase.', '转存到展示页草稿失败。'),
      });
    } finally {
      setPromotingId(null);
    }
  };

  const handleConfirmDelete = async (cpId: string) => {
    setDeletingId(cpId);
    setActionBanner(null);
    try {
      await onDeleteCheckpoint(cpId);
      setConfirmDeleteId(null);
      setActionBanner({
        tone: 'ok',
        text: tx('Milestone deleted.', '已删除该里程碑。'),
      });
    } catch (err: unknown) {
      setActionBanner({
        tone: 'err',
        text:
          err instanceof Error
            ? err.message
            : tx('Failed to delete milestone.', '删除里程碑失败。'),
      });
    } finally {
      setDeletingId(null);
    }
  };

  const toggle3dExpanded = (artifactKey: string) => {
    setExpanded3dKeys((prev) => ({ ...prev, [artifactKey]: !prev[artifactKey] }));
  };

  const renderAuthorBadge = (cp: ProjectCheckpointRecord) => {
    const role = (cp.author_role || 'owner').toLowerCase();
    if (role === 'foreman') {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-cyan-400/[0.1] border border-cyan-400/30 text-[11px] font-medium text-cyan-200">
          <Bot className="w-3 h-3 text-cyan-400" />
          {cp.author_label || tx('Cloud Foreman', '云端工头')}
        </span>
      );
    }
    if (role === 'worker') {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-white/[0.05] border border-white/[0.12] text-[11px] font-medium text-slate-200">
          <Bot className="w-3 h-3 text-slate-400" />
          {cp.author_label || tx('Cloud Agent', '云端代理')}
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-white/[0.05] border border-white/[0.12] text-[11px] font-medium text-slate-200">
        <User className="w-3 h-3 text-slate-400" />
        {cp.author_label || tx('Owner', '项目负责人')}
      </span>
    );
  };

  return (
    <section
      data-testid="checkpoints-panel"
      className="exorig-panel rounded-xl overflow-hidden"
    >
      {/* Top Cadence & Action Bar */}
      <div className="px-5 py-4 border-b border-white/[0.07] bg-white/[0.015] flex flex-wrap items-center justify-between gap-4 relative">
        <div className="flex items-start gap-3 min-w-0">
          <div className="h-9 w-9 rounded-lg bg-cyan-400/[0.08] border border-cyan-400/25 flex items-center justify-center text-cyan-400 shrink-0 mt-0.5">
            <Flag className="w-4 h-4" />
          </div>
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2.5">
              <h2 className="font-display text-base font-semibold text-white tracking-tight">
                {tx('Project Milestones & Checkpoints', '项目里程碑与检查点')}
              </h2>
              <span className="text-[11px] font-mono tabular-nums px-2 py-0.5 rounded-full bg-white/[0.04] text-slate-300 border border-white/[0.08]">
                {isZh
                  ? `${sortedCheckpoints.length} 个里程碑`
                  : `${sortedCheckpoints.length} milestone${sortedCheckpoints.length === 1 ? '' : 's'}`}
              </span>
            </div>

            {/* Policy & Live Status Pills */}
            <div className="flex flex-wrap items-center gap-2 text-[11px]">
              <span
                data-testid="cadence-policy-pill"
                className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-[#080A0F] border border-white/[0.08] font-mono tabular-nums text-slate-300"
              >
                <CalendarClock className="w-3 h-3 text-cyan-400" />
                {isZh
                  ? `最小间隔 ${minInterval} 小时 · 目标 ${targetInterval} 小时`
                  : `Min ${minInterval}h · Target ${targetInterval}h`}
              </span>

              {sortedCheckpoints.length === 0 ? (
                <span
                  data-testid="cadence-status-pill"
                  className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md bg-cyan-400/[0.09] border border-cyan-400/30 font-mono text-cyan-200"
                >
                  <span className="h-1.5 w-1.5 rounded-full bg-cyan-400" />
                  {tx('Ready for first milestone', '可记录首个里程碑')}
                </span>
              ) : milestoneDue ? (
                <span
                  data-testid="cadence-status-pill"
                  className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md bg-cyan-400/[0.12] border border-cyan-400/45 font-mono tabular-nums text-cyan-200"
                >
                  <span className="h-1.5 w-1.5 rounded-full bg-cyan-400 animate-pulse" />
                  {hoursSinceLast !== null
                    ? isZh
                      ? `已到期 · 距上次 ${formatHours(hoursSinceLast)} 小时`
                      : `Milestone due · ${formatHours(hoursSinceLast)}h since last`
                    : tx('Milestone due', '已到里程碑周期')}
                </span>
              ) : (
                <span
                  data-testid="cadence-status-pill"
                  className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md border font-mono tabular-nums ${
                    isInCooldown
                      ? 'bg-amber-500/[0.09] border-amber-500/30 text-amber-200'
                      : 'bg-white/[0.04] border-white/[0.09] text-slate-300'
                  }`}
                >
                  <Clock className="w-3 h-3" />
                  {isZh
                    ? `距下次里程碑还剩 ${formatHours(nextMilestoneRemainingHours)} 小时`
                    : `Next milestone in ${formatHours(nextMilestoneRemainingHours)}h`}
                </span>
              )}
            </div>
          </div>
        </div>

        {/* Right Controls */}
        <div className="flex flex-wrap items-center gap-2 relative">
          {onRefresh && (
            <button
              type="button"
              onClick={() => void onRefresh()}
              aria-label={tx('Refresh milestones', '刷新里程碑')}
              className="inline-flex items-center justify-center h-8 w-8 rounded-md border border-white/[0.09] bg-white/[0.03] hover:bg-white/[0.07] text-slate-300 transition cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin text-cyan-400' : ''}`} />
            </button>
          )}

          {/* Inline Cadence Settings Popover Trigger */}
          <div className="relative">
            <button
              type="button"
              data-testid="cadence-settings-btn"
              aria-expanded={cadenceOpen}
              onClick={() => {
                setPolicyError(null);
                setCadenceOpen((v) => !v);
              }}
              className={`inline-flex items-center gap-1.5 h-8 px-3 rounded-md border text-xs font-medium transition cursor-pointer ${
                cadenceOpen
                  ? 'border-cyan-400/60 bg-cyan-400/[0.1] text-cyan-200'
                  : 'border-white/[0.09] bg-white/[0.03] hover:bg-white/[0.07] text-slate-200'
              }`}
            >
              <SlidersHorizontal className="w-3.5 h-3.5" />
              {tx('Cadence', '节奏设置')}
            </button>

            {cadenceOpen && (
              <div
                data-testid="cadence-settings-popover"
                className="absolute right-0 mt-2 w-72 z-30 exorig-modal rounded-lg p-4 space-y-4"
              >
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-white">
                    {tx('Milestone Cadence Policy', '里程碑节奏策略')}
                  </span>
                  <button
                    type="button"
                    onClick={() => setCadenceOpen(false)}
                    className="text-slate-400 hover:text-white cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>

                {/* Min Interval Preset Pills */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="text-slate-400">{tx('Minimum interval', '最小冷却间隔')}</span>
                    <span className="font-mono tabular-nums text-cyan-300">
                      {isZh ? `${draftMinHours} 小时` : `${draftMinHours}h`}
                    </span>
                  </div>
                  <div className="grid grid-cols-5 gap-1.5">
                    {CADENCE_HOUR_PRESETS.map((h) => {
                      const active = draftMinHours === h;
                      return (
                        <button
                          key={`min-${h}`}
                          type="button"
                          data-testid={`cadence-min-${h}h`}
                          aria-pressed={active}
                          onClick={() => handleSelectMinPreset(h)}
                          className={`py-1.5 rounded-md border text-[11px] font-mono tabular-nums transition cursor-pointer ${
                            active
                              ? 'bg-cyan-400/[0.14] border-cyan-400/70 text-cyan-200'
                              : 'bg-[#080A0F] border-white/[0.08] text-slate-400 hover:text-slate-200 hover:border-white/[0.16]'
                          }`}
                        >
                          {h}h
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Target Interval Preset Pills */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="text-slate-400">{tx('Target cadence', '目标里程碑周期')}</span>
                    <span className="font-mono tabular-nums text-cyan-300">
                      {isZh ? `${draftTargetHours} 小时` : `${draftTargetHours}h`}
                    </span>
                  </div>
                  <div className="grid grid-cols-5 gap-1.5">
                    {CADENCE_HOUR_PRESETS.map((h) => {
                      const active = draftTargetHours === h;
                      return (
                        <button
                          key={`target-${h}`}
                          type="button"
                          data-testid={`cadence-target-${h}h`}
                          aria-pressed={active}
                          onClick={() => handleSelectTargetPreset(h)}
                          className={`py-1.5 rounded-md border text-[11px] font-mono tabular-nums transition cursor-pointer ${
                            active
                              ? 'bg-cyan-400/[0.14] border-cyan-400/70 text-cyan-200'
                              : 'bg-[#080A0F] border-white/[0.08] text-slate-400 hover:text-slate-200 hover:border-white/[0.16]'
                          }`}
                        >
                          {h}h
                        </button>
                      );
                    })}
                  </div>
                </div>

                {policyError && (
                  <p className="text-[11px] text-rose-300 bg-rose-500/10 border border-rose-500/25 rounded px-2.5 py-1.5">
                    {policyError}
                  </p>
                )}

                <div className="flex items-center justify-end gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => setCadenceOpen(false)}
                    className="px-2.5 py-1 rounded-md text-[11px] text-slate-400 hover:text-white cursor-pointer"
                  >
                    {tx('Cancel', '取消')}
                  </button>
                  <button
                    type="button"
                    data-testid="cadence-save-btn"
                    disabled={savingPolicy}
                    onClick={() => void handleSavePolicy()}
                    className="inline-flex items-center gap-1.5 px-3 py-1 rounded-md bg-cyan-400 hover:bg-cyan-300 disabled:opacity-50 text-slate-950 font-medium text-[11px] cursor-pointer"
                  >
                    {savingPolicy && <Loader2 className="w-3 h-3 animate-spin" />}
                    {tx('Save Policy', '保存策略')}
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Primary CTA: Record Milestone */}
          <button
            type="button"
            data-testid="record-milestone-btn"
            onClick={handleOpenRecordModal}
            className="inline-flex items-center gap-1.5 h-8 px-3.5 rounded-md bg-cyan-400 hover:bg-cyan-300 text-slate-950 font-semibold text-xs transition cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            {tx('Record Milestone', '记录里程碑')}
          </button>
        </div>
      </div>

      {/* Feedback Banner */}
      {actionBanner && (
        <div
          className={`px-5 py-2.5 border-b text-xs flex items-center justify-between gap-3 ${
            actionBanner.tone === 'ok'
              ? 'bg-cyan-400/[0.06] border-cyan-400/20 text-cyan-200'
              : 'bg-rose-500/[0.08] border-rose-500/25 text-rose-200'
          }`}
        >
          <span className="flex items-center gap-2">
            {actionBanner.tone === 'ok' ? (
              <CheckCircle2 className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
            ) : (
              <AlertTriangle className="w-3.5 h-3.5 text-rose-400 shrink-0" />
            )}
            {actionBanner.text}
          </span>
          <button
            type="button"
            onClick={() => setActionBanner(null)}
            className="text-slate-400 hover:text-white cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      <div className="p-5 space-y-6">
        {/* Active Exclusive File Locks Strip */}
        {locks.length > 0 && (
          <div
            data-testid="active-locks-strip"
            className="exorig-well rounded-lg p-3.5 space-y-2.5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-semibold text-slate-200 tabular-nums">
                <Lock className="w-3.5 h-3.5 text-amber-400" />
                {isZh
                  ? `活跃独占文件锁（${locks.length}）`
                  : `Active Exclusive File Locks (${locks.length})`}
              </div>
              <span className="text-[11px] font-mono text-slate-500">
                {tx(
                  'Auto-released if a machine stops or disconnects',
                  '机器停止或断开连接时自动释放',
                )}
              </span>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
              {locks.map((lock) => (
                <div
                  key={lock.lock_id}
                  className="rounded-md border border-white/[0.08] bg-[#0E1218] px-3 py-2 text-[11px] font-mono space-y-1"
                >
                  <div className="text-slate-100 truncate" title={lock.path}>
                    {lock.path}
                  </div>
                  <div className="flex items-center justify-between text-slate-400 tabular-nums">
                    <span>{lock.worker_name}</span>
                    <span className="inline-flex items-center gap-1 text-amber-300">
                      <Clock className="w-3 h-3" />
                      {lock.expires_at}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Loading State */}
        {loading && sortedCheckpoints.length === 0 ? (
          <div className="py-14 flex flex-col items-center justify-center gap-2.5 text-xs font-mono text-slate-400">
            <Loader2 className="w-5 h-5 text-cyan-400 animate-spin" />
            <span>{tx('Loading project milestones...', '正在加载项目里程碑…')}</span>
          </div>
        ) : sortedCheckpoints.length === 0 ? (
          <div className="rounded-xl border border-dashed border-white/[0.1] bg-[#080A0F]/60 px-6 py-12 text-center space-y-3">
            <div className="h-10 w-10 rounded-lg bg-white/[0.04] border border-white/[0.08] flex items-center justify-center mx-auto text-cyan-400">
              <Layers className="w-5 h-5" />
            </div>
            <div className="space-y-1">
              <div className="font-display text-sm font-semibold text-white">
                {tx('No project milestones recorded yet', '尚未记录任何项目里程碑')}
              </div>
              <p className="text-xs text-slate-400 max-w-md mx-auto leading-relaxed">
                {tx(
                  'Record verified progress milestones every few hours with agent explanations, screenshots, gameplay clips, 3D renders, and telemetry reports — then promote highlights straight to your Showcase.',
                  '每隔数小时记录一次经验证的里程碑进展，聚合 Agent 说明、截图、实机录屏、3D 模型与评测报告，并可一键转存为公开展示页草稿。',
                )}
              </p>
            </div>
            <div className="pt-1">
              <button
                type="button"
                onClick={handleOpenRecordModal}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-md bg-cyan-400 hover:bg-cyan-300 text-slate-950 font-semibold text-xs transition cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                {tx('Record First Milestone', '记录首个里程碑')}
              </button>
            </div>
          </div>
        ) : (
          /* Milestone Timeline */
          <div className="relative space-y-6">
            {/* Subtle Obsidian vertical spine on larger viewports */}
            <div
              aria-hidden="true"
              className="hidden sm:block absolute left-[11px] top-5 bottom-5 w-px bg-gradient-to-b from-cyan-400/50 via-white/[0.09] to-transparent"
            />

            {sortedCheckpoints.map((cp, idx) => {
              const artifacts = Array.isArray(cp.artifacts) ? cp.artifacts : [];
              const images = artifacts.filter((a) => resolveArtifactKind(a) === 'image');
              const videos = artifacts.filter((a) => resolveArtifactKind(a) === 'video');
              const models = artifacts.filter((a) => resolveArtifactKind(a) === 'model3d');
              const reports = artifacts.filter((a) => resolveArtifactKind(a) === 'report');
              const others = artifacts.filter((a) => resolveArtifactKind(a) === 'other');

              // Previous milestone in chronological order (next item since newest-first)
              const prevMilestone = sortedCheckpoints[idx + 1];
              const prevImageBinding = prevMilestone?.artifacts?.find(
                (a) => resolveArtifactKind(a) === 'image' && Boolean(resolveArtifactUrl(a)),
              );
              const currPrimaryImage = images.find((a) => Boolean(resolveArtifactUrl(a)));
              const canComparePrev = Boolean(prevImageBinding && currPrimaryImage);

              const isLatest = idx === 0;
              const isPromoting = promotingId === cp.checkpoint_id;
              const isConfirmingDelete = confirmDeleteId === cp.checkpoint_id;
              const isDeleting = deletingId === cp.checkpoint_id;

              return (
                <div key={cp.checkpoint_id} className="relative sm:pl-8">
                  {/* Timeline Node Dot */}
                  <span
                    aria-hidden="true"
                    className={`hidden sm:flex absolute left-[5px] top-6 h-3.5 w-3.5 rounded-full border-2 items-center justify-center ${
                      isLatest
                        ? 'bg-[#07090D] border-cyan-400 shadow-[0_0_12px_rgba(34,211,238,0.55)]'
                        : 'bg-[#07090D] border-white/25'
                    }`}
                  >
                    {isLatest && <span className="h-1.5 w-1.5 rounded-full bg-cyan-400" />}
                  </span>

                  <article
                    data-testid={`milestone-card-${cp.checkpoint_id}`}
                    className="rounded-xl border border-white/[0.08] bg-[#0B0E14] hover:border-white/[0.14] transition overflow-hidden"
                  >
                    {/* Card Header */}
                    <div className="px-5 pt-5 pb-4 border-b border-white/[0.06] space-y-3">
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="space-y-1.5 min-w-0">
                          <div className="flex flex-wrap items-center gap-2.5">
                            <h3 className="font-display text-base sm:text-lg font-semibold text-white tracking-tight">
                              {cp.title}
                            </h3>
                            {renderAuthorBadge(cp)}
                            {cp.window_hours != null && Number.isFinite(cp.window_hours) && (
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-white/[0.04] border border-white/[0.08] text-[11px] font-mono tabular-nums text-slate-300">
                                <Clock className="w-3 h-3 text-cyan-400/80" />
                                {isZh
                                  ? `${formatHours(cp.window_hours)} 小时窗口`
                                  : `${formatHours(cp.window_hours)}h window`}
                              </span>
                            )}
                          </div>

                          {/* Metadata Chips Row */}
                          <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono tabular-nums text-slate-400">
                            <span title={cp.created_at}>
                              {formatTimestamp(cp.created_at, isZh)}
                            </span>

                            {cp.round_id != null && cp.round_id !== '' && (
                              <>
                                <span className="text-slate-600">·</span>
                                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-white/[0.03] border border-white/[0.07] text-slate-300">
                                  {isZh ? `第 ${cp.round_id} 轮` : `Round ${cp.round_id}`}
                                </span>
                              </>
                            )}

                            {cp.branch && (
                              <>
                                <span className="text-slate-600">·</span>
                                <span className="inline-flex items-center gap-1 text-slate-300">
                                  <GitBranch className="w-3 h-3 text-slate-500" />
                                  {cp.branch}
                                </span>
                              </>
                            )}

                            {cp.task_ids && cp.task_ids.length > 0 && (
                              <>
                                <span className="text-slate-600">·</span>
                                <span className="inline-flex items-center gap-1 text-slate-300">
                                  <ListChecks className="w-3 h-3 text-cyan-400/80" />
                                  {isZh
                                    ? `${cp.task_ids.length} 项任务`
                                    : `${cp.task_ids.length} task${cp.task_ids.length === 1 ? '' : 's'}`}
                                </span>
                              </>
                            )}

                            {cp.commit_shas && cp.commit_shas.length > 0 && (
                              <>
                                <span className="text-slate-600">·</span>
                                <span
                                  className="inline-flex items-center gap-1 text-cyan-300/90"
                                  title={cp.commit_shas.join(', ')}
                                >
                                  <GitCommit className="w-3 h-3" />
                                  {cp.commit_shas[0].slice(0, 7)}
                                  {cp.commit_shas.length > 1
                                    ? ` +${cp.commit_shas.length - 1}`
                                    : ''}
                                </span>
                              </>
                            )}

                            {cp.spend_usd != null && Number.isFinite(cp.spend_usd) && (
                              <>
                                <span className="text-slate-600">·</span>
                                <span className="inline-flex items-center gap-0.5 text-slate-200">
                                  <DollarSign className="w-3 h-3 text-cyan-400/80" />
                                  {cp.spend_usd.toFixed(2)}
                                </span>
                              </>
                            )}
                          </div>
                        </div>

                        <span className="text-[10px] font-mono text-slate-500 px-2 py-0.5 rounded bg-[#080A0F] border border-white/[0.06] shrink-0">
                          {cp.checkpoint_id}
                        </span>
                      </div>
                    </div>

                    {/* Card Body: Agent Explanation + Bound Artifacts */}
                    <div className="p-5 space-y-5">
                      {/* Agent Explanation Block */}
                      <div
                        data-testid={`milestone-explanation-${cp.checkpoint_id}`}
                        className="rounded-lg bg-[#080A0F]/80 border border-white/[0.06] px-4 py-3.5"
                      >
                        <MilestoneMarkdown markdown={cp.explanation_md} />
                      </div>

                      {/* Bound Artifacts Gallery */}
                      {artifacts.length > 0 && (
                        <div
                          data-testid={`milestone-artifacts-${cp.checkpoint_id}`}
                          className="space-y-4"
                        >
                          {/* Images Grid */}
                          {images.length > 0 && (
                            <div className="space-y-2.5">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <div className="flex items-center gap-1.5 text-[11px] font-mono uppercase tracking-[0.1em] text-slate-400">
                                  <ImageIcon className="w-3.5 h-3.5 text-cyan-400" />
                                  {isZh
                                    ? `视觉截图（${images.length}）`
                                    : `Visual Captures (${images.length})`}
                                </div>

                                {canComparePrev && prevImageBinding && currPrimaryImage && (
                                  <button
                                    type="button"
                                    data-testid={`compare-prev-btn-${cp.checkpoint_id}`}
                                    onClick={() =>
                                      setComparePair({
                                        before: toWorkerArtifact(prevImageBinding),
                                        after: toWorkerArtifact(currPrimaryImage),
                                      })
                                    }
                                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-cyan-400/35 bg-cyan-400/[0.08] hover:bg-cyan-400/[0.15] text-cyan-200 text-[11px] font-medium transition cursor-pointer"
                                  >
                                    <SplitSquareHorizontal className="w-3.5 h-3.5" />
                                    {tx('Compare w/ Previous', '与上一里程碑对比')}
                                  </button>
                                )}
                              </div>

                              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                                {images.map((img) => {
                                  const url = resolveArtifactUrl(img);
                                  const workerArt = toWorkerArtifact(img);
                                  return (
                                    <div
                                      key={img.key}
                                      className="group rounded-lg border border-white/[0.08] bg-[#080A0F] overflow-hidden hover:border-cyan-400/45 transition"
                                    >
                                      <button
                                        type="button"
                                        onClick={() => url && setLightboxArtifact(workerArt)}
                                        className="block w-full text-left cursor-pointer"
                                      >
                                        <div className="aspect-video bg-[#07090D] relative overflow-hidden flex items-center justify-center">
                                          {url ? (
                                            <img
                                              src={url}
                                              alt={img.caption || img.filename}
                                              loading="lazy"
                                              className="w-full h-full object-cover group-hover:scale-[1.02] transition duration-300"
                                            />
                                          ) : (
                                            <ImageIcon className="w-6 h-6 text-slate-600" />
                                          )}
                                          <span className="absolute top-2 right-2 px-1.5 py-0.5 rounded bg-black/70 border border-white/[0.12] text-[10px] font-mono text-slate-200 opacity-0 group-hover:opacity-100 transition">
                                            {tx('Inspect', '查看大图')}
                                          </span>
                                        </div>
                                        <div className="px-3 py-2 space-y-0.5">
                                          <div className="text-xs font-medium text-slate-100 truncate">
                                            {img.caption || img.filename}
                                          </div>
                                          <div className="flex items-center justify-between text-[10px] font-mono text-slate-500">
                                            <span className="truncate">{img.filename}</span>
                                            {img.size_bytes ? (
                                              <span className="shrink-0 ml-2">
                                                {formatBytes(img.size_bytes)}
                                              </span>
                                            ) : null}
                                          </div>
                                        </div>
                                      </button>
                                    </div>
                                  );
                                })}
                              </div>
                            </div>
                          )}

                          {/* Videos Grid */}
                          {videos.length > 0 && (
                            <div className="space-y-2.5">
                              <div className="flex items-center gap-1.5 text-[11px] font-mono uppercase tracking-[0.1em] text-slate-400">
                                <Film className="w-3.5 h-3.5 text-cyan-400" />
                                {isZh
                                  ? `实机录屏与动画（${videos.length}）`
                                  : `Video Captures (${videos.length})`}
                              </div>

                              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                                {videos.map((vid) => {
                                  const url = resolveArtifactUrl(vid);
                                  const workerArt = toWorkerArtifact(vid);
                                  return (
                                    <button
                                      key={vid.key}
                                      type="button"
                                      data-testid={`milestone-video-card-${vid.key}`}
                                      onClick={() => url && setLightboxArtifact(workerArt)}
                                      className="group text-left rounded-lg border border-white/[0.08] bg-[#080A0F] overflow-hidden hover:border-cyan-400/50 transition cursor-pointer"
                                    >
                                      <div className="aspect-video bg-[#07090D] relative overflow-hidden flex items-center justify-center">
                                        {url ? (
                                          <video
                                            src={url}
                                            muted
                                            playsInline
                                            preload="metadata"
                                            className="w-full h-full object-cover opacity-80 group-hover:opacity-95 transition"
                                          />
                                        ) : null}
                                        <div className="absolute inset-0 bg-gradient-to-t from-black/70 via-black/20 to-transparent flex items-center justify-center">
                                          <span className="h-11 w-11 rounded-full bg-[#080A0F]/85 border border-cyan-400/60 text-cyan-300 flex items-center justify-center shadow-[0_0_24px_rgba(34,211,238,0.3)] group-hover:scale-105 transition">
                                            <Play className="w-4 h-4 fill-current ml-0.5" />
                                          </span>
                                        </div>
                                        <span className="absolute bottom-2 right-2 px-2 py-0.5 rounded bg-black/75 border border-white/[0.12] text-[10px] font-mono text-cyan-200">
                                          {tx('0.5x–2x · 30fps step', '倍速 · 30fps 逐帧')}
                                        </span>
                                      </div>
                                      <div className="px-3 py-2 flex items-center justify-between gap-2">
                                        <div className="min-w-0">
                                          <div className="text-xs font-medium text-slate-100 truncate">
                                            {vid.caption || vid.filename}
                                          </div>
                                          <div className="text-[10px] font-mono text-slate-500 truncate">
                                            {vid.filename}
                                          </div>
                                        </div>
                                        {vid.size_bytes ? (
                                          <span className="text-[10px] font-mono text-slate-500 shrink-0">
                                            {formatBytes(vid.size_bytes)}
                                          </span>
                                        ) : null}
                                      </div>
                                    </button>
                                  );
                                })}
                              </div>
                            </div>
                          )}

                          {/* 3D Models (Expandable Inline Model3DViewer) */}
                          {models.length > 0 && (
                            <div className="space-y-2.5">
                              <div className="flex items-center gap-1.5 text-[11px] font-mono uppercase tracking-[0.1em] text-slate-400">
                                <Box className="w-3.5 h-3.5 text-cyan-400" />
                                {isZh
                                  ? `3D 资产模型（${models.length}）`
                                  : `3D Assets (${models.length})`}
                              </div>

                              <div className="space-y-2.5">
                                {models.map((mdl) => {
                                  const url = resolveArtifactUrl(mdl);
                                  const expanded = Boolean(expanded3dKeys[mdl.key]);
                                  return (
                                    <div
                                      key={mdl.key}
                                      data-testid={`milestone-3d-card-${mdl.key}`}
                                      className="rounded-lg border border-white/[0.08] bg-[#080A0F] overflow-hidden"
                                    >
                                      <div className="px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2">
                                        <div className="flex items-center gap-2.5 min-w-0">
                                          <span className="px-1.5 py-0.5 rounded bg-cyan-400/[0.1] border border-cyan-400/25 text-[10px] font-mono text-cyan-300">
                                            {artifactExtensionBadge(mdl.filename)}
                                          </span>
                                          <div className="min-w-0">
                                            <div className="text-xs font-medium text-white truncate">
                                              {mdl.caption || mdl.filename}
                                            </div>
                                            <div className="text-[10px] font-mono text-slate-500 truncate">
                                              {mdl.filename}
                                              {mdl.size_bytes
                                                ? ` · ${formatBytes(mdl.size_bytes)}`
                                                : ''}
                                            </div>
                                          </div>
                                        </div>

                                        <div className="flex items-center gap-2">
                                          {url && (
                                            <button
                                              type="button"
                                              data-testid={`toggle-3d-btn-${mdl.key}`}
                                              aria-expanded={expanded}
                                              onClick={() => toggle3dExpanded(mdl.key)}
                                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-cyan-400/35 bg-cyan-400/[0.08] hover:bg-cyan-400/[0.15] text-cyan-200 text-[11px] font-medium transition cursor-pointer"
                                            >
                                              {expanded ? (
                                                <>
                                                  <ChevronUp className="w-3.5 h-3.5" />
                                                  {tx('Hide 3D', '收起 3D')}
                                                </>
                                              ) : (
                                                <>
                                                  <ChevronDown className="w-3.5 h-3.5" />
                                                  {tx('Inspect 3D', '展开 3D 视口')}
                                                </>
                                              )}
                                            </button>
                                          )}
                                          {url && (
                                            <button
                                              type="button"
                                              onClick={() =>
                                                setLightboxArtifact(toWorkerArtifact(mdl))
                                              }
                                              className="px-2 py-1 rounded-md border border-white/[0.09] bg-white/[0.03] hover:bg-white/[0.07] text-[11px] font-mono text-slate-300 cursor-pointer"
                                            >
                                              {tx('Fullscreen', '全屏')}
                                            </button>
                                          )}
                                        </div>
                                      </div>

                                      {expanded && url && (
                                        <div className="px-3.5 pb-3.5 pt-2 border-t border-white/[0.06]">
                                          <Model3DViewer
                                            url={url}
                                            filename={mdl.filename}
                                            heightClass="h-[340px]"
                                          />
                                        </div>
                                      )}
                                    </div>
                                  );
                                })}
                              </div>
                            </div>
                          )}

                          {/* Structured Reports (Inline ReportArtifactCard) */}
                          {reports.length > 0 && (
                            <div className="space-y-2.5">
                              <div className="flex items-center gap-1.5 text-[11px] font-mono uppercase tracking-[0.1em] text-slate-400">
                                <FileJson className="w-3.5 h-3.5 text-cyan-400" />
                                {isZh
                                  ? `质量与性能报告（${reports.length}）`
                                  : `Quality & Telemetry Reports (${reports.length})`}
                              </div>

                              <div className="space-y-3">
                                {reports.map((rep) => {
                                  const url = resolveArtifactUrl(rep);
                                  return (
                                    <div
                                      key={rep.key}
                                      data-testid={`milestone-report-card-${rep.key}`}
                                      className="rounded-lg border border-white/[0.08] bg-[#080A0F] p-3.5 space-y-2"
                                    >
                                      {rep.caption && (
                                        <div className="text-xs font-medium text-slate-200">
                                          {rep.caption}
                                        </div>
                                      )}
                                      <ReportArtifactCard
                                        url={url || undefined}
                                        filename={rep.filename}
                                      />
                                    </div>
                                  );
                                })}
                              </div>
                            </div>
                          )}

                          {/* Other Files */}
                          {others.length > 0 && (
                            <div className="space-y-2">
                              <div className="flex items-center gap-1.5 text-[11px] font-mono uppercase tracking-[0.1em] text-slate-400">
                                <FileText className="w-3.5 h-3.5 text-slate-400" />
                                {isZh
                                  ? `其他附件（${others.length}）`
                                  : `Other Files (${others.length})`}
                              </div>
                              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                                {others.map((file) => {
                                  const url = resolveArtifactUrl(file);
                                  return (
                                    <div
                                      key={file.key}
                                      className="rounded-md border border-white/[0.08] bg-[#080A0F] px-3 py-2 flex items-center justify-between gap-2"
                                    >
                                      <div className="flex items-center gap-2 min-w-0">
                                        <span className="px-1.5 py-0.5 rounded bg-white/[0.05] text-[10px] font-mono text-slate-300 shrink-0">
                                          {artifactExtensionBadge(file.filename)}
                                        </span>
                                        <div className="min-w-0">
                                          <div className="text-xs text-slate-200 truncate">
                                            {file.caption || file.filename}
                                          </div>
                                          <div className="text-[10px] font-mono text-slate-500 truncate">
                                            {file.filename}
                                            {file.size_bytes
                                              ? ` · ${formatBytes(file.size_bytes)}`
                                              : ''}
                                          </div>
                                        </div>
                                      </div>
                                      {url && (
                                        <a
                                          href={url}
                                          target="_blank"
                                          rel="noreferrer"
                                          className="inline-flex items-center gap-1 px-2 py-1 rounded border border-white/[0.09] bg-white/[0.03] hover:bg-white/[0.08] text-[11px] font-mono text-cyan-300 shrink-0"
                                        >
                                          <Download className="w-3 h-3" />
                                          {tx('Download', '下载')}
                                        </a>
                                      )}
                                    </div>
                                  );
                                })}
                              </div>
                            </div>
                          )}
                        </div>
                      )}
                    </div>

                    {/* Card Footer Actions */}
                    <div className="px-5 py-3 border-t border-white/[0.06] bg-white/[0.012] flex flex-wrap items-center justify-between gap-2.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          data-testid={`attach-artifact-btn-${cp.checkpoint_id}`}
                          onClick={() => handleOpenAttachModal(cp)}
                          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-white/[0.09] bg-white/[0.03] hover:bg-white/[0.07] text-slate-200 text-xs font-medium transition cursor-pointer"
                        >
                          <Paperclip className="w-3.5 h-3.5 text-slate-400" />
                          {tx('Attach Artifact', '追加产物')}
                        </button>

                        {cp.promoted_showcase_post_id ? (
                          <span
                            data-testid={`promoted-showcase-badge-${cp.checkpoint_id}`}
                            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md bg-cyan-400/[0.1] border border-cyan-400/35 text-cyan-200 text-xs font-medium"
                          >
                            <Check className="w-3.5 h-3.5 text-cyan-400" />
                            {tx('Draft in Showcase', '已转存为展示页草稿')}
                          </span>
                        ) : (
                          <button
                            type="button"
                            data-testid={`promote-showcase-btn-${cp.checkpoint_id}`}
                            disabled={isPromoting}
                            onClick={() => void handlePromote(cp)}
                            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-cyan-400/35 bg-cyan-400/[0.07] hover:bg-cyan-400/[0.14] disabled:opacity-50 text-cyan-200 text-xs font-medium transition cursor-pointer"
                          >
                            {isPromoting ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <Sparkles className="w-3.5 h-3.5 text-cyan-400" />
                            )}
                            {tx('Promote to Showcase Draft', '转存为展示页草稿')}
                          </button>
                        )}
                      </div>

                      {/* Owner Delete with Confirmation */}
                      <div className="flex items-center gap-1.5">
                        {isConfirmingDelete ? (
                          <>
                            <span className="text-[11px] text-rose-300 mr-1">
                              {tx('Delete milestone?', '确认删除？')}
                            </span>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(null)}
                              className="px-2 py-1 rounded text-[11px] text-slate-400 hover:text-white cursor-pointer"
                            >
                              {tx('Cancel', '取消')}
                            </button>
                            <button
                              type="button"
                              data-testid={`confirm-delete-btn-${cp.checkpoint_id}`}
                              disabled={isDeleting}
                              onClick={() => void handleConfirmDelete(cp.checkpoint_id)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-rose-500/85 hover:bg-rose-500 disabled:opacity-50 text-white text-[11px] font-medium cursor-pointer"
                            >
                              {isDeleting && <Loader2 className="w-3 h-3 animate-spin" />}
                              {tx('Confirm Delete', '确认删除')}
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            data-testid={`delete-milestone-btn-${cp.checkpoint_id}`}
                            onClick={() => setConfirmDeleteId(cp.checkpoint_id)}
                            className="inline-flex items-center gap-1 px-2 py-1.5 rounded-md text-slate-500 hover:text-rose-300 hover:bg-rose-500/[0.08] text-xs transition cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                            {tx('Delete', '删除')}
                          </button>
                        )}
                      </div>
                    </div>
                  </article>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Record Milestone Modal */}
      {recordOpen && (
        <div
          data-testid="record-milestone-modal"
          className="fixed inset-0 z-50 bg-black/80 backdrop-blur-md flex items-center justify-center p-4"
          onClick={() => !recordSubmitting && setRecordOpen(false)}
        >
          <div
            className="w-full max-w-2xl exorig-modal rounded-xl overflow-hidden max-h-[90vh] flex flex-col"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-3.5 border-b border-white/[0.08] flex items-center justify-between bg-white/[0.02]">
              <div className="flex items-center gap-2">
                <Flag className="w-4 h-4 text-cyan-400" />
                <h3 className="font-display text-sm font-semibold text-white">
                  {tx('Record Project Milestone', '记录项目里程碑')}
                </h3>
                {projectName && (
                  <span className="text-[11px] font-mono text-slate-400">· {projectName}</span>
                )}
              </div>
              <button
                type="button"
                aria-label={tx('Close modal', '关闭弹窗')}
                onClick={() => setRecordOpen(false)}
                className="text-slate-400 hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form
              onSubmit={(e) => void handleSubmitRecord(e)}
              className="p-5 space-y-4 overflow-y-auto text-xs"
            >
              {/* Cooldown Warning Banner */}
              {(isInCooldown || tooSoonWarning) && (
                <div
                  data-testid="cooldown-warning-banner"
                  className="rounded-lg border border-amber-500/35 bg-amber-500/[0.08] p-3.5 space-y-2.5"
                >
                  <div className="flex items-start gap-2.5">
                    <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                    <div className="space-y-1">
                      <div className="font-semibold text-amber-200">
                        {tx(
                          'Inside minimum cadence cooldown window',
                          '当前处于最小里程碑冷却间隔内',
                        )}
                      </div>
                      <p className="text-amber-100/85 leading-relaxed">
                        {tooSoonWarning?.message
                          ? tooSoonWarning.message
                          : isZh
                            ? `距离 ${minInterval} 小时最小间隔还剩约 ${formatHours(cooldownRemainingHours)} 小时。建议等待窗口到期以保持时间线精炼，或作为项目负责人强行立即记录。`
                            : `About ${formatHours(cooldownRemainingHours)}h remaining before the ${minInterval}h minimum interval elapses. Wait for the cadence window or force-record as project owner.`}
                      </p>
                    </div>
                  </div>
                  <label className="flex items-center gap-2 text-amber-100 font-medium cursor-pointer pl-6">
                    <input
                      type="checkbox"
                      data-testid="force-create-checkbox"
                      checked={recordForce}
                      onChange={(e) => setRecordForce(e.target.checked)}
                      className="accent-cyan-400"
                    />
                    {tx('Force create now', '强行立即记录')}
                  </label>
                </div>
              )}

              {/* Title */}
              <div className="space-y-1.5">
                <label className="block text-[11px] font-medium text-slate-300">
                  {tx('Milestone Title', '里程碑标题')} *
                </label>
                <input
                  type="text"
                  required
                  value={recordTitle}
                  onChange={(e) => setRecordTitle(e.target.value)}
                  placeholder={tx(
                    'e.g. Lighting pass & combat AI loop verified at 60fps',
                    '例如：主场景光照与战斗 AI 循环 60fps 验证通过',
                  )}
                  className="w-full rounded-md bg-[#080A0F] border border-white/[0.1] focus:border-cyan-400/70 focus:outline-none px-3 py-2 text-xs text-white placeholder:text-slate-600"
                />
              </div>

              {/* Explanation Markdown */}
              <div className="space-y-1.5">
                <label className="block text-[11px] font-medium text-slate-300">
                  {tx('Progress Explanation (Markdown)', '进展说明（支持 Markdown）')} *
                </label>
                <textarea
                  required
                  rows={5}
                  value={recordExplanation}
                  onChange={(e) => setRecordExplanation(e.target.value)}
                  placeholder={tx(
                    '## What shipped\n- Completed volumetric fog pass\n- Verified frame pacing under `16.6ms` budget',
                    '## 本阶段完成\n- 完成体积雾渲染与光照烘焙\n- 帧耗时稳定控制在 `16.6ms` 预算内',
                  )}
                  className="w-full rounded-md bg-[#080A0F] border border-white/[0.1] focus:border-cyan-400/70 focus:outline-none px-3 py-2 text-xs font-mono leading-relaxed text-slate-100 placeholder:text-slate-600"
                />
              </div>

              {/* Optional Branch & Commit SHAs */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <label className="block text-[11px] font-medium text-slate-400">
                    {tx('Branch (optional)', '分支（可选）')}
                  </label>
                  <input
                    type="text"
                    value={recordBranch}
                    onChange={(e) => setRecordBranch(e.target.value)}
                    placeholder="main"
                    className="w-full rounded-md bg-[#080A0F] border border-white/[0.1] focus:border-cyan-400/70 focus:outline-none px-3 py-1.5 text-xs font-mono text-white placeholder:text-slate-600"
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="block text-[11px] font-medium text-slate-400">
                    {tx('Commit SHA(s) (optional)', '提交 SHA（可选，逗号分隔）')}
                  </label>
                  <input
                    type="text"
                    value={recordCommits}
                    onChange={(e) => setRecordCommits(e.target.value)}
                    placeholder="a1b2c3d, 9f8e7d6"
                    className="w-full rounded-md bg-[#080A0F] border border-white/[0.1] focus:border-cyan-400/70 focus:outline-none px-3 py-1.5 text-xs font-mono text-white placeholder:text-slate-600"
                  />
                </div>
              </div>

              {/* Bind Artifacts Section */}
              <div className="exorig-well rounded-lg p-3.5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="text-xs font-semibold text-white">
                      {tx('Bind Artifacts', '绑定里程碑产物')}
                    </div>
                    <div className="text-[11px] text-slate-500">
                      {tx(
                        'Upload screenshots, MP4 clips, GLB models, or JSON reports — or pick from project workers.',
                        '上传本地截图、MP4 录屏、GLB 模型或 JSON 报告，或直接勾选项目云端机器产物。',
                      )}
                    </div>
                  </div>
                  <label className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-cyan-400/40 bg-cyan-400/[0.08] hover:bg-cyan-400/[0.16] text-cyan-200 text-[11px] font-medium cursor-pointer">
                    {recordUploading ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Upload className="w-3.5 h-3.5" />
                    )}
                    {tx('Upload Local Files', '上传本地文件')}
                    <input
                      ref={recordFileInputRef}
                      type="file"
                      multiple
                      accept="image/*,video/*,.glb,.gltf,.json,.pdf,.txt,.md,.zip"
                      onChange={(e) => void handleUploadFiles(e.target.files, 'record')}
                      className="hidden"
                    />
                  </label>
                </div>

                {/* Pick Existing Project Worker Artifacts */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-[11px] text-slate-400">
                    <span>
                      {tx('Existing project worker artifacts', '已有云端机器产物')}
                    </span>
                    {loadingWorkerArtifacts && (
                      <Loader2 className="w-3 h-3 text-cyan-400 animate-spin" />
                    )}
                  </div>
                  {loadedWorkerArtifacts.length === 0 ? (
                    <div className="text-[11px] text-slate-500 font-mono py-2">
                      {loadingWorkerArtifacts
                        ? tx('Scanning worker artifacts...', '正在扫描云端产物…')
                        : tx(
                            'No uploaded worker artifacts found for this project yet.',
                            '当前项目暂未检测到云端机器上传的产物。',
                          )}
                    </div>
                  ) : (
                    <div className="max-h-36 overflow-y-auto space-y-1.5 pr-1">
                      {loadedWorkerArtifacts.map((art) => {
                        const selected = recordStaged.some((s) => s.key === art.key);
                        return (
                          <label
                            key={art.key}
                            className={`flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md border text-[11px] cursor-pointer transition ${
                              selected
                                ? 'bg-cyan-400/[0.08] border-cyan-400/50 text-white'
                                : 'bg-[#0B0E14] border-white/[0.07] text-slate-300 hover:border-white/[0.14]'
                            }`}
                          >
                            <span className="flex items-center gap-2 min-w-0">
                              <input
                                type="checkbox"
                                checked={selected}
                                onChange={() => toggleWorkerArtifactSelection(art, 'record')}
                                className="accent-cyan-400"
                              />
                              <span className="font-mono truncate">{art.filename}</span>
                            </span>
                            <span className="text-[10px] font-mono text-slate-500 shrink-0">
                              {art.worker_name || art.worker_id} · {formatBytes(art.size_bytes)}
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* Staged Artifacts List */}
                {recordStaged.length > 0 && (
                  <div className="space-y-1.5 pt-2 border-t border-white/[0.06]">
                    <div className="text-[11px] font-mono text-cyan-300">
                      {isZh
                        ? `已选定 ${recordStaged.length} 个产物`
                        : `${recordStaged.length} artifact${recordStaged.length === 1 ? '' : 's'} staged`}
                    </div>
                    {recordStaged.map((item) => (
                      <div
                        key={item.key}
                        className="flex items-center gap-2 rounded-md bg-[#0B0E14] border border-white/[0.08] px-2.5 py-1.5"
                      >
                        <span className="font-mono text-[11px] text-slate-200 truncate max-w-[180px]">
                          {item.filename || item.key}
                        </span>
                        <input
                          type="text"
                          value={item.caption ?? ''}
                          onChange={(e) =>
                            setRecordStaged((prev) =>
                              prev.map((x) =>
                                x.key === item.key ? { ...x, caption: e.target.value } : x,
                              ),
                            )
                          }
                          placeholder={tx('Optional caption...', '可选说明…')}
                          className="flex-1 bg-transparent border-b border-white/[0.08] focus:border-cyan-400/60 focus:outline-none text-[11px] text-slate-200 placeholder:text-slate-600 px-1 py-0.5"
                        />
                        <button
                          type="button"
                          onClick={() =>
                            setRecordStaged((prev) => prev.filter((x) => x.key !== item.key))
                          }
                          className="text-slate-500 hover:text-rose-300 cursor-pointer"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {recordError && (
                <div className="rounded-md border border-rose-500/30 bg-rose-500/[0.08] px-3 py-2 text-rose-200">
                  {recordError}
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-white/[0.06]">
                <button
                  type="button"
                  onClick={() => setRecordOpen(false)}
                  className="px-3.5 py-1.5 rounded-md border border-white/[0.09] bg-white/[0.03] hover:bg-white/[0.06] text-slate-300 cursor-pointer"
                >
                  {tx('Cancel', '取消')}
                </button>
                <button
                  type="submit"
                  data-testid="submit-milestone-btn"
                  disabled={recordSubmitting || recordUploading}
                  className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-md bg-cyan-400 hover:bg-cyan-300 disabled:opacity-50 text-slate-950 font-semibold cursor-pointer"
                >
                  {recordSubmitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  {tx('Save Milestone', '保存里程碑')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Attach Artifact Modal */}
      {attachTargetCp && (
        <div
          data-testid="attach-artifact-modal"
          className="fixed inset-0 z-50 bg-black/80 backdrop-blur-md flex items-center justify-center p-4"
          onClick={() => !attachSubmitting && setAttachTargetCp(null)}
        >
          <div
            className="w-full max-w-xl exorig-modal rounded-xl overflow-hidden max-h-[85vh] flex flex-col"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-3.5 border-b border-white/[0.08] flex items-center justify-between bg-white/[0.02]">
              <div className="flex items-center gap-2 min-w-0">
                <Paperclip className="w-4 h-4 text-cyan-400 shrink-0" />
                <h3 className="font-display text-sm font-semibold text-white truncate">
                  {tx('Attach Artifacts to Milestone', '为里程碑追加产物')}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setAttachTargetCp(null)}
                className="text-slate-400 hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form
              onSubmit={(e) => void handleSubmitAttach(e)}
              className="p-5 space-y-4 overflow-y-auto text-xs"
            >
              <div className="text-slate-400">
                {tx('Target milestone:', '目标里程碑：')}{' '}
                <span className="text-white font-medium">{attachTargetCp.title}</span>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 exorig-well rounded-lg p-3.5">
                <span className="text-slate-300">
                  {tx(
                    'Upload screenshot, MP4, GLB, or JSON directly to S3',
                    '直接上传本地截图、MP4、GLB 或 JSON 到对象存储',
                  )}
                </span>
                <label className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-cyan-400 hover:bg-cyan-300 text-slate-950 font-semibold text-[11px] cursor-pointer">
                  {attachUploading ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Upload className="w-3.5 h-3.5" />
                  )}
                  {tx('Choose Files', '选择文件')}
                  <input
                    ref={attachFileInputRef}
                    type="file"
                    multiple
                    accept="image/*,video/*,.glb,.gltf,.json,.pdf,.txt,.md,.zip"
                    onChange={(e) => void handleUploadFiles(e.target.files, 'attach')}
                    className="hidden"
                  />
                </label>
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[11px] text-slate-400">
                  <span>{tx('Or pick from project worker artifacts', '或勾选云端机器产物')}</span>
                  {loadingWorkerArtifacts && (
                    <Loader2 className="w-3 h-3 text-cyan-400 animate-spin" />
                  )}
                </div>
                {loadedWorkerArtifacts.length === 0 ? (
                  <div className="text-[11px] text-slate-500 font-mono py-2">
                    {tx('No worker artifacts available.', '暂无可选云端产物。')}
                  </div>
                ) : (
                  <div className="max-h-40 overflow-y-auto space-y-1.5 pr-1">
                    {loadedWorkerArtifacts.map((art) => {
                      const selected = attachStaged.some((s) => s.key === art.key);
                      return (
                        <label
                          key={art.key}
                          className={`flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md border text-[11px] cursor-pointer ${
                            selected
                              ? 'bg-cyan-400/[0.08] border-cyan-400/50 text-white'
                              : 'bg-[#080A0F] border-white/[0.08] text-slate-300'
                          }`}
                        >
                          <span className="flex items-center gap-2 min-w-0">
                            <input
                              type="checkbox"
                              checked={selected}
                              onChange={() => toggleWorkerArtifactSelection(art, 'attach')}
                              className="accent-cyan-400"
                            />
                            <span className="font-mono truncate">{art.filename}</span>
                          </span>
                          <span className="text-[10px] font-mono text-slate-500 shrink-0">
                            {formatBytes(art.size_bytes)}
                          </span>
                        </label>
                      );
                    })}
                  </div>
                )}
              </div>

              {attachStaged.length > 0 && (
                <div className="space-y-1.5 pt-2 border-t border-white/[0.06]">
                  <div className="text-[11px] font-mono text-cyan-300">
                    {isZh
                      ? `待追加 ${attachStaged.length} 个产物`
                      : `${attachStaged.length} ready to attach`}
                  </div>
                  {attachStaged.map((item) => (
                    <div
                      key={item.key}
                      className="flex items-center gap-2 rounded-md bg-[#080A0F] border border-white/[0.08] px-2.5 py-1.5"
                    >
                      <span className="font-mono text-[11px] text-slate-200 truncate max-w-[180px]">
                        {item.filename || item.key}
                      </span>
                      <input
                        type="text"
                        value={item.caption ?? ''}
                        onChange={(e) =>
                          setAttachStaged((prev) =>
                            prev.map((x) =>
                              x.key === item.key ? { ...x, caption: e.target.value } : x,
                            ),
                          )
                        }
                        placeholder={tx('Optional caption...', '可选说明…')}
                        className="flex-1 bg-transparent border-b border-white/[0.08] focus:border-cyan-400/60 focus:outline-none text-[11px] text-slate-200 placeholder:text-slate-600 px-1 py-0.5"
                      />
                      <button
                        type="button"
                        onClick={() =>
                          setAttachStaged((prev) => prev.filter((x) => x.key !== item.key))
                        }
                        className="text-slate-500 hover:text-rose-300 cursor-pointer"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}

              {attachError && (
                <div className="rounded-md border border-rose-500/30 bg-rose-500/[0.08] px-3 py-2 text-rose-200">
                  {attachError}
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-white/[0.06]">
                <button
                  type="button"
                  onClick={() => setAttachTargetCp(null)}
                  className="px-3.5 py-1.5 rounded-md border border-white/[0.09] bg-white/[0.03] hover:bg-white/[0.06] text-slate-300 cursor-pointer"
                >
                  {tx('Cancel', '取消')}
                </button>
                <button
                  type="submit"
                  disabled={attachSubmitting || attachUploading || attachStaged.length === 0}
                  className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-md bg-cyan-400 hover:bg-cyan-300 disabled:opacity-50 text-slate-950 font-semibold cursor-pointer"
                >
                  {attachSubmitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  {tx('Attach Selected', '确认追加')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Existing Rich Media Lightbox (Images + Video w/ Speed & 30fps Frame-Step + 3D + Reports) */}
      <ArtifactMediaLightbox
        artifact={lightboxArtifact}
        onClose={() => setLightboxArtifact(null)}
      />

      {/* Existing Before / After Image Compare Modal */}
      {comparePair && (
        <ImageCompareModal
          before={comparePair.before}
          after={comparePair.after}
          onClose={() => setComparePair(null)}
        />
      )}
    </section>
  );
};
