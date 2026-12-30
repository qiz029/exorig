import { useState } from 'react';
import { FilePlus2, FolderOpen, Plus, Upload } from 'lucide-react';
import { assetBytes, type Detail, type Guide, type Usage } from '../../api/assets';
import { useI18n } from '../../i18n/I18nContext';
import { button, field, primary } from './assetStyles';

const comma = (s: string) =>
  s
    .split(/[,，]/)
    .map((v) => v.trim())
    .filter(Boolean);
const label = 'grid min-w-0 gap-1.5 text-xs font-medium text-slate-300';
const columns = 'grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-2';

export interface UploadDraft {
  fields: Record<string, string>;
  files: File[];
}
export const emptyDraft: UploadDraft = { fields: {}, files: [] };

export function AssetUpload({
  detail,
  busy,
  draft,
  onDraft,
  onDiscard,
  onSave,
}: {
  detail?: Detail;
  busy: boolean;
  draft: UploadDraft;
  onDraft: (d: UploadDraft) => void;
  onDiscard: () => void;
  onSave: (files: File[], data: object) => void;
}) {
  const { tx } = useI18n();
  const [version, setVersion] = useState<UploadDraft>(() =>
    detail
      ? {
          fields: {
            name: detail.name,
            type: detail.type,
            engines: detail.engines.join(', '),
            collection: detail.collection,
            tags: detail.tags.join(', '),
            license: detail.license,
            description: detail.description,
          },
          files: [],
        }
      : emptyDraft,
  );
  const { files, fields } = detail ? version : draft;
  const update = detail ? setVersion : onDraft;
  const controls = [
    ['name', tx('Name', '名称'), tx('Asset name', '素材名称')],
    ['type', tx('Type', '类型'), tx('Free text, e.g. sound-bank', '自定义类型，如 sound-bank')],
    ['collection', tx('Collection', '集合'), tx('Collection name', '集合名称')],
    ['engines', tx('Engines', '适用引擎'), tx('Comma separated', '多个引擎用逗号分隔')],
    ['tags', tx('Tags', '标签'), tx('Comma separated', '多个标签用逗号分隔')],
    ['license', tx('License', '许可'), tx('License or source', '许可协议或来源')],
  ];
  const change = (key: string, value: string) =>
    update({ files, fields: { ...fields, [key]: value } });
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        onSave(files, {
          ...fields,
          tags: comma(fields.tags ?? ''),
          engines: comma(fields.engines ?? ''),
          ...(detail ? { id: detail.id, version: detail.version } : {}),
        });
      }}
    >
      <fieldset disabled={busy} className="min-w-0 space-y-5">
        <div className="space-y-3 rounded-xl border border-dashed border-cyan-300/25 bg-cyan-400/[.035] p-4">
          <div className="flex flex-wrap gap-2">
            {[false, true].map((folder) => {
              const Icon = folder ? FolderOpen : FilePlus2;
              return (
                <label
                  key={String(folder)}
                  className={
                    button + ' cursor-pointer focus-within:ring-2 focus-within:ring-cyan-300'
                  }
                >
                  <Icon size={15} className="text-cyan-300" />
                  {folder ? tx('Choose folder', '选择文件夹') : tx('Choose files', '选择文件')}
                  <input
                    type="file"
                    multiple
                    className="sr-only"
                    ref={(el) => {
                      if (folder) el?.setAttribute('webkitdirectory', '');
                    }}
                    onChange={(e) => {
                      const chosen = Array.from(e.target.files ?? []);
                      if (chosen.length) update({ fields, files: chosen });
                      e.target.value = '';
                    }}
                  />
                </label>
              );
            })}
          </div>
          <p className="text-xs leading-5 text-slate-400">
            {tx(
              'Folders keep their relative paths. For files over 256 MiB, use exorig asset upload.',
              '选择文件夹会保留相对路径。单个文件超过 256 MiB 时请使用 exorig asset upload。',
            )}
          </p>
          {!!files.length && (
            <details className="text-xs">
              <summary className="cursor-pointer text-cyan-200">
                {files.length} {tx('files', '个文件')} ·{' '}
                {assetBytes(files.reduce((n, f) => n + f.size, 0))}
              </summary>
              <ul className="mt-2 max-h-36 space-y-1 overflow-y-auto text-slate-400">
                {files.map((f, i) => (
                  <li key={i} className="break-all">
                    {f.webkitRelativePath || f.name}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
        <div className={columns}>
          {controls.map(([key, title, placeholder], i) => (
            <label key={key} className={label}>
              <span>
                {title}
                {i < 2 && <span className="text-cyan-300"> *</span>}
              </span>
              <input
                className={field}
                name={key}
                placeholder={placeholder}
                value={fields[key] ?? ''}
                onChange={(e) => change(key, e.target.value)}
                required={i < 2}
              />
            </label>
          ))}
        </div>
        <label className={label}>
          {tx('Description', '素材描述')}
          <textarea
            className={field}
            rows={3}
            name="description"
            value={fields.description ?? ''}
            onChange={(e) => change('description', e.target.value)}
          />
        </label>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <button className={primary} disabled={busy || !files.length}>
            <Upload size={15} />
            {busy ? tx('Saving…', '正在保存…') : tx('Save draft', '保存草稿')}
          </button>
          {!detail && (files.length > 0 || Object.values(fields).some(Boolean)) && (
            <button
              type="button"
              className="text-xs text-slate-400 hover:text-white"
              onClick={onDiscard}
            >
              {tx('Clear form', '清空表单')}
            </button>
          )}
        </div>
      </fieldset>
    </form>
  );
}

export function CollectionEditor({
  guides,
  busy,
  onSave,
}: {
  guides: Guide[];
  busy: boolean;
  onSave: (data: object) => void;
}) {
  const { tx } = useI18n();
  const [guide, setGuide] = useState<Guide>();
  return (
    <div className="space-y-5">
      <div className="flex max-h-36 flex-wrap gap-2 overflow-y-auto">
        {guides.map((g) => (
          <button
            key={g.name}
            disabled={busy}
            className={
              button + ' max-w-full aria-pressed:border-cyan-400/30 aria-pressed:text-cyan-200'
            }
            aria-pressed={guide === g}
            onClick={() => setGuide(g)}
          >
            <span className="truncate">{g.name}</span>
          </button>
        ))}
        <button
          className={button + ' aria-pressed:border-cyan-400/30 aria-pressed:text-cyan-200'}
          disabled={busy}
          aria-pressed={!guide}
          onClick={() => setGuide(undefined)}
        >
          <Plus size={14} />
          {tx('New collection', '新建集合')}
        </button>
      </div>
      <form
        key={guide?.name ?? ''}
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          const d = new FormData(e.currentTarget);
          onSave({
            ...guide,
            name: d.get('name'),
            guide: d.get('guide'),
            goals: comma(String(d.get('goals'))),
            references: comma(String(d.get('references'))),
          });
        }}
      >
        <label className={label}>
          {tx('Collection name', '集合名称')}
          <input required className={field} name="name" defaultValue={guide?.name} />
        </label>
        <label className={label}>
          {tx('Style and technical constraints', '风格与技术约束')}
          <textarea className={field} rows={5} name="guide" defaultValue={guide?.guide} />
        </label>
        <label className={label}>
          {tx('Production goals, comma separated', '生产目标，逗号分隔')}
          <input className={field} name="goals" defaultValue={guide?.goals.join(', ')} />
        </label>
        <label className={label}>
          {tx('Reference IDs, comma separated', '参考素材 ID，逗号分隔')}
          <input className={field} name="references" defaultValue={guide?.references.join(', ')} />
        </label>
        <button className={primary} disabled={busy}>
          {tx('Save guide', '保存指南')}
        </button>
      </form>
    </div>
  );
}

export function LimitEditor({
  usage,
  busy,
  onSave,
}: {
  usage: Usage;
  busy: boolean;
  onSave: (policy: Usage['policy']) => void;
}) {
  const { tx } = useI18n();
  const p = usage.policy;
  return (
    <form
      className="space-y-5"
      onSubmit={(e) => {
        e.preventDefault();
        const d = new FormData(e.currentTarget);
        onSave({
          quota_bytes: Math.round(Number(d.get('storage')) * 1024 ** 3),
          daily_versions: Number(d.get('daily_versions')),
          daily_budget_cents: Math.round(Number(d.get('budget')) * 100),
          require_claim: d.has('require_claim'),
          require_qa: d.has('require_qa'),
        });
      }}
    >
      <div className="space-y-2 rounded-xl border border-white/10 bg-white/[.025] p-4 text-xs">
        <div className="flex flex-wrap justify-between gap-2 text-slate-400">
          {tx('Storage used', '已用存储')}
          <span className="font-mono text-slate-200">
            {assetBytes(usage.usage.bytes)} / {assetBytes(p.quota_bytes)}
          </span>
        </div>
        <div className="flex flex-wrap justify-between gap-2 text-slate-400">
          {tx('Worker versions today', '今日 Worker 发布版本')}
          <span className="font-mono text-slate-200">
            {usage.usage.today} / {p.daily_versions}
          </span>
        </div>
        <div className="flex flex-wrap justify-between gap-2 text-slate-400">
          {tx('Reserved today', '今日已预留')}
          <span className="font-mono text-slate-200">
            ${(usage.usage.reserved_cents / 100).toFixed(2)}
          </span>
        </div>
      </div>
      <div className={columns}>
        <label className={label}>
          {tx('Storage limit (GiB)', '存储上限（GiB）')}
          <input
            type="number"
            name="storage"
            min={0}
            step="any"
            className={field}
            required
            defaultValue={p.quota_bytes / 1024 ** 3}
          />
        </label>
        <label className={label}>
          {tx('Worker versions per day', '每日 Worker 发布版本数')}
          <input
            type="number"
            min={0}
            name="daily_versions"
            className={field}
            required
            defaultValue={p.daily_versions}
          />
        </label>
      </div>
      <label className={label}>
        {tx(
          'Daily estimated cost limit (USD, 0 = unlimited)',
          '每日预估费用上限（美元，0 表示不限）',
        )}
        <input
          type="number"
          name="budget"
          step="0.01"
          min={0}
          className={field}
          required
          defaultValue={p.daily_budget_cents / 100}
        />
      </label>
      <div className="grid gap-3 text-[13px] text-slate-300">
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            className="size-4 accent-cyan-300"
            name="require_claim"
            defaultChecked={p.require_claim}
          />
          {tx('Require a worker claim', '要求 Worker 先认领任务')}
        </label>
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            className="size-4 accent-cyan-300"
            name="require_qa"
            defaultChecked={p.require_qa}
          />
          {tx('Require QA pass', '要求 QA 通过')}
        </label>
      </div>
      <button className={primary} disabled={busy}>
        {tx('Save limits', '保存额度')}
      </button>
    </form>
  );
}
