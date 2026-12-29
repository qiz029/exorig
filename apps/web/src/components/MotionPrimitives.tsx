import React, { useCallback } from 'react';
import { motion } from 'motion/react';

/**
 * Continuity motion tokens (fast-out slow-in cubic bezier & snappy desktop springs).
 */
export const EXORIG_EASE = [0.32, 0.72, 0, 1] as const;

export const EXORIG_SPRING = {
  type: 'spring' as const,
  stiffness: 420,
  damping: 34,
  mass: 0.85,
};

export const EXORIG_PILL_SPRING = {
  type: 'spring' as const,
  stiffness: 500,
  damping: 36,
  mass: 0.72,
};

export const DURATION_PANEL = 0.30;
export const DURATION_MENU = 0.22;
export const DURATION_PILL = 0.26;
export const DURATION_FAST = 0.16;
export const STAGGER_ITEM = 0.03;

interface SpotlightCardProps {
  children: React.ReactNode;
  className?: string;
  layout?: boolean;
  'data-testid'?: string;
}

/**
 * Zero-re-render mouse-tracking radial cyan/emerald border & surface spotlight.
 * Writes `--mx` and `--my` CSS custom properties directly on the DOM node.
 */
export const SpotlightCard: React.FC<SpotlightCardProps> = ({
  children,
  className = '',
  layout = false,
  'data-testid': testId,
}) => {
  const handleMouseMove = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    const rect = el.getBoundingClientRect();
    el.style.setProperty('--mx', `${e.clientX - rect.left}px`);
    el.style.setProperty('--my', `${e.clientY - rect.top}px`);
  }, []);

  if (layout) {
    return (
      <motion.div
        layout
        transition={{ duration: DURATION_PANEL, ease: EXORIG_EASE }}
        onMouseMove={handleMouseMove}
        data-testid={testId}
        className={`exorig-spotlight-card ${className}`}
      >
        {children}
      </motion.div>
    );
  }

  return (
    <div
      onMouseMove={handleMouseMove}
      data-testid={testId}
      className={`exorig-spotlight-card ${className}`}
    >
      {children}
    </div>
  );
};

interface ScrollRevealProps {
  children: React.ReactNode;
  delay?: number;
  y?: number;
  className?: string;
}

/**
 * GPU-only (transform + opacity) viewport entrance reveal.
 */
export const ScrollReveal: React.FC<ScrollRevealProps> = ({
  children,
  delay = 0,
  y = 14,
  className = '',
}) => (
  <motion.div
    initial={{ opacity: 0, y }}
    whileInView={{ opacity: 1, y: 0 }}
    viewport={{ once: true, amount: 0.18 }}
    transition={{ duration: DURATION_PANEL, delay, ease: EXORIG_EASE }}
    className={className}
  >
    {children}
  </motion.div>
);

interface ScaleBarProps {
  /** Normalized fill ratio in [0, 1]. */
  ratio: number;
  barClassName?: string;
  trackClassName?: string;
  'data-testid'?: string;
}

/**
 * GPU-accelerated progress bar using transform: scaleX(ratio) with transform-origin: left.
 * Never animates layout `width`.
 */
export const ScaleBar: React.FC<ScaleBarProps> = ({
  ratio,
  barClassName = 'bg-gradient-to-r from-cyan-400 to-emerald-400',
  trackClassName = 'h-1.5 w-full rounded-full bg-white/[0.06] overflow-hidden',
  'data-testid': testId,
}) => {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0));

  return (
    <div data-testid={testId} data-scale-bar="true" className={trackClassName}>
      <motion.div
        initial={false}
        animate={{ scaleX: clamped }}
        transition={{ duration: DURATION_PANEL, ease: EXORIG_EASE }}
        style={{
          transformOrigin: 'left center',
          transform: `scaleX(${clamped})`,
        }}
        className={`h-full w-full rounded-full will-change-transform ${barClassName}`}
      />
    </div>
  );
};
