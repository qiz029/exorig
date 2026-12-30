import { useRef, useState } from 'react';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  File,
  Eye,
  Search,
  Upload,
} from 'lucide-react';
import {
  assetBytes,
  downloadPackage,
  zipLimit,
  type Client,
  type Detail,
  type Link,
} from '../../api/assets';
import { useI18n } from '../../i18n/I18nContext';
import { AssetStatus } from './AssetBrowser';
import { AssetMedia, playable } from './AssetMedia';
import { button, field, primary } from './assetStyles';

interface Props {
  client: Client;
  detail: Detail;
  busy: boolean;
  perform: (fn: () => Promise<void>) => Promise<void>;
  onVersion: (version: number) => void;
  onStatus: (status: string) => void;
  onUpload: () => void;
}

export function AssetDetails({
  client,
  detail: a,
  busy,
  perform,
  onVersion,
  onStatus,
  onUpload,
}: Props) {
  const { tx } = useI18n();
  const [file, setFile] = useState(
    () =>
      a.files.find((f) => f.role === 'preview' && playable(f.path)) ??
      a.files.find((f) => playable(f.path)),
  );
  const [query, setQuery] = useState('');
  const preview = useRef<HTMLDivElement>(null);
  const [copied, setCopied] = useState(false);
  const files = a.files.filter((f) => f.path.toLowerCase().includes(query.trim().toLowerCase()));
  const ref = 'exorig://assets/' + a.id + '@' + a.version;
  const previewable = file && playable(file.path);
  const large = a.bytes > zipLimit;
  const statusActions = [
    ['ready', tx('Mark ready', '设为可用')],
    ['draft', tx('Move to draft', '设为待审核')],
    ['deprecated', tx('Deprecate', '标为弃用')],
  ];
  const unknown = tx('Unknown', '未知');
  const qa =
    (
      {
        pass: tx('Passed', '通过'),
        warn: tx('Warning', '警告'),
        fail: tx('Failed', '未通过'),
      } as Record<string, string>
    )[a.qa] ?? unknown;
  const facts = [
    [tx('Type', '类型'), a.type],
    [tx('Size', '大小'), assetBytes(a.bytes)],
    [tx('Engines', '适用引擎'), a.engines.join(', ') || tx('Any engine', '不限引擎')],
    [tx('Collection', '集合'), a.collection || '—'],
    [tx('License', '许可'), a.license === 'unknown' ? unknown : a.license],
    ['QA', qa],
  ];
  return (
    <div className="space-y-5">
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <AssetStatus status={a.status} />
          <div className="flex items-center gap-2">
            <button
              className={button + ' !p-1.5'}
              type="button"
              aria-label={tx('Previous version', '上一版')}
              disabled={busy || a.version <= 1}
              onClick={() => onVersion(a.version - 1)}
            >
              <ChevronLeft size={14} />
            </button>
            <span className="font-mono text-xs text-slate-400">
              <span className="text-white">v{a.version}</span> / v{a.latest}
            </span>
            <button
              className={button + ' !p-1.5'}
              type="button"
              aria-label={tx('Next version', '下一版')}
              disabled={busy || a.version >= a.latest}
              onClick={() => onVersion(a.version + 1)}
            >
              <ChevronRight size={14} />
            </button>
          </div>
        </div>
        <h3 className="text-xl font-semibold leading-7 text-white [overflow-wrap:anywhere]">
          {a.name}
        </h3>
        <div className="flex min-w-0 items-center gap-2">
          <code title={ref} className="min-w-0 truncate text-xs text-slate-400">
            {ref}
          </code>
          <button
            type="button"
            className="shrink-0 text-cyan-300 hover:text-cyan-100"
            aria-label={tx('Copy asset reference', '复制素材引用')}
            title={tx('Copy asset reference', '复制素材引用')}
            onClick={() =>
              void perform(async () => {
                await navigator.clipboard.writeText(ref);
                setCopied(true);
              })
            }
          >
            {copied ? <Check size={15} /> : <Copy size={15} />}
          </button>
        </div>
      </div>
      <div
        ref={preview}
        tabIndex={-1}
        className="scroll-mt-3 overflow-hidden rounded-xl border border-white/[.09] bg-[#080b10] outline-none"
      >
        <div
          className={
            'relative flex w-full items-center justify-center overflow-hidden ' +
            (file && /\.glb$/i.test(file.path) ? 'min-h-64' : 'h-[clamp(210px,34dvh,340px)]')
          }
        >
          <AssetMedia key={file?.path} client={client} item={a} path={file?.path} />
        </div>
        <div className="flex min-w-0 items-center justify-between gap-2 border-t border-white/[.07] px-3 py-2 text-xs text-slate-400">
          <span className="truncate" title={file?.path}>
            {previewable ? file.path : tx('No supported preview file', '暂无可预览的文件')}
          </span>
          {file && <span className="shrink-0 font-mono">{assetBytes(file.size)}</span>}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {large ? (
          <code className="w-full rounded-lg bg-black/30 p-3 text-xs break-all text-cyan-200">{`exorig asset download '{"id":"${ref}","destination":"./${a.id}"}'`}</code>
        ) : (
          <button
            className={primary}
            disabled={busy}
            onClick={() => void perform(() => downloadPackage(client, a))}
          >
            <Download size={15} />
            {tx('Download ZIP', '下载整包')}
          </button>
        )}
        {a.version === a.latest && (
          <button className={button} disabled={busy} onClick={onUpload}>
            <Upload size={14} />
            {tx('New version', '上传新版本')}
          </button>
        )}
        <span className="ml-auto text-xs text-slate-400">
          {a.downloads} {tx('download requests', '次下载请求')}
        </span>
      </div>
      {a.description && (
        <p className="whitespace-pre-line text-[13px] leading-6 text-slate-300 [overflow-wrap:anywhere]">
          {a.description}
        </p>
      )}
      <dl className="grid grid-cols-2 gap-4 rounded-xl border border-white/[.075] bg-white/[.018] p-4 sm:grid-cols-3">
        {facts.map(([label, value]) => (
          <div key={label} className="min-w-0 space-y-1">
            <dt className="text-[11px] text-slate-400">{label}</dt>
            <dd className="text-[13px] font-medium text-slate-200 [overflow-wrap:anywhere]">
              {value}
            </dd>
          </div>
        ))}
        {!!a.tags.length && (
          <div className="col-span-full flex flex-wrap gap-1.5">
            <dt className="sr-only">{tx('Tags', '标签')}</dt>
            {a.tags.map((tag, i) => (
              <dd
                className="max-w-full break-words rounded-md bg-white/[.06] px-2 py-1 text-xs text-slate-300"
                key={i}
              >
                {tag}
              </dd>
            ))}
          </div>
        )}
      </dl>
      <section className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="font-semibold text-white">
            {tx('Package files', '包内文件')}{' '}
            <span className="ml-1 text-xs font-normal tabular-nums text-slate-400">
              {a.files.length}
            </span>
          </h4>
          {a.files.length > 8 && (
            <label className={field + ' flex items-center gap-2 !py-1.5'}>
              <Search size={13} />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={tx('Find files', '查找文件')}
                aria-label={tx('Find files', '查找文件')}
                className="min-w-0 flex-1 bg-transparent text-xs outline-none"
              />
            </label>
          )}
        </div>
        <div className="max-h-64 divide-y divide-white/[.06] overflow-y-auto rounded-xl border border-white/[.08]">
          {files.map((f) => (
            <div
              className={
                'flex items-center gap-2 px-3 py-1.5 ' +
                (f === file ? 'bg-cyan-300/[.055] text-cyan-200' : 'text-slate-300')
              }
              key={f.path}
            >
              <button
                type="button"
                className="flex min-w-0 flex-1 items-center gap-2 text-left text-xs disabled:text-slate-400 enabled:hover:text-cyan-200"
                aria-pressed={f === file}
                disabled={!playable(f.path)}
                onClick={() => {
                  setFile(f);
                  preview.current?.focus({ preventScroll: true });
                  preview.current?.scrollIntoView({ block: 'nearest' });
                }}
              >
                {playable(f.path) ? (
                  <Eye size={13} className="shrink-0" />
                ) : (
                  <File size={13} className="shrink-0" />
                )}
                <span className="break-all">{f.path}</span>
              </button>
              <span className="shrink-0 font-mono text-[11px] text-slate-400">
                {assetBytes(f.size)}
              </span>
              <button
                aria-label={tx('Download ', '下载 ') + f.path}
                className="shrink-0 rounded p-2 hover:bg-white/10 disabled:opacity-40"
                disabled={busy}
                onClick={() =>
                  void perform(async () => {
                    const r = await client.asset<Link>('download', {
                      id: a.id,
                      version: a.version,
                      path: f.path,
                    });
                    const link = document.createElement('a');
                    link.download = f.path.split('/').pop()!;
                    link.href = r.files[0]!.url;
                    link.click();
                  })
                }
              >
                <Download size={14} />
              </button>
            </div>
          ))}
          {!files.length && (
            <p className="p-4 text-center text-xs text-slate-400">
              {tx('No matching files', '没有匹配的文件')}
            </p>
          )}
        </div>
      </section>
      {a.version === a.latest && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="mr-auto text-xs text-slate-400">{tx('Change status', '更改状态')}</span>
          {statusActions
            .filter(([key]) => key !== a.status)
            .map(([key, label]) => (
              <button key={key} className={button} disabled={busy} onClick={() => onStatus(key)}>
                {label}
              </button>
            ))}
        </div>
      )}
      <details className="border-t border-white/[.08] pt-4 text-xs text-slate-400">
        <summary className="cursor-pointer">{tx('Metadata', '元数据')}</summary>
        <pre className="mt-3 max-h-60 overflow-auto rounded-lg bg-black/25 p-3 text-[11px]">
          {JSON.stringify(a, null, 2)}
        </pre>
      </details>
    </div>
  );
}
