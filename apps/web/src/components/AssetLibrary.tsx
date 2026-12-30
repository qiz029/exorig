import { useState, useEffect } from 'react';
import { AnimatePresence } from 'motion/react';
import { Boxes, FolderKanban, Gauge, HardDrive, Loader2, Upload } from 'lucide-react';
import { useI18n } from '../i18n/I18nContext';
import {
  assetBytes,
  upload,
  type Client,
  type Detail,
  type Guide,
  type Usage,
} from '../api/assets';
import { ScaleBar } from './MotionPrimitives';
import { AssetBrowser } from './assets/AssetBrowser';
import { AssetDrawer } from './assets/AssetDrawer';
import { AssetDetails } from './assets/AssetDetails';
import { AssetUpload, CollectionEditor, LimitEditor, emptyDraft } from './assets/AssetForms';
import { button, primary } from './assets/assetStyles';

type Panel = 'detail' | 'guide' | 'policy' | 'upload';

export function AssetLibrary({ client }: { client: Client | null }) {
  const { tx } = useI18n();
  const [usage, setUsage] = useState<Usage>();
  const [guides, setGuides] = useState<Guide[]>([]);
  const [detail, setDetail] = useState<Detail>();
  const [panel, setPanel] = useState<Panel>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [draft, setDraft] = useState(emptyDraft);
  const pending = draft.files.length > 0 || Object.values(draft.fields).some(Boolean);
  useEffect(() => {
    if (!client) return;
    let live = true;
    void Promise.allSettled([
      client.asset<Usage>('usage'),
      client.asset<{ collections: Guide[] }>('collections'),
    ]).then(([u, c]) => {
      if (!live) return;
      if (u.status === 'fulfilled') setUsage(u.value);
      if (c.status === 'fulfilled') setGuides(c.value.collections);
      if (u.status === 'rejected' || c.status === 'rejected')
        setError(
          String(u.status === 'rejected' ? u.reason : c.status === 'rejected' ? c.reason : ''),
        );
    });
    return () => {
      live = false;
    };
  }, [client, refresh]);

  if (!client)
    return (
      <div className="exorig-panel rounded-xl p-6">
        {tx('Sign in to access your private asset library.', '请登录访问租户私有素材库。')}
      </div>
    );

  async function perform(fn: () => Promise<void>) {
    if (busy) return;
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
  const open = async (id: string, version?: number) => {
    const asset = await client.asset<Detail>('get', { id, version });
    setDetail(asset);
    setPanel('detail');
  };
  function close() {
    setPanel(undefined);
    setDetail(undefined);
    setError('');
  }
  function show(next: Panel) {
    close();
    setPanel(next);
  }
  async function showSaved(id: string) {
    setRefresh((n) => n + 1);
    try {
      await open(id);
    } catch (e) {
      // The write already succeeded. Don't leave a stale form that can be submitted again.
      close();
      setError(
        tx('Saved, but could not load the new version. ', '已保存，暂时无法加载新版本。') +
          String(e),
      );
    }
  }
  function save(action: 'policy' | 'collections', data: object) {
    void perform(async () => {
      await client!.asset(action, data);
      setRefresh((n) => n + 1);
      close();
    });
  }
  const titles = {
    detail: tx('Asset details', '素材详情'),
    upload: detail ? tx('New version', '上传新版本') : tx('Upload assets', '上传素材'),
    guide: tx('Collections & style', '集合与风格'),
    policy: tx('Usage & limits', '用量与额度'),
  };
  const ratio = usage ? usage.usage.bytes / Math.max(1, usage.policy.quota_bytes) : 0;
  return (
    <div className="mx-auto max-w-[1600px] space-y-3 text-sm text-slate-200 sm:space-y-5 sm:px-2 sm:pt-2">
      <header className="space-y-3 sm:space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 sm:gap-4">
          <div className="flex min-w-0 items-center gap-2 sm:gap-3">
            <span className="grid shrink-0 place-items-center text-cyan-300 sm:size-10 sm:rounded-xl sm:border sm:border-cyan-300/15 sm:bg-cyan-400/[.07]">
              <Boxes className="size-4 sm:size-[22px]" strokeWidth={1.7} />
            </span>
            <div className="min-w-0">
              <h2 className="text-2xl font-semibold tracking-tight text-white max-sm:sr-only">
                {tx('Shared assets', '共享素材库')}
              </h2>
              <p className="text-xs leading-5 text-slate-400 sm:mt-0.5">
                {tx(
                  'Shared by all projects in this workspace.',
                  '此工作空间的所有项目共用一个素材库。',
                )}
              </p>
            </div>
          </div>
          <div className="flex w-full flex-wrap items-center gap-2 max-[360px]:gap-1.5 max-[360px]:[&>button]:px-2 sm:w-auto">
            <button type="button" className={button} disabled={busy} onClick={() => show('guide')}>
              <FolderKanban size={15} className="hidden text-slate-400 sm:block" />
              {tx('Collections', '集合与风格')}
            </button>
            <button
              type="button"
              className={button}
              disabled={busy || !usage}
              onClick={() => show('policy')}
            >
              <Gauge size={15} className="hidden text-slate-400 sm:block" />
              {tx('Limits', '额度')}
            </button>
            <button
              type="button"
              className={primary + ' ml-auto max-sm:px-2.5'}
              disabled={busy}
              onClick={() => show('upload')}
            >
              <Upload size={15} />
              {pending ? tx('Continue upload', '继续上传') : tx('Upload', '上传素材')}
            </button>
          </div>
        </div>
        {usage && (
          <div className="flex flex-wrap items-center gap-x-6 gap-y-2 border-b border-white/[.075] pb-3 text-xs text-slate-400 sm:pb-4">
            <button
              type="button"
              disabled={busy}
              onClick={() => show('policy')}
              className="flex min-w-0 flex-wrap items-center gap-2.5 text-left transition hover:text-slate-200 max-sm:w-full"
              aria-label={titles.policy}
            >
              <HardDrive size={14} />
              <span className="tabular-nums">
                <span className="font-medium text-slate-200">{assetBytes(usage.usage.bytes)}</span>{' '}
                / {assetBytes(usage.policy.quota_bytes)}
              </span>
              <ScaleBar
                ratio={ratio}
                trackClassName="h-1 min-w-10 flex-1 overflow-hidden rounded-full bg-white/10 sm:w-28 sm:flex-none"
                barClassName={ratio >= 0.9 ? 'bg-amber-400' : undefined}
              />
            </button>
            <span className="hidden sm:inline">
              {tx('Worker versions today', '今日 Worker 发布版本')}{' '}
              <span className="ml-1 tabular-nums text-slate-300">
                {usage.usage.today} / {usage.policy.daily_versions}
              </span>
            </span>
            <span className="hidden sm:inline">
              {tx('Reserved today', '今日已预留')}{' '}
              <span className="ml-1 tabular-nums text-slate-300">
                ${(usage.usage.reserved_cents / 100).toFixed(2)}
              </span>
            </span>
          </div>
        )}
      </header>
      {error && !panel && (
        <p
          role="alert"
          className="break-words rounded-lg border border-rose-400/20 bg-rose-400/5 px-3 py-2 text-xs text-rose-200"
        >
          {error}
        </p>
      )}
      {busy && !panel && (
        <div
          role="status"
          className="fixed right-5 bottom-6 z-40 flex items-center gap-2 rounded-lg border border-white/10 bg-[#101722] px-3 py-2 text-xs text-cyan-200"
        >
          <Loader2 size={15} className="animate-spin" />
          {tx('Loading asset…', '正在加载素材…')}
        </div>
      )}
      <AssetBrowser
        client={client}
        refresh={refresh}
        busy={busy}
        onUpload={() => show('upload')}
        onOpen={(item) => void perform(() => open(item.id, item.version))}
      />
      <AnimatePresence>
        {panel && (
          <AssetDrawer
            key="asset-drawer"
            title={titles[panel]}
            version={detail?.version}
            error={error}
            busy={busy}
            onClose={close}
          >
            {panel === 'upload' && (
              <AssetUpload
                detail={detail}
                busy={busy}
                draft={draft}
                onDraft={setDraft}
                onDiscard={() => setDraft(emptyDraft)}
                onSave={(files, data) =>
                  void perform(async () => {
                    const item = await upload(client, files, data);
                    if (!detail) setDraft(emptyDraft);
                    await showSaved(item.id);
                  })
                }
              />
            )}
            {panel === 'guide' && (
              <CollectionEditor
                guides={guides}
                busy={busy}
                onSave={(data) => save('collections', data)}
              />
            )}
            {panel === 'policy' && usage && (
              <LimitEditor usage={usage} busy={busy} onSave={(data) => save('policy', data)} />
            )}
            {panel === 'detail' && detail && (
              <AssetDetails
                key={detail.id + '-' + detail.version}
                client={client}
                detail={detail}
                busy={busy}
                perform={perform}
                onVersion={(version) => void perform(() => open(detail.id, version))}
                onUpload={() => setPanel('upload')}
                onStatus={(status) =>
                  void perform(async () => {
                    await client.asset('update', {
                      id: detail.id,
                      version: detail.version,
                      status,
                    });
                    await showSaved(detail.id);
                  })
                }
              />
            )}
          </AssetDrawer>
        )}
      </AnimatePresence>
    </div>
  );
}
