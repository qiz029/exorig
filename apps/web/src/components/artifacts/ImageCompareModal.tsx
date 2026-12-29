import React, { useRef, useState } from 'react';
import { ArrowLeftRight, Columns2, SplitSquareHorizontal, X } from 'lucide-react';
import type { WorkerArtifact } from '../../types/exorig';
import { useI18n } from '../../i18n/I18nContext';

interface ImageCompareModalProps {
  before: WorkerArtifact;
  after: WorkerArtifact;
  onClose: () => void;
}

export const ImageCompareModal: React.FC<ImageCompareModalProps> = ({
  before,
  after,
  onClose,
}) => {
  const { tx } = useI18n();
  const [splitPct, setSplitPct] = useState(50);
  const [mode, setMode] = useState<'split' | 'side-by-side'>('split');
  const [swapped, setSwapped] = useState(false);
  const stageRef = useRef<HTMLDivElement | null>(null);

  const leftArtifact = swapped ? after : before;
  const rightArtifact = swapped ? before : after;

  const updateFromClientX = (clientX: number) => {
    const el = stageRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return;
    const pct = Math.max(0, Math.min(100, Math.round(((clientX - rect.left) / rect.width) * 100)));
    setSplitPct(pct);
  };

  return (
    <div
      data-testid="image-compare-modal"
      className="fixed inset-0 z-50 bg-black/85 backdrop-blur-md flex items-center justify-center p-4 sm:p-6"
      onClick={onClose}
    >
      <div
        className="max-w-5xl w-full exorig-modal rounded-lg overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-4 py-3 border-b border-white/[0.08] flex flex-wrap items-center justify-between gap-2 bg-white/[0.02] text-xs font-mono">
          <div className="flex items-center gap-2 text-white">
            <SplitSquareHorizontal className="w-4 h-4 text-cyan-400" />
            <span className="font-semibold">{tx('Before / After Compare', '前后对比')}</span>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <div className="inline-flex items-center rounded-md bg-[#080A0F] border border-white/[0.09] p-0.5">
              <button
                type="button"
                aria-pressed={mode === 'split'}
                onClick={() => setMode('split')}
                className={`inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] transition cursor-pointer ${
                  mode === 'split'
                    ? 'bg-white/[0.1] text-white'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <SplitSquareHorizontal className="w-3 h-3" />
                {tx('Split', '分屏对比')}
              </button>
              <button
                type="button"
                aria-pressed={mode === 'side-by-side'}
                onClick={() => setMode('side-by-side')}
                className={`inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] transition cursor-pointer ${
                  mode === 'side-by-side'
                    ? 'bg-white/[0.1] text-white'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <Columns2 className="w-3 h-3" />
                {tx('Side-by-Side', '并排对比')}
              </button>
            </div>

            <button
              type="button"
              onClick={() => setSwapped((v) => !v)}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-white/[0.09] bg-white/[0.03] hover:bg-white/[0.07] text-slate-300 text-[11px] cursor-pointer"
            >
              <ArrowLeftRight className="w-3 h-3" />
              {tx('Swap', '交换')}
            </button>

            <button
              type="button"
              aria-label={tx('Close compare modal', '关闭对比弹窗')}
              onClick={onClose}
              className="p-1 text-slate-400 hover:text-white cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="p-4 bg-[#07090D] space-y-3">
          {mode === 'split' ? (
            <>
              <div
                ref={stageRef}
                data-testid="image-compare-split-stage"
                onPointerDown={(e) => updateFromClientX(e.clientX)}
                onPointerMove={(e) => {
                  if (e.buttons === 1) updateFromClientX(e.clientX);
                }}
                className="relative w-full h-[58vh] min-h-[300px] rounded-md border border-white/[0.08] bg-[#080A0F] overflow-hidden select-none cursor-ew-resize"
              >
                {/* Before (base layer) */}
                <img
                  src={leftArtifact.preview_url}
                  alt={tx(`Before: ${leftArtifact.filename}`, `修改前：${leftArtifact.filename}`)}
                  draggable={false}
                  className="absolute inset-0 w-full h-full object-contain"
                />

                {/* After (clipped overlay layer) */}
                <div
                  data-testid="image-compare-after-layer"
                  style={{ clipPath: `inset(0 0 0 ${splitPct}%)` }}
                  className="absolute inset-0 w-full h-full"
                >
                  <img
                    src={rightArtifact.preview_url}
                    alt={tx(`After: ${rightArtifact.filename}`, `修改后：${rightArtifact.filename}`)}
                    draggable={false}
                    className="w-full h-full object-contain"
                  />
                </div>

                {/* Vertical divider line */}
                <div
                  style={{ left: `${splitPct}%` }}
                  className="pointer-events-none absolute top-0 bottom-0 w-0.5 bg-cyan-400 shadow-[0_0_10px_rgba(34,211,238,0.65)]"
                >
                  <div className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 h-7 w-7 rounded-full bg-[#080A0F] border border-cyan-400 text-cyan-300 flex items-center justify-center">
                    <ArrowLeftRight className="w-3.5 h-3.5" />
                  </div>
                </div>

                {/* Labels */}
                <div className="pointer-events-none absolute top-3 left-3 px-2 py-0.5 rounded bg-black/70 border border-white/[0.12] text-[10px] font-mono text-slate-200 max-w-[42%] truncate">
                  {tx(`Before · ${leftArtifact.filename}`, `修改前 · ${leftArtifact.filename}`)}
                </div>
                <div className="pointer-events-none absolute top-3 right-3 px-2 py-0.5 rounded bg-black/70 border border-cyan-400/35 text-[10px] font-mono text-cyan-200 max-w-[42%] truncate">
                  {tx(`After · ${rightArtifact.filename}`, `修改后 · ${rightArtifact.filename}`)}
                </div>
              </div>

              <div className="flex items-center gap-3 text-[11px] font-mono tabular-nums text-slate-400">
                <span className="truncate max-w-[160px] text-slate-300">{tx('Before', '修改前')}</span>
                <input
                  type="range"
                  aria-label={tx('Before and after split slider', '前后对比分屏滑块')}
                  min={0}
                  max={100}
                  value={splitPct}
                  onChange={(e) => setSplitPct(Number(e.target.value))}
                  className="flex-1 accent-cyan-400 cursor-pointer"
                />
                <span className="w-10 text-right text-cyan-300">{splitPct}%</span>
                <span className="truncate max-w-[160px] text-slate-300">{tx('After', '修改后')}</span>
              </div>
            </>
          ) : (
            <div
              data-testid="image-compare-side-by-side"
              className="grid grid-cols-1 md:grid-cols-2 gap-3"
            >
              <div className="rounded-md border border-white/[0.08] bg-[#080A0F] overflow-hidden">
                <div className="px-3 py-1.5 border-b border-white/[0.06] text-[11px] font-mono text-slate-300 truncate">
                  {tx(`Before · ${leftArtifact.filename}`, `修改前 · ${leftArtifact.filename}`)}
                </div>
                <div className="h-[52vh] min-h-[260px] flex items-center justify-center p-2">
                  <img
                    src={leftArtifact.preview_url}
                    alt={tx(`Before: ${leftArtifact.filename}`, `修改前：${leftArtifact.filename}`)}
                    className="max-w-full max-h-full object-contain"
                  />
                </div>
              </div>

              <div className="rounded-md border border-cyan-400/25 bg-[#080A0F] overflow-hidden">
                <div className="px-3 py-1.5 border-b border-white/[0.06] text-[11px] font-mono text-cyan-200 truncate">
                  {tx(`After · ${rightArtifact.filename}`, `修改后 · ${rightArtifact.filename}`)}
                </div>
                <div className="h-[52vh] min-h-[260px] flex items-center justify-center p-2">
                  <img
                    src={rightArtifact.preview_url}
                    alt={tx(`After: ${rightArtifact.filename}`, `修改后：${rightArtifact.filename}`)}
                    className="max-w-full max-h-full object-contain"
                  />
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
