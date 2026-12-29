import React, { useId } from 'react';

interface ExoRigMarkProps {
  size?: number;
  className?: string;
}

/**
 * Iconic geometric ExoRig vector brand mark:
 * Faceted isometric exoskeleton outer hexagonal frame (#22D3EE -> #10B981)
 * enclosing an elevated dark core cube + luminous central cyan-emerald compute node.
 */
export const ExoRigMark: React.FC<ExoRigMarkProps> = ({ size = 28, className = '' }) => {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const strokeGradId = `exorig-frame-${uid}`;
  const coreGradId = `exorig-core-${uid}`;
  const nodeGradId = `exorig-node-${uid}`;

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 36 36"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      data-testid="exorig-mark"
      aria-hidden="true"
      className={`shrink-0 ${className}`}
    >
      <defs>
        <linearGradient id={strokeGradId} x1="4" y1="3" x2="32" y2="33" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#22D3EE" />
          <stop offset="55%" stopColor="#38BDF8" />
          <stop offset="100%" stopColor="#10B981" />
        </linearGradient>
        <linearGradient id={coreGradId} x1="10" y1="10" x2="26" y2="27" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#16202E" />
          <stop offset="100%" stopColor="#090D14" />
        </linearGradient>
        <radialGradient id={nodeGradId} cx="50%" cy="50%" r="55%">
          <stop offset="0%" stopColor="#E0F2FE" />
          <stop offset="45%" stopColor="#22D3EE" />
          <stop offset="100%" stopColor="#10B981" />
        </radialGradient>
      </defs>

      {/* Outer faceted exoskeleton frame */}
      <path
        d="M18 2.5L31.2 10.1V25.9L18 33.5L4.8 25.9V10.1L18 2.5Z"
        fill="#0A0F18"
        stroke={`url(#${strokeGradId})`}
        strokeWidth="1.65"
        strokeLinejoin="round"
      />

      {/* Precision exoskeleton structural struts */}
      <path
        d="M18 2.5V9.5M31.2 10.1L25.2 13.6M31.2 25.9L25.2 22.4M18 33.5V26.5M4.8 25.9L10.8 22.4M4.8 10.1L10.8 13.6"
        stroke={`url(#${strokeGradId})`}
        strokeOpacity="0.45"
        strokeWidth="1.1"
        strokeLinecap="round"
      />

      {/* Elevated inner isometric dark core cube */}
      <path
        d="M18 9.2L25.4 13.5V22.5L18 26.8L10.6 22.5V13.5L18 9.2Z"
        fill={`url(#${coreGradId})`}
        stroke="rgba(148,163,184,0.32)"
        strokeWidth="1"
        strokeLinejoin="round"
      />
      {/* Inner cube facet crease */}
      <path
        d="M10.6 13.5L18 17.8L25.4 13.5M18 17.8V26.8"
        stroke="rgba(34,211,238,0.28)"
        strokeWidth="0.95"
        strokeLinejoin="round"
      />

      {/* Luminous central compute node */}
      <circle cx="18" cy="18" r="4.6" fill="#22D3EE" fillOpacity="0.16" />
      <circle cx="18" cy="18" r="2.45" fill={`url(#${nodeGradId})`} />
    </svg>
  );
};

interface ExoRigWordmarkProps {
  size?: 'sm' | 'md' | 'lg';
  showTagline?: boolean;
  subtitle?: string;
  className?: string;
}

const SIZE_CONFIG: Record<
  'sm' | 'md' | 'lg',
  { mark: number; text: string; sub: string; gap: string }
> = {
  sm: { mark: 24, text: 'text-sm', sub: 'text-[11px]', gap: 'gap-2' },
  md: { mark: 30, text: 'text-base', sub: 'text-xs', gap: 'gap-2.5' },
  lg: { mark: 38, text: 'text-xl', sub: 'text-xs', gap: 'gap-3' },
};

export const ExoRigWordmark: React.FC<ExoRigWordmarkProps> = ({
  size = 'md',
  showTagline = false,
  subtitle,
  className = '',
}) => {
  const cfg = SIZE_CONFIG[size];
  const caption = subtitle ?? (showTagline ? 'Autonomous Cloud Workstations' : undefined);

  return (
    <span
      data-testid="exorig-wordmark"
      className={`inline-flex items-center ${cfg.gap} min-w-0 ${className}`}
    >
      <ExoRigMark size={cfg.mark} />
      <span className="flex flex-col min-w-0 leading-tight">
        <span className={`${cfg.text} font-semibold tracking-[-0.025em] text-white`}>
          Exo<span className="text-cyan-300">Rig</span>
        </span>
        {caption && (
          <span className={`${cfg.sub} text-slate-400 truncate`}>{caption}</span>
        )}
      </span>
    </span>
  );
};
