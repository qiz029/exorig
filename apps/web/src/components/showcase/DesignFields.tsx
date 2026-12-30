import { useId, useState, type PointerEvent } from 'react';
import { Check, ImagePlus, RotateCcw } from 'lucide-react';
import type { ProjectShowcaseRecord, ShowcaseImageRef } from '../../types/exorig';
import { useI18n } from '../../i18n/I18nContext';
import { selectableArtworks } from './design';

export function ColorField({
  label,
  value,
  setColor,
  reset,
}: {
  label: string;
  value: string;
  setColor: (value: string) => void;
  reset?: () => void;
}) {
  const { tx } = useI18n();
  const id = useId();
  const [editing, setEditing] = useState<string>();
  function update(raw: string) {
    const clean = raw.trim().replace(/^#/, '').toLowerCase();
    setEditing(clean);
    if (/^[\da-f]{6}$/.test(clean)) setColor('#' + clean);
  }
  const invalid = editing !== undefined && !/^[\da-f]{6}$/.test(editing);
  return (
    <div className="design-accent">
      <label className="design-label" htmlFor={id}>
        {label}
      </label>
      <div className="design-tools">
        {reset && (
          <button
            type="button"
            className="design-icon"
            onClick={reset}
            aria-label={tx('Reset ', '还原') + label}
          >
            <RotateCcw size={13} />
          </button>
        )}
        <div className="designer-swatch">
          <span style={{ background: value }}>
            <input type="color" id={id} value={value} onChange={(e) => setColor(e.target.value)} />
          </span>
          <label>
            #
            <input
              type="text"
              aria-label={label + tx(' hex code', '十六进制色值')}
              aria-invalid={invalid}
              autoComplete="off"
              maxLength={7}
              spellCheck={false}
              value={editing ?? value.slice(1)}
              onFocus={(e) => e.currentTarget.select()}
              onChange={(e) => update(e.target.value)}
              onBlur={() => setEditing(undefined)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === 'Escape') e.currentTarget.blur();
              }}
            />
          </label>
        </div>
      </div>
    </div>
  );
}

export function ImageChoice({
  label,
  projects,
  value,
  onChange,
  onMedia,
}: {
  label: string;
  projects: ProjectShowcaseRecord[];
  value?: ShowcaseImageRef;
  onChange: (value: ShowcaseImageRef) => void;
  onMedia: () => void;
}) {
  const { tx } = useI18n();
  const choices = selectableArtworks(projects);
  const current = choices.find(
    (a) => a.project_id === value?.project_id && a.media_id === value.media_id,
  );
  return (
    <div className="design-field">
      {choices.length > 0 && (
        <div className="design-gallery" role="group" aria-label={label}>
          {choices.map((a) => (
            <button
              type="button"
              key={a.project_id + '/' + a.media_id}
              title={a.label}
              aria-label={a.label}
              aria-pressed={current === a}
              onClick={() => onChange({ project_id: a.project_id, media_id: a.media_id })}
            >
              <img src={a.url} alt="" loading="lazy" />
              {current === a && (
                <span>
                  <Check size={12} />
                </span>
              )}
            </button>
          ))}
        </div>
      )}
      <small>
        {current
          ? current.label
          : value
            ? tx(
                'This image is no longer public. Choose another.',
                '这张图片已不再公开，请重新选择。',
              )
            : tx('Choose an image from your public projects.', '从已公开的作品中挑选图片。')}
      </small>
      <button className="design-minor" type="button" onClick={onMedia}>
        <ImagePlus size={14} />
        {tx('Manage project media', '管理作品媒体')}
      </button>
    </div>
  );
}

export function FocusPicker({
  src,
  x,
  y,
  onMove,
}: {
  src: string;
  x: number;
  y: number;
  onMove: (xy: { focal_x: number; focal_y: number }) => void;
}) {
  const { tx } = useI18n();
  function place(e: PointerEvent<HTMLButtonElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    const pct = (v: number) => Math.min(100, Math.max(0, Math.round(v * 100)));
    if (rect.width && rect.height)
      onMove({
        focal_x: pct((e.clientX - rect.left) / rect.width),
        focal_y: pct((e.clientY - rect.top) / rect.height),
      });
  }
  const reset = () => onMove({ focal_x: 50, focal_y: 50 });
  return (
    <div className="design-field">
      <div className="design-label">
        {tx('Drag to set focal point', '拖动调整图片焦点')}
        <button type="button" className="design-minor" onClick={reset}>
          {tx('Center', '复位')}
        </button>
      </div>
      <div className="design-aim">
        <button
          type="button"
          aria-label={tx('Image focal point, use arrow keys to move', '图片焦点，用方向键调整')}
          onPointerDown={(e) => {
            if (e.isPrimary && e.button === 0) {
              e.currentTarget.setPointerCapture(e.pointerId);
              place(e);
            }
          }}
          onPointerMove={(e) => {
            if (e.currentTarget.hasPointerCapture(e.pointerId)) place(e);
          }}
          onClick={(e) => {
            if (!e.detail) reset();
          }}
          onKeyDown={(e) => {
            const delta: Record<string, number[]> = {
              ArrowLeft: [-1, 0],
              ArrowRight: [1, 0],
              ArrowUp: [0, -1],
              ArrowDown: [0, 1],
            };
            const move = delta[e.key];
            if (!move) return;
            e.preventDefault();
            const step = (n: number) => Math.min(100, Math.max(0, n));
            onMove({
              focal_x: step(x + move[0] * (e.shiftKey ? 10 : 1)),
              focal_y: step(y + move[1] * (e.shiftKey ? 10 : 1)),
            });
          }}
        >
          <img draggable="false" alt="" src={src} />
          <i style={{ left: x + '%', top: y + '%' }} />
        </button>
      </div>
    </div>
  );
}
