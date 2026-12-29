import React, { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Download, FileText, Film, X } from 'lucide-react';
import type { WorkerArtifact } from '../../types/exorig';
import { useI18n } from '../../i18n/I18nContext';
import { classifyArtifact } from './mediaType';
import { Model3DViewer } from './Model3DViewer';
import { ReportArtifactCard } from './ReportArtifactCard';

interface ArtifactMediaLightboxProps {
  artifact: WorkerArtifact | null;
  onClose: () => void;
}

const SPEED_OPTIONS = [0.5, 1, 2] as const;
const FRAME_STEP_SECONDS = 1 / 30;

export const ArtifactMediaLightbox: React.FC<ArtifactMediaLightboxProps> = ({
  artifact,
  onClose,
}) => {
  const { tx } = useI18n();
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [playbackRate, setPlaybackRate] = useState<number>(1);

  useEffect(() => {
    setPlaybackRate(1);
  }, [artifact?.key]);

  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.playbackRate = playbackRate;
    }
  }, [playbackRate]);

  if (!artifact || !artifact.preview_url) {
    return null;
  }

  const kind = classifyArtifact(artifact);

  const handleSetSpeed = (rate: number) => {
    setPlaybackRate(rate);
    if (videoRef.current) {
      videoRef.current.playbackRate = rate;
    }
  };

  const handleStepFrame = (direction: -1 | 1) => {
    const video = videoRef.current;
    if (!video) return;
    if (typeof video.pause === 'function') {
      video.pause();
    }
    const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : Infinity;
    const next = Math.max(0, Math.min(duration, (video.currentTime || 0) + direction * FRAME_STEP_SECONDS));
    video.currentTime = next;
  };

  return (
    <div
      data-testid="artifact-lightbox"
      className="fixed inset-0 z-50 bg-black/85 backdrop-blur-md flex items-center justify-center p-4 sm:p-6"
      onClick={onClose}
    >
      <div
        className="max-w-5xl w-full exorig-modal rounded-lg overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-4 py-3 border-b border-white/[0.08] flex items-center justify-between gap-3 bg-white/[0.02] text-xs font-mono">
          <div className="flex items-center gap-2 min-w-0">
            {kind === 'video' && <Film className="w-3.5 h-3.5 text-cyan-400 shrink-0" />}
            <span className="text-white truncate">{artifact.filename}</span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <a
              href={artifact.preview_url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-cyan-400 hover:bg-cyan-300 text-slate-950 font-medium"
            >
              <Download className="w-3.5 h-3.5" />
              {tx('Download', '下载')}
            </a>
            <button
              type="button"
              aria-label={tx('Close lightbox', '关闭预览灯箱')}
              onClick={onClose}
              className="p-1 text-slate-400 hover:text-white cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="p-4 bg-[#07090D] max-h-[78vh] overflow-auto flex flex-col items-center justify-center">
          {kind === 'image' && (
            <img
              src={artifact.preview_url}
              alt={artifact.filename}
              className="max-w-full max-h-[70vh] object-contain rounded"
            />
          )}

          {kind === 'video' && (
            <div data-testid="artifact-video-player" className="w-full space-y-3">
              <video
                ref={videoRef}
                src={artifact.preview_url}
                controls
                playsInline
                crossOrigin="anonymous"
                className="w-full max-h-[62vh] rounded-md border border-white/[0.08] bg-[#080A0F]"
              />
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono">
                <div className="flex items-center gap-1.5">
                  <span className="text-slate-500">{tx('Speed', '倍速')}</span>
                  {SPEED_OPTIONS.map((rate) => {
                    const active = playbackRate === rate;
                    return (
                      <button
                        key={rate}
                        type="button"
                        aria-pressed={active}
                        onClick={() => handleSetSpeed(rate)}
                        className={`px-2 py-1 rounded-md border tabular-nums transition cursor-pointer ${
                          active
                            ? 'bg-cyan-400/[0.12] border-cyan-400/70 text-cyan-200'
                            : 'bg-white/[0.03] border-white/[0.09] text-slate-300 hover:border-white/[0.16]'
                        }`}
                      >
                        {rate}x
                      </button>
                    );
                  })}
                </div>

                <div className="flex items-center gap-1.5">
                  <span className="text-slate-500">{tx('Frame (30fps)', '逐帧（30fps）')}</span>
                  <button
                    type="button"
                    aria-label={tx('Step back one frame', '后退一帧')}
                    onClick={() => handleStepFrame(-1)}
                    className="inline-flex items-center gap-0.5 px-2 py-1 rounded-md border border-white/[0.09] bg-white/[0.03] hover:bg-white/[0.07] text-slate-200 cursor-pointer"
                  >
                    <ChevronLeft className="w-3 h-3" />
                    -1f
                  </button>
                  <button
                    type="button"
                    aria-label={tx('Step forward one frame', '前进一帧')}
                    onClick={() => handleStepFrame(1)}
                    className="inline-flex items-center gap-0.5 px-2 py-1 rounded-md border border-white/[0.09] bg-white/[0.03] hover:bg-white/[0.07] text-slate-200 cursor-pointer"
                  >
                    +1f
                    <ChevronRight className="w-3 h-3" />
                  </button>
                </div>
              </div>
            </div>
          )}

          {kind === 'model3d' && (
            <Model3DViewer url={artifact.preview_url} filename={artifact.filename} />
          )}

          {kind === 'report' && (
            <ReportArtifactCard url={artifact.preview_url} filename={artifact.filename} />
          )}

          {kind === 'other' && (
            <div className="py-10 flex flex-col items-center gap-3 text-xs text-slate-300">
              <FileText className="w-8 h-8 text-slate-500" />
              <div className="font-mono">{artifact.filename}</div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
