import { useEffect, useId, useLayoutEffect, useRef, type ReactNode } from 'react';
import { motion } from 'motion/react';
import { Loader2, X } from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';
import { EXORIG_EASE } from '../MotionPrimitives';

interface Props {
  title: string;
  version?: number;
  busy: boolean;
  error: string;
  children: ReactNode;
  onClose: () => void;
}

export function AssetDrawer({ title, version, busy, error, children, onClose }: Props) {
  const { tx } = useI18n();
  const ref = useRef<HTMLDialogElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const label = useId();
  useLayoutEffect(() => {
    const dialog = ref.current!;
    const overflow = document.body.style.overflow;
    dialog.showModal();
    document.body.style.overflow = 'hidden';
    return () => {
      dialog.close();
      document.body.style.overflow = overflow;
    };
  }, []);
  useEffect(() => {
    if (scroll.current) scroll.current.scrollTop = 0;
  }, [title, version, error]);
  return (
    <motion.dialog
      ref={ref}
      aria-labelledby={label}
      aria-busy={busy}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.16 }}
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) onClose();
      }}
      onKeyDown={(e) => {
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
          e.preventDefault();
          e.stopPropagation();
        }
      }}
      className="fixed inset-0 m-0 h-dvh max-h-none w-screen max-w-none overflow-hidden bg-transparent p-0 text-sm text-slate-200 backdrop:bg-black/55 backdrop:backdrop-blur-[3px]"
    >
      <motion.div
        initial={{ x: 52 }}
        animate={{ x: 0 }}
        exit={{ x: 52 }}
        transition={{ duration: 0.23, ease: EXORIG_EASE }}
        className="ml-auto flex h-full w-full max-w-[680px] flex-col border-l border-white/10 bg-[#0d1119] shadow-2xl"
      >
        <header className="flex shrink-0 items-center gap-3 border-b border-white/[.08] px-4 py-3 sm:px-6">
          <h2 id={label} className="mr-auto text-sm font-semibold text-white">
            {title}
          </h2>
          {busy && <Loader2 size={16} className="animate-spin text-cyan-300" />}
          <button
            type="button"
            disabled={busy}
            aria-label={tx('Close', '关闭')}
            onClick={onClose}
            className="rounded-md p-2 text-slate-400 transition hover:bg-white/[.07] hover:text-white disabled:opacity-40"
          >
            <X size={18} />
          </button>
        </header>
        <div ref={scroll} className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4 sm:p-6">
          {error && (
            <p
              role="alert"
              className="mb-4 break-words rounded-lg border border-rose-400/20 bg-rose-400/5 p-3 text-xs text-rose-200"
            >
              {error}
            </p>
          )}
          {children}
        </div>
      </motion.div>
    </motion.dialog>
  );
}
