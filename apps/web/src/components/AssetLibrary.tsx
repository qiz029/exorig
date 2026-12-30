import { useState, useEffect } from 'react';
import { Box, Layers, Search, Upload, Download, ChevronLeft, ChevronRight } from 'lucide-react';
import { useI18n } from '../i18n/I18nContext';
import {
  upload,
  downloadPackage,
  zipLimit,
  type Item,
  type Detail,
  type Guide,
  type Usage,
  type Client,
  type Link,
} from '../api/assets';
import { Model3DViewer } from './artifacts/Model3DViewer';

const bytes = (n: number) =>
  n < 1024
    ? n + ' B'
    : n < 1048576
      ? (n / 1024).toFixed(1) + ' KiB'
      : n < 1073741824
        ? (n / 1048576).toFixed(1) + ' MiB'
        : (n / 1073741824).toFixed(2) + ' GiB';
const field =
  'rounded-md border border-white/15 bg-[#0b1018] text-slate-100 px-3 py-2 min-w-0 outline-cyan-400';
const button =
  'inline-flex items-center justify-center gap-2 px-3 py-2 rounded-md border border-white/15 hover:bg-white/10 disabled:opacity-40';
const primary =
  'inline-flex items-center gap-2 bg-cyan-300 hover:bg-cyan-200 text-slate-950 font-semibold px-3 py-2 rounded-md disabled:opacity-40';
const comma = (s: string) =>
  s
    .split(/[,，]/)
    .map((x) => x.trim())
    .filter(Boolean);
const image = (p: string) => /\.(png|jpe?g|webp|gif)$/i.test(p);
const playable = (p: string) => image(p) || /\.(glb|webm|mp4|mp3|ogg|wav|flac)$/i.test(p);
function Media({
  client,
  item,
  path,
  small = false,
}: {
  client: Client;
  item: Item;
  path: string;
  small?: boolean;
}) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    let live = true;
    setUrl('');
    if (path && playable(path) && (!small || image(path)))
      client
        .asset<Link>('preview', { id: item.id, version: item.version, path })
        .then((data) => {
          if (live) setUrl(data.files[0]?.url ?? '');
        })
        .catch(() => {});
    return () => {
      live = false;
    };
  }, [client, item.id, item.version, path, small]);
  if (!url) return <Box size={small ? 30 : 60} className="text-slate-600" />;
  if (image(path))
    return (
      <img src={url} alt={item.name} loading="lazy" className="w-full h-full object-contain" />
    );
  if (/\.glb$/i.test(path))
    return (
      <div className="w-full">
        <Model3DViewer embeddedOnly url={url} filename={path} />
      </div>
    );
  if (/\.(mp4|webm)$/i.test(path)) return <video controls src={url} className="max-h-full" />;
  return <audio controls src={url} />;
}
export function AssetLibrary({ client }: { client: Client | null }) {
  const { tx } = useI18n();
  const [filters, setFilters] = useState({
    query: '',
    type: '',
    engine: '',
    format: '',
    collection: '',
    status: '',
    offset: 0,
  });
  const [result, setResult] = useState<{ items: Item[]; total: number }>({ items: [], total: 0 });
  const [usage, setUsage] = useState<Usage>();
  const [guides, setGuides] = useState<Guide[]>([]);
  const [detail, setDetail] = useState<Detail>();
  const [path, setPath] = useState('');
  const [panel, setPanel] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [files, setFiles] = useState<File[]>([]);
  const [guide, setGuide] = useState<Guide>();
  useEffect(() => {
    if (!client) return;
    let live = true;
    Promise.all([
      client.asset<Usage>('usage'),
      client.asset<{ collections: Guide[] }>('collections'),
    ])
      .then(([u, c]) => {
        if (live) {
          setUsage(u);
          setGuides(c.collections);
        }
      })
      .catch((e) => {
        if (live) setError(String(e));
      });
    return () => {
      live = false;
    };
  }, [client, refresh]);
  useEffect(() => {
    if (!client) return;
    let live = true;
    setLoading(true);
    const timer = setTimeout(
      () =>
        client
          .asset<typeof result>('search', { ...filters, limit: 12 })
          .then((data) => {
            if (live) setResult(data);
          })
          .catch((e) => {
            if (live) setError(String(e));
          })
          .finally(() => {
            if (live) setLoading(false);
          }),
      200,
    );
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [client, filters, refresh]);
  if (!client)
    return (
      <div className="exorig-panel p-6">
        {tx('Sign in to access your private asset library.', '请登录访问租户私有素材库。')}
      </div>
    );
  async function perform(fn: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await fn();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  async function open(id: string, version?: number) {
    const a = await client!.asset<Detail>('get', { id, version });
    setDetail(a);
    setPanel('detail');
    setPath(
      a.files.find((f) => f.role === 'preview')?.path ??
        a.files.find((f) => playable(f.path))?.path ??
        '',
    );
  }
  const change = (key: string, v: string) => setFilters({ ...filters, offset: 0, [key]: v });
  function close() {
    setPanel('');
    setDetail(undefined);
    setFiles([]);
    setError('');
  }
  function reload() {
    close();
    setRefresh((x) => x + 1);
  }
  const state = (s: string) =>
    (
      ({
        ready: tx('Ready', '可用'),
        draft: tx('Draft', '待审核'),
        deprecated: tx('Deprecated', '已弃用'),
        unknown: tx('Unknown', '未知'),
      }) as Record<string, string>
    )[s] ?? s;
  const labels = {
    type: tx('Type', '类型'),
    engine: tx('Engine', '引擎'),
    format: tx('Format', '格式'),
    collection: tx('Collection', '集合'),
  };
  return (
    <div className="space-y-4 text-sm text-slate-200">
      <header className="exorig-command-hero rounded-lg flex items-center flex-wrap gap-3 p-5">
        <Layers className="text-cyan-300" />
        <div className="mr-auto">
          <h2 className="text-lg font-semibold">{tx('Asset library', '素材库')}</h2>
          {usage && (
            <p className="text-xs text-slate-400 mt-1">
              {bytes(usage.usage.bytes)} / {bytes(usage.policy.quota_bytes)} ·{' '}
              {tx('Worker versions today', '今日 Worker 版本')} {usage.usage.today} /{' '}
              {usage.policy.daily_versions} · {tx('Reserved', '已预留')} $
              {(usage.usage.reserved_cents / 100).toFixed(2)}
            </p>
          )}
        </div>
        <button
          className={button}
          onClick={() => {
            close();
            setGuide(undefined);
            setPanel('guide');
          }}
        >
          {tx('Collections', '集合与风格')}
        </button>
        <button
          className={button}
          onClick={() => {
            close();
            setPanel('policy');
          }}
        >
          {tx('Limits', '额度')}
        </button>
        <button
          className={primary}
          onClick={() => {
            close();
            setPanel('upload');
          }}
        >
          <Upload size={15} />
          {tx('Upload', '上传素材')}
        </button>
      </header>
      {error && (
        <p role="alert" className="text-rose-300 break-words">
          {error}
        </p>
      )}
      {panel && (
        <section className="exorig-panel p-4 rounded-lg space-y-3">
          <button disabled={busy} className={button} onClick={close}>
            × {tx('Close', '关闭')}
          </button>
          {panel === 'upload' && (
            <form
              className="grid gap-3 sm:grid-cols-2"
              onSubmit={(e) => {
                e.preventDefault();
                const data = Object.fromEntries(new FormData(e.currentTarget));
                void perform(async () => {
                  const item = await upload(client, files, {
                    ...data,
                    tags: comma(String(data.tags)),
                    engines: comma(String(data.engines)),
                    ...(detail ? { id: detail.id, version: detail.version } : {}),
                  });
                  reload();
                  await open(item.id);
                });
              }}
            >
              <p className="sm:col-span-2 text-xs text-slate-400">
                {tx(
                  'Select only the package contents. For individual files larger than 256 MiB use exorig asset upload.',
                  '仅选择要入库的内容。单个文件超过 256 MiB 时请使用 exorig asset upload。',
                )}
              </p>
              {['name', 'type', 'collection', 'engines', 'tags', 'license'].map((k, i) => (
                <label key={k} className="grid gap-1">
                  {
                    [
                      tx('Name', '名称'),
                      tx('Type (free text)', '类型（自定义）'),
                      labels.collection,
                      tx('Engines, comma separated', '引擎，逗号分隔'),
                      tx('Tags, comma separated', '标签，逗号分隔'),
                      tx('License', '许可'),
                    ][i]
                  }
                  <input
                    className={field}
                    name={k}
                    defaultValue={String(detail?.[k as keyof Detail] ?? '')}
                    required={i < 2}
                  />
                </label>
              ))}
              <textarea
                className={field + ' sm:col-span-2'}
                name="description"
                defaultValue={detail?.description}
                placeholder={tx('Description', '素材描述')}
              />
              <label>
                {tx('Files', '文件')}{' '}
                <input
                  type="file"
                  multiple
                  onChange={(e) => setFiles(Array.from(e.target.files ?? []))}
                />
              </label>
              <label>
                {tx('Or folder (preserves paths)', '或选择文件夹（保留路径）')}{' '}
                <input
                  type="file"
                  multiple
                  ref={(el) => {
                    el?.setAttribute('webkitdirectory', '');
                  }}
                  onChange={(e) => setFiles(Array.from(e.target.files ?? []))}
                />
              </label>
              <div>
                <button className={primary} disabled={busy || !files.length}>
                  {busy ? '…' : tx('Save draft', '保存草稿')} · {files.length}
                </button>
              </div>
            </form>
          )}
          {panel === 'guide' && (
            <>
              <div className="flex gap-2 flex-wrap">
                {guides.map((g) => (
                  <button key={g.name} className={button} onClick={() => setGuide(g)}>
                    {g.name}
                  </button>
                ))}
                <button className={button} onClick={() => setGuide(undefined)}>
                  ＋
                </button>
              </div>
              <form
                key={guide?.name ?? ''}
                className="grid gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  const d = new FormData(e.currentTarget);
                  void perform(async () => {
                    await client.asset('collections', {
                      ...guide,
                      name: d.get('name'),
                      guide: d.get('guide'),
                      goals: comma(String(d.get('goals'))),
                      references: comma(String(d.get('references'))),
                    });
                    reload();
                  });
                }}
              >
                <input
                  className={field}
                  required
                  name="name"
                  defaultValue={guide?.name}
                  placeholder={labels.collection}
                />
                <textarea
                  className={field}
                  rows={4}
                  name="guide"
                  defaultValue={guide?.guide}
                  placeholder={tx('Style and technical constraints', '风格与技术约束')}
                />
                <input
                  className={field}
                  name="goals"
                  defaultValue={guide?.goals.join(', ')}
                  placeholder={tx('Production goals, comma separated', '生产目标，逗号分隔')}
                />
                <input
                  className={field}
                  name="references"
                  defaultValue={guide?.references.join(', ')}
                  placeholder={tx('Reference IDs, comma separated', '参考素材 ID，逗号分隔')}
                />
                <div>
                  <button className={primary} disabled={busy}>
                    {tx('Save guide', '保存指南')}
                  </button>
                </div>
              </form>
            </>
          )}
          {panel === 'policy' && usage && (
            <form
              className="flex flex-wrap gap-3 items-end"
              onSubmit={(e) => {
                e.preventDefault();
                const d = new FormData(e.currentTarget);
                void perform(async () => {
                  await client.asset('policy', {
                    quota_bytes: Number(d.get('quota_bytes')),
                    daily_versions: Number(d.get('daily_versions')),
                    daily_budget_cents: Number(d.get('daily_budget_cents')),
                    require_claim: d.has('require_claim'),
                    require_qa: d.has('require_qa'),
                  });
                  reload();
                });
              }}
            >
              {(['quota_bytes', 'daily_versions', 'daily_budget_cents'] as const).map((k, i) => (
                <label key={k} className="grid gap-1">
                  {
                    [
                      tx('Storage (bytes)', '存储（字节）'),
                      tx('Worker versions/day', '每日 Worker 版本数'),
                      tx('Estimated cents/day (0 = unlimited)', '每日预估美分（0 不限）'),
                    ][i]
                  }
                  <input
                    name={k}
                    className={field}
                    type="number"
                    required
                    min={0}
                    defaultValue={usage.policy[k]}
                  />
                </label>
              ))}
              <label>
                <input
                  type="checkbox"
                  name="require_claim"
                  defaultChecked={usage.policy.require_claim}
                />{' '}
                {tx('Require claim', '要求认领')}
              </label>
              <label>
                <input type="checkbox" name="require_qa" defaultChecked={usage.policy.require_qa} />{' '}
                {tx('Require QA pass', '要求 QA 通过')}
              </label>
              <button className={primary} disabled={busy}>
                {tx('Save', '保存')}
              </button>
            </form>
          )}
          {panel === 'detail' && detail && (
            <div className="grid gap-5 lg:grid-cols-2">
              <div className="rounded-lg h-80 bg-black/30 flex items-center justify-center overflow-hidden">
                <Media client={client} item={detail} path={path} />
              </div>
              <div className="space-y-3 min-w-0">
                <h3 className="text-lg">
                  {detail.name} · v{detail.version} · {state(detail.status)}
                </h3>
                <code className="break-all text-xs text-cyan-300">
                  exorig://assets/{detail.id}@{detail.version}
                </code>
                <p>{detail.description}</p>
                <p>
                  {detail.license === 'unknown' ? state('unknown') : detail.license} · QA{' '}
                  {state(detail.qa)} · {detail.downloads} {tx('downloads', '次下载请求')}
                </p>
                <div className="flex flex-wrap gap-2">
                  {detail.bytes <= zipLimit ? (
                    <button
                      className={primary}
                      disabled={busy}
                      onClick={() => perform(() => downloadPackage(client, detail))}
                    >
                      <Download size={14} />
                      {tx('Download ZIP', '下载整包')}
                    </button>
                  ) : (
                    <code className="text-xs break-all">{`exorig asset download '{"id":"exorig://assets/${detail.id}@${detail.version}","destination":"./${detail.id}"}'`}</code>
                  )}
                  {[-1, 1].map((n) => (
                    <button
                      className={button}
                      key={n}
                      aria-label={
                        n < 0 ? tx('Previous version', '上一版') : tx('Next version', '下一版')
                      }
                      disabled={
                        busy || detail.version + n < 1 || detail.version + n > detail.latest
                      }
                      onClick={() => perform(() => open(detail.id, detail.version + n))}
                    >
                      {n < 0 ? <ChevronLeft size={14} /> : <ChevronRight size={14} />}
                    </button>
                  ))}
                  {detail.version === detail.latest && (
                    <>
                      <button
                        className={button}
                        onClick={() => {
                          setFiles([]);
                          setPanel('upload');
                        }}
                      >
                        {tx('New version', '上传新版本')}
                      </button>
                      {['ready', 'draft', 'deprecated']
                        .filter((s) => s !== detail.status)
                        .map((status) => (
                          <button
                            key={state(status)}
                            className={button}
                            disabled={busy}
                            onClick={() =>
                              perform(async () => {
                                await client.asset('update', {
                                  id: detail.id,
                                  version: detail.version,
                                  status,
                                });
                                setRefresh((x) => x + 1);
                                await open(detail.id);
                              })
                            }
                          >
                            {state(status)}
                          </button>
                        ))}
                    </>
                  )}
                </div>
                <div className="max-h-52 overflow-auto">
                  {detail.files.map((f) => (
                    <div
                      className="flex gap-2 items-center py-1 border-t border-white/10"
                      key={f.path}
                    >
                      <button
                        className="mr-auto text-left break-all disabled:text-slate-400"
                        disabled={!playable(f.path)}
                        onClick={() => setPath(f.path)}
                      >
                        {f.path}
                      </button>
                      <span className="text-xs shrink-0">{bytes(f.size)}</span>
                      <button
                        aria-label={tx('Download ', '下载 ') + f.path}
                        className={button}
                        disabled={busy}
                        onClick={() =>
                          perform(async () => {
                            const r = await client.asset<Link>('download', {
                              id: detail.id,
                              version: detail.version,
                              path: f.path,
                            });
                            const a = document.createElement('a');
                            a.download = f.path.split('/').pop()!;
                            a.href = r.files[0]!.url;
                            a.click();
                          })
                        }
                      >
                        <Download size={14} />
                      </button>
                    </div>
                  ))}
                </div>
                <details>
                  <summary>{tx('Metadata', '元数据')}</summary>
                  <pre className="overflow-auto text-xs max-h-48">
                    {JSON.stringify(detail, null, 2)}
                  </pre>
                </details>
              </div>
            </div>
          )}
        </section>
      )}
      <div className="flex gap-2 flex-wrap">
        <label className={field + ' flex gap-2 items-center flex-auto'}>
          <Search size={16} />
          <input
            className="bg-transparent outline-none w-full"
            type="search"
            placeholder={tx('Search assets, tags and styles', '搜索素材、标签和风格')}
            value={filters.query}
            onChange={(e) => change('query', e.target.value)}
          />
        </label>
        {(Object.keys(labels) as (keyof typeof labels)[]).map((k) => (
          <input
            key={k}
            className={field + ' w-28'}
            placeholder={labels[k]}
            value={filters[k]}
            onChange={(e) => change(k, e.target.value)}
          />
        ))}
        <select
          aria-label={tx('Status', '状态')}
          className={field}
          value={filters.status}
          onChange={(e) => change('status', e.target.value)}
        >
          <option value="">{tx('All states', '所有状态')}</option>
          <option value="draft">{tx('Drafts', '待审核')}</option>
          <option value="ready">{tx('Ready', '可用')}</option>
          <option value="deprecated">{tx('Deprecated', '已弃用')}</option>
        </select>
      </div>
      <div className="flex items-center gap-2">
        <span className="mr-auto text-slate-400">
          {loading ? '…' : result.total + ' ' + tx('assets', '项素材')}
        </span>
        {[-12, 12].map((n) => (
          <button
            key={n}
            aria-label={n < 0 ? 'Previous' : 'Next'}
            className={button}
            disabled={loading || filters.offset + n < 0 || filters.offset + n >= result.total}
            onClick={() => setFilters({ ...filters, offset: filters.offset + n })}
          >
            {n < 0 ? <ChevronLeft size={14} /> : <ChevronRight size={14} />}
          </button>
        ))}
      </div>
      {!loading && !result.total && (
        <div className="exorig-panel p-12 text-center text-slate-400">
          {tx(
            'No matching assets. Upload files or select a package folder.',
            '没有匹配的素材。可上传文件或选择整个素材目录。',
          )}
        </div>
      )}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
        {result.items.map((a) => (
          <button
            className="exorig-panel rounded-lg text-left overflow-hidden hover:ring-1 hover:ring-cyan-400"
            disabled={busy}
            key={a.id}
            onClick={() => perform(() => open(a.id, a.version))}
          >
            <div className="h-36 flex items-center justify-center bg-black/20">
              <Media client={client} item={a} path={a.preview ?? ''} small />
            </div>
            <div className="p-3 space-y-1">
              <div className="flex gap-2">
                <strong className="truncate mr-auto">{a.name}</strong>
                <span className="text-xs text-cyan-300">{state(a.status)}</span>
              </div>
              <p className="text-xs text-slate-400 truncate">
                {a.type} · v{a.version} · {bytes(a.bytes)} · {a.engines.join(', ')}
              </p>
              <p className="text-xs text-slate-400 truncate">
                {[a.collection, ...a.tags].filter(Boolean).join(' · ')}
              </p>
            </div>
          </button>
        ))}
      </div>
    </div>
  );
}
