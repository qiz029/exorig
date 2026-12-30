import { useEffect, useState } from 'react';
import { Braces, Clapperboard, FileBox, Images, Loader2, Type } from 'lucide-react';
import type { Client, Item, Link } from '../../api/assets';
import { useI18n } from '../../i18n/I18nContext';
import { Model3DViewer } from '../artifacts/Model3DViewer';

const image = (path: string) => /\.(png|jpe?g|webp|gif)$/i.test(path);
export const playable = (path: string) =>
  image(path) || /\.(glb|webm|mp4|mp3|ogg|wav|flac)$/i.test(path);

// The icon is only a visual hint. Search, uploads and versioning keep the original free-form type.
const categories = [
  [
    'audio',
    /sound|audio|music|sfx|foley|voice|音频|音效|音乐|配音/,
    /^(mp3|ogg|wav|flac|aiff?|bank|m4a)$/,
    '#53e7cf',
  ],
  [
    'animation',
    /animation|animator|motion|rigging|skeleton|动画|骨骼|动作/,
    /^(anim|bvh)$/,
    '#f9b77c',
  ],
  [
    'shader',
    /shader|material|vfx|particle|effect|材质|着色器|特效/,
    /^(wgsl|glsl|hlsl|shader|gdshader|frag|vert|spv)$/,
    '#bb9aff',
  ],
  ['scene', /scene|level|terrain|environment|场景|地形|关卡/, /^(tscn|scn|unity|umap)$/, '#92d491'],
  [
    'texture',
    /texture|sprite|atlas|icon|tileset|贴图|纹理|精灵|图标/,
    /^(ktx2?|dds|exr|tga|psd)$/,
    '#83b5ff',
  ],
  [
    'model',
    /model|mesh|3d|prop|character|foliage|prefab|模型|角色|预制|道具/,
    /^(glb|gltf|fbx|obj|usd[acz]?|blend|3ds|stl|prefab)$/,
    '#70d7fb',
  ],
  ['video', /video|cinematic|视频|影片/, /^(mp4|webm|mov|mkv)$/, '#fa92bb'],
  ['font', /font|typeface|字体/, /^(ttf|otf|woff2?)$/, '#f0ce7d'],
  ['code', /code|script|plugin|脚本|插件/, /^(cs|gd|lua|ts|js|py|cpp|rs)$/, '#90c6fe'],
  ['image', /image|illustration|concept|图片|插画|原画/, /^(png|jpe?g|gif|webp|svg)$/, '#9db6ff'],
] as const;

export function assetCategory(item: Pick<Item, 'type' | 'formats'>) {
  const type = item.type.toLowerCase();
  const match =
    categories.find(([, pattern]) => pattern.test(type)) ??
    categories.find(([, , pattern]) =>
      item.formats?.some((ext) => pattern.test(ext.toLowerCase())),
    );
  return match
    ? { kind: match[0], color: match[3] }
    : { kind: 'package' as const, color: '#9aafca' };
}

type Kind = ReturnType<typeof assetCategory>['kind'];
function CoverArt({ kind }: { kind: Kind }) {
  const glyphs = { code: Braces, video: Clapperboard, font: Type, image: Images, package: FileBox };
  if (
    kind === 'code' ||
    kind === 'video' ||
    kind === 'font' ||
    kind === 'image' ||
    kind === 'package'
  ) {
    const Icon = glyphs[kind];
    return <Icon strokeWidth={1.25} className="h-[38%] w-[42%] max-w-20" />;
  }
  return (
    <svg
      viewBox="0 0 160 90"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="h-[90%] w-full max-w-[420px]"
    >
      {kind === 'audio' && (
        <g strokeWidth="2.4">
          {[
            2, 4, 7, 3, 8, 15, 9, 6, 12, 22, 16, 10, 18, 12, 7, 13, 21, 28, 17, 11, 14, 20, 12, 6,
            10, 16, 9, 5, 2, 5, 3,
          ].map((v, i) => (
            <path key={i} d={`M${20 + i * 4} ${45 - v}v${v * 2}`} opacity={0.42 + v / 46} />
          ))}
        </g>
      )}
      {kind === 'model' && (
        <g>
          <path
            d="M80 16 108 31 108 59 80 74 52 59 52 31Z"
            fill="currentColor"
            fillOpacity=".065"
          />
          <path
            d="M52 31 80 46 108 31M80 46V74M66 23.5 94 38.5V66.5M94 23.5 66 38.5V66.5M52 45 80 60 108 45"
            opacity=".68"
          />
          <path d="M52 59 80 44 108 59M80 44V16" opacity=".35" strokeDasharray="2 3" />
          {[
            [80, 16],
            [52, 31],
            [108, 31],
            [80, 46],
            [80, 74],
            [52, 59],
            [108, 59],
          ].map(([x, y]) => (
            <circle key={x + '-' + y} cx={x} cy={y} r="1.6" fill="currentColor" />
          ))}
        </g>
      )}
      {kind === 'shader' && (
        <g transform="rotate(-30 80 45)">
          <circle cx="80" cy="45" r="27" fill="currentColor" fillOpacity=".08" />
          {[7, 15, 22].map((r) => (
            <ellipse key={r} cx="80" cy="45" rx={r} ry="27" opacity=".65" />
          ))}
          {[0, 11, -11, 20, -20].map((y) => (
            <ellipse
              key={y}
              cx="80"
              cy={45 + y}
              rx={Math.sqrt(27 ** 2 - y ** 2)}
              ry={Math.sqrt(27 ** 2 - y ** 2) * 0.19}
              opacity=".55"
            />
          ))}
          <path d="M54 40C22 52 58 56 94 51S143 41 106 40" strokeWidth="1.6" />
        </g>
      )}
      {kind === 'texture' && (
        <g>
          {[19, 10, 1].map((y, i) => (
            <path
              key={y}
              d={`M48 ${34 + y} 80 ${17 + y} 112 ${34 + y} 80 ${51 + y}Z`}
              fill="currentColor"
              fillOpacity=".12"
              opacity={0.4 + i * 0.3}
            />
          ))}
          <path d="M64 26.5 96 43.5M64 43.5 96 26.5" opacity=".85" />
        </g>
      )}
      {kind === 'animation' &&
        [0, 1, 2, 3].map((i) => (
          <rect
            key={i}
            x={44 + i * 13}
            y={34 - i * 4}
            width="34"
            height="34"
            rx="5"
            transform={`rotate(${i * 9} ${61 + i * 13} ${51 - i * 4})`}
            fill="currentColor"
            fillOpacity=".08"
            opacity={0.23 + i * 0.25}
          />
        ))}
      {kind === 'scene' && (
        <g>
          <circle cx="99" cy="30" r="7" fill="currentColor" fillOpacity=".2" />
          {[0, 1, 2, 3, 4].map((i) => (
            <path
              key={i}
              opacity={1 - i * 0.165}
              d={`M29 ${57 + 3 * i} 53 ${39 + 5 * i} 61 ${45 + 4 * i} 78 ${22 + 7 * i} 96 ${48 + 4 * i} 107 ${40 + 5 * i} 131 ${60 + 3 * i}`}
            />
          ))}
        </g>
      )}
    </svg>
  );
}

function Cover({ item, audioControls = false }: { item: Item; audioControls?: boolean }) {
  const { kind, color } = assetCategory(item);
  return (
    <span
      aria-hidden="true"
      data-cover={kind}
      style={{ color }}
      className={
        'asset-cover absolute inset-0 flex items-center justify-center overflow-hidden' +
        (audioControls ? ' pb-14' : '')
      }
    >
      <CoverArt kind={kind} />
    </span>
  );
}

export function AssetMedia({
  client,
  item,
  path = '',
  thumbnail = false,
}: {
  client: Client;
  item: Item;
  path?: string;
  thumbnail?: boolean;
}) {
  const { tx } = useI18n();
  const canPreview = thumbnail ? image(path) : playable(path);
  const [url, setUrl] = useState<string | null>();
  useEffect(() => {
    let live = true;
    if (!canPreview) return;
    setUrl(undefined);
    client
      .asset<Link>('preview', { id: item.id, version: item.version, path })
      .then((data) => {
        if (live) setUrl(data.files[0]?.url ?? null);
      })
      .catch(() => {
        if (live) setUrl(null);
      });
    return () => {
      live = false;
    };
  }, [client, item.id, item.version, path, canPreview]);

  if (!canPreview) return <Cover item={item} />;
  if (url === undefined)
    return (
      <Loader2
        aria-label={tx('Loading preview', '正在加载预览')}
        className="size-5 animate-spin text-slate-500"
      />
    );
  if (!url)
    return (
      <>
        <Cover item={item} />
        {!thumbnail && (
          <span className="absolute bottom-3 rounded-md bg-black/70 px-3 py-1 text-xs text-slate-300">
            {tx('Preview unavailable', '暂时无法预览')}
          </span>
        )}
      </>
    );
  if (image(path))
    return (
      <img
        src={url}
        alt={thumbnail ? '' : item.name}
        loading="lazy"
        onError={() => setUrl(null)}
        className="h-full w-full object-contain"
      />
    );
  if (/\.glb$/i.test(path))
    return (
      <div className="w-full">
        <Model3DViewer
          embeddedOnly
          heightClass="h-[min(38dvh,360px)] min-h-[260px]"
          url={url}
          filename={path}
        />
      </div>
    );
  if (/\.(mp4|webm)$/i.test(path))
    return (
      <video
        controls
        preload="metadata"
        onError={() => setUrl(null)}
        src={url}
        className="h-full w-full object-contain"
      />
    );
  return (
    <>
      <Cover item={item} audioControls />
      <audio
        controls
        preload="metadata"
        aria-label={path}
        src={url}
        onError={() => setUrl(null)}
        className="absolute inset-x-0 bottom-3 mx-auto w-[90%] max-w-[420px]"
      />
    </>
  );
}
