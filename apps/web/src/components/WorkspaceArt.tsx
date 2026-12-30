import { memo, useId } from 'react';

// All distances are in the same isometric projection (2 horizontal units per vertical).
const traces = [
  'M333 167 236 118H162L64 69H-12',
  'M333 167 243 212 149 165 83 198H-12',
  'M333 167 183 92 253 57 121 -9',
  'M333 167 466 100H535L698 19',
  'M333 167 498 250H655',
  'M333 167 480 94 594 151 670 113',
  'M333 167 388 140 521 207 642 146',
  'M333 167 275 196H202L78 134 32 157',
];
const towers = [
  [158, 116, 0.48],
  [200, 101, 0.3],
  [253, 55, 0.27],
  [467, 100, 0.36],
  [535, 101, 0.65],
  [591, 150, 0.33],
  [87, 198, 0.42],
  [230, 211, 0.35],
  [520, 206, 0.38],
  [165, 171, 0.88],
  [440, 188, 0.69],
] as const;
export const WorkspaceArt = memo(function WorkspaceArt() {
  const id = 'rig' + useId().replace(/[^a-z0-9]/gi, '');
  const fill = (s: string) => 'url(#' + id + s + ')';
  const accent = 'var(--console-accent)',
    other = 'var(--console-complement)';
  return (
    <svg viewBox="0 0 630 248" fill="none" aria-hidden="true" className="workspace-art">
      <defs>
        <pattern
          id={id + 'grid'}
          width="88"
          height="44"
          patternUnits="userSpaceOnUse"
          x="25"
          y="13"
        >
          <path d="M0 0 88 44M88 0 0 44" stroke={accent} strokeWidth=".6" opacity=".18" />
          <circle cx="44" cy="22" r="1" fill={accent} opacity=".36" />
        </pattern>
        <linearGradient id={id + 'beam'}>
          <stop stopColor={accent} stopOpacity=".12" />
          <stop offset=".45" stopColor={accent} />
          <stop offset=".72" stopColor={other} />
          <stop offset="1" stopColor={other} stopOpacity=".18" />
        </linearGradient>
        <linearGradient id={id + 'top'} x1="0" x2="1" y1="0" y2=".8">
          <stop stopColor="#fff" />
          <stop offset=".3" stopColor={accent} />
          <stop offset="1" stopColor={other} />
        </linearGradient>
        <linearGradient id={id + 'left'} x1="0" x2="1" y1="0" y2="1">
          <stop stopColor={accent} stopOpacity=".72" />
          <stop offset=".55" stopColor={accent} stopOpacity=".18" />
          <stop offset="1" stopColor={other} stopOpacity=".63" />
        </linearGradient>
        <linearGradient id={id + 'right'} x1="0" x2="1" y1="0" y2=".6">
          <stop stopColor={other} stopOpacity=".75" />
          <stop offset=".64" stopColor={other} stopOpacity=".14" />
          <stop offset="1" stopColor={other} stopOpacity=".55" />
        </linearGradient>
        <radialGradient id={id + 'halo'}>
          <stop stopColor={accent} stopOpacity=".94" />
          <stop offset=".38" stopColor={accent} stopOpacity=".33" />
          <stop offset="1" stopColor={accent} stopOpacity="0" />
        </radialGradient>
        <g id={id + 'chip'} stroke={fill('beam')} strokeWidth=".9" strokeLinejoin="round">
          <path d="M-94 0 0 47 94 0V9L0 56 -94 9Z" fill="#080f21" />
          <path d="M-94 0 0 47V56L-94 9Z" fill={fill('left')} opacity=".5" />
          <path d="M-94 0 0 -47 94 0 0 47Z" fill="#0c1424" />
          <path d="M-89 0 0 -44.5 89 0 0 44.5Z" fill={fill('grid')} strokeWidth=".55" />
          <path
            d="M-23 40 0 51 23 40M-88 7 -66 18M67 18 85 9"
            strokeWidth="2.3"
            stroke={accent}
            opacity=".8"
          />
        </g>
        <g id={id + 'tower'} strokeWidth="1.3" strokeLinejoin="round">
          <path d="M-22 -45 0 -56 22 -45V0L0 11 -22 0Z" fill="#061525" stroke="currentColor" />
          <path d="M-22 -45 0 -34V11L-22 0Z" fill={fill('left')} />
          <path d="M22 -45 0 -34V11L22 0Z" fill={fill('right')} />
          <path d="M-22 -45 0 -56 22 -45 0 -34Z" fill="currentColor" />
          <path
            d="M-22 -37 0 -26 22 -37M-22 -30 0 -19 22 -30M0 -34V11"
            stroke="currentColor"
            opacity=".7"
          />
          <path d="M-14 -45 0 -52 14 -45 0 -38Z" fill="white" opacity=".7" />
        </g>
      </defs>
      <g className="rig-plane">
        <path d="M-200 -100H800V400H-200Z" fill={fill('grid')} opacity=".75" />
        <g stroke={fill('beam')} strokeLinecap="round">
          {traces.map((d, i) => (
            <g key={d}>
              <path d={d} opacity=".6" />
              <path
                d={d}
                className="rig-signal"
                style={{ animationDelay: -i * 1.7 + 's' }}
                strokeWidth="2"
                pathLength="300"
                strokeDasharray="14 286"
              />
            </g>
          ))}
        </g>
        {towers.map(([x, y, scale], i) => (
          <g key={x} transform={`translate(${x} ${y}) scale(${scale})`}>
            <ellipse rx="52" ry="26" fill={fill('halo')} opacity=".6" />
            <use href={'#' + id + 'tower'} color={i % 2 ? other : accent} />
          </g>
        ))}
        <g transform="translate(333 148)">
          <ellipse cy="8" rx="169" ry="84" fill={fill('halo')} opacity=".65" />
          <use href={'#' + id + 'chip'} y="22" />
          <use href={'#' + id + 'chip'} y="11" />
          <use href={'#' + id + 'chip'} />
          <path d="M-87 0 0 -43.5 87 0 0 43.5Z" fill={fill('halo')} stroke={fill('top')} />
          <path
            d="M-73 0 0 36.5 73 0 0 -36.5Z"
            fill={fill('right')}
            stroke={accent}
            strokeWidth=".6"
          />
          <ellipse rx="110" ry="40" fill={fill('halo')} />
        </g>
      </g>
      <g className="rig-orbit">
        <ellipse
          cx="333"
          cy="96"
          rx="187"
          ry="52"
          stroke={fill('beam')}
          opacity=".57"
          strokeDasharray="2 5"
          transform="rotate(-10 333 96)"
        />
        <ellipse
          cx="333"
          cy="96"
          rx="150"
          ry="54"
          stroke={fill('beam')}
          opacity=".75"
          transform="rotate(11 333 96)"
        />
        <ellipse cx="333" cy="96" rx="132" ry="98" fill={fill('halo')} opacity=".32" />
        <g transform="translate(333 86)" strokeLinejoin="round">
          <g className="rig-core">
            <path
              d="M-55 -28 0 -56 55 -28V30L0 58 -55 30Z"
              fill="#0c213b"
              fillOpacity=".55"
              stroke={fill('top')}
              strokeWidth="1.8"
            />
            <path
              d="M-55 30 0 2 55 30M0 2V-56"
              stroke={accent}
              opacity=".5"
              strokeDasharray="2 3"
            />
            <circle r="72" fill={fill('halo')} />
            <path d="M-23 -11 0 -23 23 -11V13L0 25 -23 13Z" fill={accent} stroke="white" />
            <path d="M-23 -11 0 -23 23 -11 0 1Z" fill="white" />
            <path d="M0 1 23 -11V13L0 25Z" fill={other} />
            <path d="M-55 -28 0 0V58L-55 30Z" fill={fill('left')} />
            <path d="M55 -28 0 0V58L55 30Z" fill={fill('right')} />
            <path
              d="M-55 -28 0 -56 55 -28 0 0Z"
              fill={fill('top')}
              fillOpacity=".37"
              stroke="#f5fbff"
              strokeWidth="1.2"
            />
            <path d="M-47 -28 0 -52 47 -28 0 -4Z" stroke="#fff" strokeOpacity=".6" />
            <path d="M-55 -28 0 0V58M0 0 55 -28" stroke="white" strokeWidth="1.3" />
            <path d="M-50 10V27L-35 35M51 -20V-6M-50 -20V-14" stroke={accent} strokeWidth="2.5" />
            <circle r="3.2" fill="white" />
          </g>
        </g>
        <path
          d="M184 78C176 122 282 151 389 155Q450 157 474 141"
          stroke={fill('beam')}
          opacity=".72"
        />
        {[
          [204, 40],
          [435, 57],
          [291, 148],
          [182, 88],
          [405, 154],
          [476, 89],
          [124, 146],
          [564, 54],
        ].map(([x, y], i) => (
          <g key={x} transform={`translate(${x} ${y})`}>
            <g className="rig-beacon" style={{ animationDelay: -i * 1.1 + 's' }}>
              <circle r="11" fill={fill('halo')} />
              <circle r={i % 2 ? 2.4 : 1.8} fill="white" />
            </g>
          </g>
        ))}
      </g>
    </svg>
  );
});

const gems = ['#77ddff', '#b7a1ff', '#68ecc0', '#ffac81', '#fe89bd', '#a5c8ff'];
export const ProjectGem = memo(function ProjectGem({ seed }: { seed: string }) {
  const hash = Array.from(seed).reduce((n, c) => (31 * n + c.charCodeAt(0)) >>> 0, 17);
  const color = gems[hash % gems.length];
  const shape = (hash ^ (hash >>> 8)) & 3;
  return (
    <span className="project-gem" style={{ color }} aria-hidden="true">
      <svg viewBox="0 0 36 36" fill="currentColor">
        {shape === 0 ? (
          <>
            <path d="M18 1 32 19 18 15 4 19Z" opacity=".98" />
            <path d="M18 1V15L32 19Z" fill="white" opacity=".65" />
            <path d="M4 21 17 17V34Z" opacity=".48" />
            <path d="M32 21 19 17V34Z" opacity=".8" />
          </>
        ) : shape === 1 ? (
          <>
            <path d="M18 2 33 10 18 18 3 10Z" />
            <path d="M3 12 17 20V34L3 26Z" opacity=".6" />
            <path d="M33 12 19 20V34L33 26Z" opacity=".33" />
            <path d="M21 23 30 18V24L21 29Z" opacity=".8" />
          </>
        ) : shape === 2 ? (
          <>
            {[8, 16, 24].map((y, i) => (
              <path key={y} d={`M3 ${y}l15 -7 15 7 -15 7Z`} opacity={1 - i * 0.26} />
            ))}
          </>
        ) : (
          <>
            <path d="M8 23 18 3 34 31H2L6 24 21 24 18 19 15 23Z" opacity=".85" />
            <path d="M18 3 34 31H26L14 11Z" fill="white" opacity=".4" />
          </>
        )}
      </svg>
    </span>
  );
});
