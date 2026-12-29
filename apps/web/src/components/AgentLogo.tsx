import React from 'react';
import type { AgentType, MachineOS } from '../types/exorig';

interface AgentLogoProps {
  agent: AgentType;
  size?: number;
  className?: string;
}

export const AGENT_BRAND: Record<
  AgentType,
  {
    label: string;
    color: string;
    ringCls: string;
    bgCls: string;
    glowStyle: string;
  }
> = {
  'claude-code': {
    label: 'Claude Code',
    color: '#D97757',
    ringCls: 'border-[#D97757]/55',
    bgCls: 'bg-[#D97757]/12',
    glowStyle: '0 0 18px rgba(217, 119, 87, 0.35)',
  },
  codex: {
    label: 'Codex',
    color: '#10A37F',
    ringCls: 'border-[#10A37F]/55',
    bgCls: 'bg-[#10A37F]/12',
    glowStyle: '0 0 18px rgba(16, 163, 127, 0.35)',
  },
  antigravity: {
    label: 'Antigravity',
    color: '#6366F1',
    ringCls: 'border-[#6366F1]/55',
    bgCls: 'bg-[#6366F1]/12',
    glowStyle: '0 0 18px rgba(99, 102, 241, 0.38)',
  },
};

export const AgentLogo: React.FC<AgentLogoProps> = ({
  agent,
  size = 20,
  className = '',
}) => {
  if (agent === 'claude-code') {
    // Terracotta/amber geometric sunburst/spark emblem (#D97757)
    return (
      <svg
        data-testid="agent-logo-claude-code"
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        aria-label="Claude Code logo"
        className={className}
      >
        <g stroke="#D97757" strokeWidth="2.1" strokeLinecap="round">
          <line x1="12" y1="2.5" x2="12" y2="7.5" />
          <line x1="12" y1="16.5" x2="12" y2="21.5" />
          <line x1="2.5" y1="12" x2="7.5" y2="12" />
          <line x1="16.5" y1="12" x2="21.5" y2="12" />
          <line x1="5.3" y1="5.3" x2="8.8" y2="8.8" />
          <line x1="15.2" y1="15.2" x2="18.7" y2="18.7" />
          <line x1="18.7" y1="5.3" x2="15.2" y2="8.8" />
          <line x1="8.8" y1="15.2" x2="5.3" y2="18.7" />
        </g>
        <circle cx="12" cy="12" r="2.6" fill="#D97757" />
      </svg>
    );
  }

  if (agent === 'codex') {
    // Emerald/teal geometric hexagonal knot emblem (#10A37F)
    return (
      <svg
        data-testid="agent-logo-codex"
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        aria-label="Codex logo"
        className={className}
      >
        <polygon
          points="12,2.5 20,7.2 20,16.8 12,21.5 4,16.8 4,7.2"
          stroke="#10A37F"
          strokeWidth="1.9"
          strokeLinejoin="round"
        />
        <polygon
          points="12,7 16.3,9.5 16.3,14.5 12,17 7.7,14.5 7.7,9.5"
          stroke="#10A37F"
          strokeWidth="1.5"
          strokeLinejoin="round"
          opacity="0.85"
        />
        <path
          d="M12 2.5V7M20 7.2L16.3 9.5M20 16.8L16.3 14.5M12 21.5V17M4 16.8L7.7 14.5M4 7.2L7.7 9.5"
          stroke="#10A37F"
          strokeWidth="1.4"
          strokeLinecap="round"
        />
      </svg>
    );
  }

  // Antigravity: indigo/violet 4-point star emblem (#6366F1)
  return (
    <svg
      data-testid="agent-logo-antigravity"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-label="Antigravity logo"
      className={className}
    >
      <path
        d="M12 2.2C12.8 7.5 16.5 11.2 21.8 12C16.5 12.8 12.8 16.5 12 21.8C11.2 16.5 7.5 12.8 2.2 12C7.5 11.2 11.2 7.5 12 2.2Z"
        fill="#6366F1"
        fillOpacity="0.24"
        stroke="#6366F1"
        strokeWidth="1.9"
        strokeLinejoin="round"
      />
      <circle cx="12" cy="12" r="2.1" fill="#818CF8" />
    </svg>
  );
};

export const OsLogo: React.FC<{ os: MachineOS; size?: number; className?: string }> = ({
  os,
  size = 13,
  className = '',
}) => {
  if (os === 'windows') {
    return (
      <svg
        data-testid="os-logo-windows"
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="currentColor"
        aria-label="Windows"
        className={className}
      >
        <rect x="1.5" y="1.5" width="5.8" height="5.8" rx="0.6" />
        <rect x="8.7" y="1.5" width="5.8" height="5.8" rx="0.6" />
        <rect x="1.5" y="8.7" width="5.8" height="5.8" rx="0.6" />
        <rect x="8.7" y="8.7" width="5.8" height="5.8" rx="0.6" />
      </svg>
    );
  }
  return (
    <svg
      data-testid="os-logo-linux"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      aria-label="Linux"
      className={className}
    >
      <rect x="1.5" y="2.5" width="13" height="11" rx="2" />
      <path d="M4.5 6.5L7 8.5L4.5 10.5" strokeLinecap="round" strokeLinejoin="round" />
      <line x1="8.5" y1="10.5" x2="11.5" y2="10.5" strokeLinecap="round" />
    </svg>
  );
};
