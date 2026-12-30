import { useLayoutEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, Maximize2, X } from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';
import type { ShowcaseArtwork } from '../../types/exorig';

export function ArtworkWall({ artworks }: { artworks: ShowcaseArtwork[] }) {
  const { tx } = useI18n();
  const [focus, setFocus] = useState<number>();
  return (
    <>
      <div className="space-wall">
        {artworks.map((image, i) => (
          <button
            type="button"
            key={image.url}
            aria-label={image.title || image.caption || tx('Image ', '图片 ') + (i + 1)}
            onClick={() => setFocus(i)}
          >
            <img src={image.url} alt="" loading="lazy" />
            <span>
              <Maximize2 size={16} />
            </span>
          </button>
        ))}
      </div>
      {focus !== undefined && (
        <ArtworkViewer
          images={artworks}
          index={focus}
          onSelect={setFocus}
          onClose={() => setFocus(undefined)}
        />
      )}
    </>
  );
}

type Image = Pick<ShowcaseArtwork, 'title' | 'caption' | 'url'>;
export function ArtworkViewer({
  images,
  index,
  onClose,
  onSelect,
  detail = false,
  classic = false,
}: {
  images: Image[];
  index: number;
  onClose: () => void;
  onSelect: (index: number) => void;
  detail?: boolean;
  classic?: boolean;
}) {
  const { tx } = useI18n();
  const ref = useRef<HTMLDialogElement>(null);
  const start = useRef<{ x: number; y: number } | null>(null);
  const item = images[index];
  const open = !!item;
  const step = (by: number) => onSelect((index + by + images.length) % images.length);
  useLayoutEffect(() => {
    if (!open || !ref.current) return;
    const dialog = ref.current;
    const prev = document.body.style.overflow;
    dialog.showModal();
    document.body.style.overflow = 'hidden';
    return () => {
      dialog.close();
      document.body.style.overflow = prev;
    };
  }, [open]);

  if (!item) return null;
  return (
    <dialog
      ref={ref}
      className="space-lightbox"
      aria-label={tx('Image viewer', '大图浏览')}
      data-classic={classic}
      data-testid={detail ? 'public-media-lightbox' : undefined}
      onTouchStart={(event) => {
        const t = event.touches[0];
        start.current = event.touches.length === 1 ? { x: t.clientX, y: t.clientY } : null;
      }}
      onTouchCancel={() => {
        start.current = null;
      }}
      onTouchEnd={(event) => {
        const origin = start.current;
        start.current = null;
        if (!origin || event.touches.length || images.length < 2) return;
        const t = event.changedTouches[0];
        const dx = t.clientX - origin.x,
          dy = t.clientY - origin.y;
        if (Math.abs(dx) > 48 && Math.abs(dx) > 2 * Math.abs(dy)) step(dx < 0 ? 1 : -1);
      }}
      onClick={(e) => {
        if (e.currentTarget === e.target) onClose();
      }}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onKeyDown={(e) => {
        if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
          e.preventDefault();
          e.stopPropagation();
          step(e.key === 'ArrowRight' ? 1 : -1);
        }
      }}
    >
      <div>
        <button
          type="button"
          className="space-close"
          aria-label={
            detail ? tx('Close fullscreen preview', '关闭全屏预览') : tx('Close image', '关闭大图')
          }
          onClick={() => onClose()}
        >
          <X size={19} />
        </button>
        <img
          src={item.url}
          key={item.url}
          alt={item.title || item.caption || tx('Image ', '图片 ') + (index + 1)}
        />
        <div className="space-lightbox-bar">
          {images.length > 1 && (
            <button
              type="button"
              aria-label={tx('Previous image', '上一张')}
              onClick={() => step(-1)}
            >
              <ArrowLeft size={18} />
            </button>
          )}
          <div aria-live="polite">
            <span>
              {index + 1} / {images.length}
            </span>
            {item.title && <strong>{item.title}</strong>}
            {item.caption && <p>{item.caption}</p>}
          </div>
          {images.length > 1 && (
            <button type="button" aria-label={tx('Next image', '下一张')} onClick={() => step(1)}>
              <ArrowRight size={18} />
            </button>
          )}
        </div>
      </div>
    </dialog>
  );
}
