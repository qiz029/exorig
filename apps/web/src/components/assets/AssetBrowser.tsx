import { useEffect, useRef, useState } from 'react';
import { LayoutGroup, motion } from 'motion/react';
import {
  ArrowUpRight,
  ChevronLeft,
  ChevronRight,
  Folder,
  Gamepad2,
  LayoutGrid,
  List,
  Loader2,
  PackageOpen,
  RotateCcw,
  Search,
  SearchX,
  SlidersHorizontal,
  Upload,
  X,
} from 'lucide-react';
import { assetBytes, type Item, type Client } from '../../api/assets';
import { useI18n } from '../../i18n/I18nContext';
import { EXORIG_EASE, EXORIG_PILL_SPRING, STAGGER_ITEM } from '../MotionPrimitives';
import { AssetMedia } from './AssetMedia';

const pageSize = 12;
const initialFilters = {
  query: '',
  type: '',
  engine: '',
  format: '',
  collection: '',
  status: '',
  offset: 0,
};
const filterKeys = ['type', 'engine', 'format', 'collection'] as const;
const states = ['', 'ready', 'draft', 'deprecated'] as const;
const quietButton =
  'inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg border border-white/10 bg-white/[.025] px-3 py-2 text-xs font-medium text-slate-300 transition hover:bg-white/[.07] hover:text-white disabled:cursor-default disabled:opacity-35';
const pressedButton =
  'relative inline-flex shrink-0 items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium whitespace-nowrap text-slate-400 transition-colors hover:text-white aria-pressed:text-white max-[360px]:px-1.5';

function useStateLabels() {
  const { tx } = useI18n();
  return {
    '': tx('All', '全部'),
    ready: tx('Ready', '可用'),
    draft: tx('Draft', '待审核'),
    deprecated: tx('Deprecated', '已弃用'),
  };
}

export function AssetStatus({ status }: { status: string }) {
  const labels = useStateLabels();
  const color =
    status === 'ready'
      ? 'border-emerald-300/20 text-emerald-300'
      : status === 'draft'
        ? 'border-amber-300/25 text-amber-200'
        : 'border-slate-400/25 text-slate-300';
  return (
    <span
      data-asset-status={status}
      className={
        'inline-flex w-max shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border bg-[#090d14]/90 px-2 py-1 text-[11px] font-medium leading-3 backdrop-blur-md ' +
        color
      }
    >
      <span className="size-1.5 shrink-0 rounded-full bg-current" />
      {labels[status as keyof typeof labels] ?? status}
    </span>
  );
}

interface AssetTileProps {
  item: Item;
  client: Client;
  list: boolean;
  busy: boolean;
  onOpen: (item: Item) => void;
}

export function AssetTile({ item, client, list, busy, onOpen }: AssetTileProps) {
  const { tx } = useI18n();
  const engines = item.engines.join(', ');
  const size = assetBytes(item.bytes);
  const thumbnail = <AssetMedia client={client} item={item} path={item.preview} thumbnail />;
  const type = (
    <span className="flex min-w-0 items-center gap-1.5 text-xs text-slate-400">
      <span className="truncate" title={item.type}>
        {item.type}
      </span>
      <span className="shrink-0 text-slate-600">·</span>
      <span className="shrink-0 font-mono">v{item.version}</span>
    </span>
  );
  const status = <AssetStatus status={item.status} />;
  return (
    <button
      type="button"
      data-asset={item.id}
      onClick={() => !busy && onOpen(item)}
      aria-disabled={busy}
      className={
        'asset-tile group relative w-full min-w-0 overflow-hidden text-left transition-colors focus-visible:outline-cyan-300 aria-disabled:cursor-wait ' +
        (list
          ? 'flex items-center gap-3 px-3 py-3 hover:bg-white/[.04] sm:gap-4 sm:px-4'
          : 'flex h-full flex-col rounded-xl border border-white/[.09] bg-[#0e1219] hover:border-cyan-300/40 hover:bg-[#111720]')
      }
    >
      {list ? (
        <>
          <span className="relative grid size-12 shrink-0 place-items-center overflow-hidden rounded-lg border border-white/[.08] bg-[#080b11] sm:h-14 sm:w-20">
            {thumbnail}
          </span>
          <span className="min-w-0 flex-1">
            <strong
              className="line-clamp-2 text-[13px] font-semibold leading-[19px] text-slate-100 [overflow-wrap:anywhere] group-hover:text-cyan-100"
              title={item.name}
            >
              {item.name}
            </strong>
            <span className="mt-1 block">{type}</span>
          </span>
          <span className="hidden w-[19%] min-w-0 space-y-1 text-xs md:block">
            <span className="block truncate text-slate-300" title={engines}>
              {engines || tx('Any engine', '不限引擎')}
            </span>
            {item.collection && (
              <span className="block truncate text-slate-400" title={item.collection}>
                {item.collection}
              </span>
            )}
          </span>
          <span className="hidden w-24 shrink-0 text-right font-mono text-[11px] tabular-nums text-slate-400 sm:inline">
            {size}
          </span>
          <span className="flex w-max shrink-0 flex-col items-end gap-1.5 sm:w-24">
            {status}
            <span className="font-mono text-[11px] text-slate-400 sm:hidden">{size}</span>
          </span>
          <ArrowUpRight
            size={14}
            className="hidden shrink-0 text-slate-500 group-hover:text-cyan-200 sm:block"
          />
        </>
      ) : (
        <>
          <span className="relative flex aspect-[1.95] max-h-48 min-h-32 w-full items-center justify-center overflow-hidden border-b border-white/[.065] bg-[#080b11]">
            {thumbnail}
            <span className="absolute top-2.5 right-2.5 flex">{status}</span>
          </span>
          <span className="flex w-full min-w-0 flex-1 flex-col gap-2 px-3.5 pt-3 pb-3.5">
            <strong
              className="line-clamp-2 min-h-10 text-sm font-semibold leading-5 text-slate-100 [overflow-wrap:anywhere] group-hover:text-cyan-100"
              title={item.name}
            >
              {item.name}
            </strong>
            <span className="flex min-w-0 items-center justify-between gap-2">
              {type}
              <span className="shrink-0 font-mono text-[11px] tabular-nums text-slate-400">
                {size}
              </span>
            </span>
            <span className="flex min-w-0 items-center gap-3 text-xs text-slate-300">
              <span className="flex min-w-0 items-center gap-1.5" title={engines}>
                <Gamepad2 size={14} className="shrink-0 text-slate-500" />
                <span className="truncate">{engines || tx('Any engine', '不限引擎')}</span>
              </span>
              {item.collection && (
                <span className="flex min-w-0 items-center gap-1.5" title={item.collection}>
                  <Folder size={13} className="shrink-0 text-slate-500" />
                  <span className="truncate">{item.collection}</span>
                </span>
              )}
            </span>
            {item.tags.length > 0 && (
              <span
                className="mt-auto flex min-w-0 items-center gap-1.5 overflow-hidden pt-1"
                title={item.tags.join(', ')}
              >
                {item.tags.slice(0, 3).map((tag, i) => (
                  <span
                    key={i}
                    className="min-w-0 truncate rounded-md bg-white/[.05] px-1.5 py-1 text-[11px] leading-3 text-slate-400"
                  >
                    {tag}
                  </span>
                ))}
                {item.tags.length > 3 && (
                  <span className="shrink-0 text-[10px] text-slate-400">
                    +{item.tags.length - 3}
                  </span>
                )}
              </span>
            )}
          </span>
        </>
      )}
    </button>
  );
}

interface Props {
  client: Client;
  refresh: number;
  busy: boolean;
  onOpen: (item: Item) => void;
  onUpload: () => void;
}
export function AssetBrowser({ client, refresh, busy, onOpen, onUpload }: Props) {
  const { tx, isZh } = useI18n();
  const labels = {
    type: tx('Type', '类型'),
    engine: tx('Engine', '引擎'),
    format: tx('Format', '格式'),
    collection: tx('Collection', '集合'),
  };
  const statusLabels = useStateLabels();
  const [filters, setFilters] = useState(initialFilters);
  const [expanded, setExpanded] = useState(false);
  const [list, setList] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [result, setResult] = useState<{ items: Item[]; total: number }>({ items: [], total: 0 });
  const root = useRef<HTMLElement>(null);
  const selected = filterKeys.filter((key) => filters[key]);
  const filtered = Boolean(filters.query || filters.status || selected.length);
  const page = Math.floor(filters.offset / pageSize) + 1;
  const pages = Math.ceil(result.total / pageSize);
  const change = (key: Exclude<keyof typeof filters, 'offset'>, value: string) =>
    setFilters((f) => ({ ...f, [key]: value, offset: 0 }));
  useEffect(() => {
    let live = true;
    setLoading(true);
    setError('');
    const timer = window.setTimeout(() => {
      client
        .asset<typeof result>('search', { ...filters, limit: pageSize })
        .then((data) => {
          if (!live) return;
          if (filters.offset && filters.offset >= data.total) {
            const offset = Math.max(0, Math.floor((data.total - 1) / pageSize) * pageSize);
            setFilters((f) => ({ ...f, offset }));
            return;
          }
          setResult(data);
        })
        .catch((e) => {
          if (live) setError(String(e));
        })
        .finally(() => {
          if (live) setLoading(false);
        });
    }, 180);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [client, filters, refresh]);

  const pagination = pages > 1 && (
    <div className="flex shrink-0 items-center gap-1.5">
      <button
        className={quietButton + ' size-7 !p-0'}
        aria-label={tx('Previous page', '上一页')}
        disabled={loading || page <= 1}
        onClick={() => go(page - 1)}
      >
        <ChevronLeft size={15} />
      </button>
      <span className="font-mono text-[11px] tabular-nums text-slate-400">
        {page} / {pages}
      </span>
      <button
        className={quietButton + ' size-7 !p-0'}
        aria-label={tx('Next page', '下一页')}
        disabled={loading || page >= pages}
        onClick={() => go(page + 1)}
      >
        <ChevronRight size={15} />
      </button>
    </div>
  );
  function go(next: number) {
    setFilters((f) => ({ ...f, offset: (next - 1) * pageSize }));
    if ((root.current?.getBoundingClientRect().top ?? 0) < 56)
      root.current?.scrollIntoView({ block: 'start' });
  }
  return (
    <section
      ref={root}
      aria-label={tx('Browse assets', '浏览素材')}
      className="scroll-mt-20 space-y-3"
    >
      <div className="flex min-w-0 items-stretch gap-2 sm:gap-3">
        <label className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg border border-white/[.11] bg-[#0c1017] px-3 transition focus-within:border-cyan-400/60 focus-within:ring-2 focus-within:ring-cyan-400/10">
          <Search size={16} className="shrink-0 text-slate-400" />
          <input
            type="search"
            aria-label={tx('Search assets', '搜索素材')}
            className="min-w-0 flex-1 bg-transparent py-2.5 text-[13px] text-white outline-none placeholder:text-slate-500"
            placeholder={tx('Search assets', '搜索素材')}
            title={tx('Search assets, tags and styles', '搜索素材、标签和风格')}
            value={filters.query}
            onChange={(e) => change('query', e.target.value)}
          />
        </label>
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls="asset-filters"
          aria-label={tx('Filters', '筛选')}
          className={quietButton + ' aria-expanded:border-cyan-400/30 aria-expanded:text-cyan-200'}
          onClick={() => setExpanded(!expanded)}
        >
          <SlidersHorizontal size={15} />
          <span className="hidden sm:block">{tx('Filters', '筛选')}</span>
          {!!selected.length && <span className="text-cyan-300">{selected.length}</span>}
        </button>
        <div
          className="flex shrink-0 items-center rounded-lg border border-white/10 bg-[#0c1017] p-1"
          role="group"
          aria-label={tx('Layout', '布局')}
        >
          {[false, true].map((asList) => {
            const Icon = asList ? List : LayoutGrid;
            const label = asList ? tx('List view', '列表视图') : tx('Grid view', '网格视图');
            return (
              <button
                type="button"
                key={label}
                onClick={() => setList(asList)}
                title={label}
                aria-label={label}
                aria-pressed={asList === list}
                className="relative flex h-full w-8 items-center justify-center rounded-md text-slate-500 transition hover:text-white aria-pressed:text-cyan-200"
              >
                {list === asList && (
                  <motion.span
                    layoutId="asset-layout"
                    transition={EXORIG_PILL_SPRING}
                    className="absolute inset-0 rounded-md bg-cyan-300/10"
                  />
                )}
                <Icon className="relative" size={16} />
              </button>
            );
          })}
        </div>
      </div>
      {expanded ? (
        <motion.div
          id="asset-filters"
          initial={{ opacity: 0, y: -4 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.16, ease: EXORIG_EASE }}
          className="exorig-panel grid grid-cols-2 gap-3 rounded-xl p-3 md:grid-cols-4"
        >
          {filterKeys.map((k) => (
            <label key={k} className="grid min-w-0 gap-1.5 text-xs text-slate-400">
              {labels[k]}
              <input
                className="min-w-0 rounded-md border border-white/10 bg-[#080c12] px-2.5 py-2 text-[13px] text-slate-100 outline-cyan-400 placeholder:text-slate-600"
                placeholder={labels[k]}
                value={filters[k]}
                onChange={(e) => change(k, e.target.value)}
              />
            </label>
          ))}
        </motion.div>
      ) : (
        !!selected.length && (
          <div className="flex flex-wrap gap-2">
            {selected.map((k) => (
              <button
                key={k}
                className="inline-flex max-w-full min-w-0 items-center gap-1 rounded-md border border-cyan-400/20 bg-cyan-400/5 px-2 py-1 text-xs text-cyan-200"
                onClick={() => change(k, '')}
              >
                <span className="truncate">
                  {labels[k]} · {filters[k]}
                </span>
                <X size={13} className="shrink-0" />
              </button>
            ))}
          </div>
        )
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <LayoutGroup key={isZh ? 'zh' : 'en'} id="asset-status">
          <div
            role="group"
            aria-label={tx('Status', '状态')}
            className="flex flex-wrap items-center gap-0.5"
          >
            {states.map((status) => (
              <button
                type="button"
                key={status}
                aria-pressed={filters.status === status}
                onClick={() => change('status', status)}
                className={pressedButton}
              >
                {status === filters.status && (
                  <motion.span
                    layoutId="asset-status-pill"
                    transition={EXORIG_PILL_SPRING}
                    className="absolute inset-0 rounded-md bg-white/[.085]"
                  />
                )}
                <span className="relative">{statusLabels[status]}</span>
              </button>
            ))}
          </div>
        </LayoutGroup>
        <div className="ml-auto flex min-h-7 flex-wrap items-center gap-2 text-xs text-slate-400 sm:gap-3">
          {filtered && (
            <button
              type="button"
              aria-label={tx('Reset', '重置')}
              className="inline-flex items-center gap-1 text-cyan-300 hover:text-cyan-100 max-sm:size-7 max-sm:justify-center"
              onClick={() => setFilters(initialFilters)}
            >
              <RotateCcw size={12} />
              <span className="hidden sm:block">{tx('Reset', '重置')}</span>
            </button>
          )}
          <span role="status" aria-live="polite">
            {loading ? (
              <Loader2 size={15} className="animate-spin" aria-label={tx('Loading', '加载中')} />
            ) : (
              !error &&
              (isZh
                ? result.total + ' 项素材'
                : result.total + (result.total === 1 ? ' asset' : ' assets'))
            )}
          </span>
          {!error && pages > 1 && <div className="hidden sm:block">{pagination}</div>}
        </div>
      </div>
      {error ? (
        <div
          role="alert"
          className="exorig-panel flex flex-wrap items-center gap-2 rounded-xl p-5 text-sm text-rose-300"
        >
          <span className="min-w-0 flex-1 break-words">{error}</span>
          <button onClick={() => setFilters({ ...filters })} className={quietButton}>
            {tx('Try again', '重试')}
          </button>
        </div>
      ) : loading && !result.items.length ? (
        <div className="asset-grid" aria-hidden="true">
          {[1, 2, 3, 4].map((n) => (
            <div key={n} className="h-64 animate-pulse rounded-xl bg-white/[.035]" />
          ))}
        </div>
      ) : !result.items.length ? (
        <div className="exorig-panel flex flex-col items-center gap-3 rounded-xl px-5 py-16 text-center">
          {filtered ? (
            <SearchX size={30} className="text-slate-500" />
          ) : (
            <PackageOpen size={34} className="text-cyan-300" />
          )}
          <h3 className="font-semibold text-white">
            {filtered
              ? tx('No matching assets', '没有匹配的素材')
              : tx('Your shared library is empty', '共享素材库还是空的')}
          </h3>
          <p className="max-w-md text-xs leading-5 text-slate-400">
            {filtered
              ? tx('Try another term or clear your filters.', '换个关键词，或清除筛选条件。')
              : tx(
                  'Add individual files or a package folder to reuse them across projects.',
                  '上传文件或整个素材文件夹，即可在各个项目中复用。',
                )}
          </p>
          <button
            type="button"
            className={quietButton}
            onClick={() => (filtered ? setFilters(initialFilters) : onUpload())}
          >
            {filtered ? <RotateCcw size={14} /> : <Upload size={14} />}
            {filtered
              ? tx('Clear search & filters', '清除搜索与筛选')
              : tx('Add first asset', '添加首个素材')}
          </button>
        </div>
      ) : (
        <>
          <div
            aria-busy={loading}
            className={
              (list
                ? 'exorig-panel divide-y divide-white/[.07] overflow-hidden rounded-xl'
                : 'asset-grid') + ' transition-opacity aria-busy:opacity-60'
            }
          >
            {result.items.map((item, i) => (
              <motion.div
                key={item.id}
                initial={{ opacity: 0 }}
                animate={list ? 'list' : 'grid'}
                variants={{
                  list: { opacity: [0, 1], x: [-5, 0] },
                  grid: { opacity: [0, 1], y: [5, 0] },
                }}
                transition={{
                  duration: 0.22,
                  delay: Math.min(i, 6) * STAGGER_ITEM,
                  ease: EXORIG_EASE,
                }}
                className="min-w-0"
              >
                <AssetTile
                  item={item}
                  client={client}
                  list={list}
                  busy={busy || loading}
                  onOpen={onOpen}
                />
              </motion.div>
            ))}
          </div>
          {pages > 1 && <div className="flex justify-end pt-1">{pagination}</div>}
        </>
      )}
    </section>
  );
}
