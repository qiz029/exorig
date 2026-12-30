import { memo, useId } from 'react';

// A deterministic, resolution-independent landscape for studios without artwork.
// The horizon and the star positions belong to the studio, not to the render cycle.
function landscape(seed: string) {
  let n = Array.from(seed).reduce(
    (value, char) => (Math.imul(value, 31) + char.charCodeAt(0)) >>> 0,
    137,
  );
  const random = () => (n = (Math.imul(n, 1664525) + 1013904223) >>> 0) / 4294967296;
  function ridge(x: number, a: number, b: number, width: number, scale: number): string {
    if (width <= 3) return 'L' + (x + width) + ' ' + Math.round(b);
    const mid = (a + b) / 2 + (random() - 0.5) * scale;
    return (
      ridge(x, a, mid, width / 2, scale * 0.58) +
      ridge(x + width / 2, mid, b, width / 2, scale * 0.58)
    );
  }
  const mountains = Array.from({ length: 5 }, (_, i) => {
    const points = [270, 350, 320, 306, 385, 355, 430, 400, 322, 380, 320, 264, 302].map(
      (v) => v + 40 * i + (random() - 0.5) * 98,
    );
    return (
      'M0 ' +
      Math.round(points[0]) +
      points
        .slice(1)
        .map((y, j) => ridge(j * 100, points[j], y, 100, 85 - i * 6))
        .join('') +
      'V640H0Z'
    );
  });
  const stars = Array.from(
    { length: 170 },
    () => 'M' + Math.round(random() * 1200) + ' ' + Math.round(random() * 360) + 'h.2',
  ).join('');
  return { mountains, stars };
}

export const HorizonArt = memo(function HorizonArt({
  seed,
  wide = false,
}: {
  seed: string;
  wide?: boolean;
}) {
  const uid = 'sky' + useId().replace(/[^a-z0-9]/gi, '');
  const ref = (name: string) => 'url(#' + uid + name + ')';
  const { mountains, stars } = landscape(seed);
  return (
    <svg
      aria-hidden="true"
      className="space-art"
      viewBox="0 0 1200 640"
      preserveAspectRatio="xMidYMid slice"
      fill="none"
    >
      <defs>
        <linearGradient id={uid + 'dusk'} x2="0" y2="1">
          <stop stopColor="#030914" />
          <stop offset=".38" stopColor="currentColor" stopOpacity=".27" />
          <stop offset=".74" stopColor="currentColor" stopOpacity=".9" />
          <stop offset="1" stopColor="#101a22" />
        </linearGradient>
        <linearGradient id={uid + 'fog'} x2="0" y2="1">
          <stop stopColor="#060914" />
          <stop offset="1" stopColor="currentColor" stopOpacity=".4" />
        </linearGradient>
        <radialGradient id={uid + 'bloom'}>
          <stop stopColor="currentColor" />
          <stop offset=".42" stopColor="currentColor" stopOpacity=".57" />
          <stop offset="1" stopColor="currentColor" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={uid + 'moon'} x1=".24" x2=".75" y2="1">
          <stop stopColor="#0b1422" />
          <stop offset="1" stopColor="#0b1826" stopOpacity=".14" />
        </linearGradient>
      </defs>
      <path fill="#050a14" d="M0 0h1200v640H0z" />
      <path fill={ref('dusk')} d="M0 0h1200v640H0z" />
      <path strokeWidth="1.8" strokeLinecap="round" stroke="white" opacity=".62" d={stars} />
      <g transform={wide ? 'translate(820 254)' : 'translate(600 249)'}>
        <circle r="325" fill={ref('bloom')} />
        <circle r="116" fill={ref('moon')} stroke="#fff" strokeWidth="1.7" />
        <path
          d="M-96 65A116 116 0 0 1 66 -95"
          stroke="white"
          strokeWidth="3"
          strokeLinecap="round"
        />
        <circle r="129" stroke="#fff" strokeOpacity=".4" strokeWidth=".85" />
        <g className="space-orbit">
          <circle r="164" stroke="#fff" strokeOpacity=".32" strokeWidth="1" strokeDasharray="2 7" />
          <path
            d="M-164 0A164 164 0 0 1 0 -164M0 164A164 164 0 0 0 164 0"
            stroke="white"
            strokeOpacity=".6"
          />
          <circle cx="164" r="4.5" fill="white" />
          <path fill="white" d="M0-173l5 9-5 9-5-9z" />
        </g>
        <g stroke="#fff" opacity=".52" transform="rotate(-22)">
          <path d="M-112-25C-318-19-283 32 0 32S318-19 112-25" />
          <path d="M-154-24C-353-7-265 38-10 37S352-10 154-24" opacity=".55" />
        </g>
        <path
          fill="#fff"
          d="M-205-87l2 11 10 2-10 2-2 11-2-11-10-2 10-2zM194-140l1 7 7 1-7 1-1 7-1-7-7-1 7-1z"
        />
      </g>
      {mountains.map((d, i) => (
        <path key={i} d={d} fill={i === 4 ? '#050913' : ref('fog')} opacity={0.38 + i * 0.15} />
      ))}
    </svg>
  );
});
