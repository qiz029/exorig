import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { motion } from 'motion/react';
import {
  Check,
  Expand,
  Layers3,
  LayoutTemplate,
  Loader2,
  Monitor,
  Palette,
  Redo2,
  Rocket,
  Save,
  Smartphone,
  Undo2,
  X,
} from 'lucide-react';
import type {
  PublicSiteResponse,
  ShowcaseDesign,
  ShowcaseDesignChange,
  ShowcaseDesignState,
  ShowcaseOverviewResponse,
} from '../../types/exorig';
import { useI18n } from '../../i18n/I18nContext';
import {
  currentDesign,
  heroImage,
  previewSite,
  publishedProjects,
  reapplyEdits,
  safeUrl,
} from './design';
import { ShowcaseHome } from './ShowcaseHome';
import { StyleControls, SectionControls, SpotlightControls } from './EditorControls';
import { EXORIG_PILL_SPRING } from '../MotionPrimitives';
import './editor.css';

interface Props {
  overview: ShowcaseOverviewResponse;
  active: boolean;
  onProfile: () => void;
  onMedia: () => void;
  session?: DesignSession;
  onCommit?: (change: ShowcaseDesignChange) => Promise<ShowcaseDesignState>;
  onSaved: (state: ShowcaseDesignState) => void;
}

function Modal({
  label,
  onClose,
  children,
  large = false,
}: {
  label: string;
  onClose: () => void;
  children: ReactNode;
  large?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const { tx } = useI18n();
  useLayoutEffect(() => {
    const dialog = ref.current!;
    const prev = document.body.style.overflow;
    dialog.showModal();
    document.body.style.overflow = 'hidden';
    return () => {
      dialog.close();
      document.body.style.overflow = prev;
    };
  }, []);
  return (
    <dialog
      ref={ref}
      className={'design-dialog' + (large ? ' is-large' : '')}
      aria-label={label}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.currentTarget === e.target) onClose();
      }}
      onKeyDown={(e) => {
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
          e.preventDefault();
          e.stopPropagation();
        }
      }}
    >
      <div>
        <header>
          <strong>{label}</strong>
          <button
            type="button"
            className="design-icon"
            onClick={onClose}
            aria-label={tx('Close', '关闭')}
          >
            <X size={18} />
          </button>
        </header>
        {children}
      </div>
    </dialog>
  );
}

function Canvas({
  site,
  large = false,
  onExpand,
  phone,
  setPhone,
}: {
  site: PublicSiteResponse;
  large?: boolean;
  onExpand?: () => void;
  phone: boolean;
  setPhone: (v: boolean) => void;
}) {
  const { tx } = useI18n();
  const host = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);

  useLayoutEffect(() => {
    const el = host.current!;
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const zoom = width ? Math.min(1, width / (phone ? 390 : 920)) : 1;
  return (
    <div className="design-preview" data-device={phone ? 'phone' : 'desktop'}>
      <div className="design-browser-bar">
        <div className="design-address">
          <i />
          {site.profile.handle}.exorig.dev
        </div>
        <div className="design-tools">
          {([false, true] as const).map((narrow) => {
            const label = narrow
              ? tx('Mobile preview', '手机预览')
              : tx('Desktop preview', '桌面预览');
            const Icon = narrow ? Smartphone : Monitor;
            return (
              <button
                type="button"
                key={String(narrow)}
                className="design-icon"
                title={label}
                aria-label={label}
                aria-pressed={phone === narrow}
                onClick={() => setPhone(narrow)}
              >
                <Icon size={15} />
              </button>
            );
          })}
          {!large && (
            <button
              type="button"
              className="design-icon"
              onClick={onExpand}
              title={tx('Expand preview', '放大预览')}
              aria-label={tx('Expand preview', '放大预览')}
            >
              <Expand size={15} />
            </button>
          )}
        </div>
      </div>
      <div className="design-stage" ref={host}>
        <div
          className="design-screen"
          style={{ zoom }}
          data-testid={large ? 'showcase-full-preview' : 'showcase-preview'}
        >
          <ShowcaseHome
            design={site.profile.design!}
            site={site}
            basePath={site.profile.public_url}
            preview
          />
        </div>
      </div>
    </div>
  );
}

type Command = ShowcaseDesignChange['action'];
type Tab = 'style' | 'spotlight' | 'sections';
interface History {
  past: ShowcaseDesign[];
  current: ShowcaseDesign;
  future: ShowcaseDesign[];
}

// Kept by the authenticated shell across tab changes. Never write private edits or signed URLs to disk.
export interface DesignSession {
  edits?: { history: History; base: number; baseline: ShowcaseDesign };
}

const initialHistory = (current: ShowcaseDesign): History => ({ past: [], current, future: [] });
export function DesignEditor({
  active,
  overview,
  onProfile,
  onMedia,
  session,
  onCommit,
  onSaved,
}: Props) {
  const { tx } = useI18n();
  const state = overview.profile.design_state;
  const revision = state?.revision ?? 0;
  const initial = currentDesign(state, overview.profile.accent_color);
  const [history, setHistory] = useState(() => session?.edits?.history ?? initialHistory(initial));
  const [baseline, setBaseline] = useState(() => session?.edits?.baseline ?? initial);
  const lastEdit = useRef({ key: '', at: 0 });
  const [base, setBase] = useState(() => session?.edits?.base ?? revision);
  const [tab, setTab] = useState<Tab>('style');
  const [phone, setPhone] = useState(
    () => typeof window !== 'undefined' && window.innerWidth < 680,
  );
  const [expanded, setExpanded] = useState(false);
  const [confirm, setConfirm] = useState<Command>();
  const [pending, setPending] = useState<Command>();
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const controls = useRef<HTMLDivElement>(null);
  const d = history.current;
  const site = useMemo(() => previewSite(overview, d), [overview, d]);
  const projects = useMemo(
    () => publishedProjects(overview.projects, d.project_order),
    [overview.projects, d.project_order],
  );
  const featured =
    (d.sections.includes('spotlight') &&
      projects.find((p) => p.project_id === d.featured_project_id)) ||
    projects[0];
  const cover = site.projects.find((p) => p.slug === featured?.slug)?.cover_url;
  const dirty = JSON.stringify(d) !== JSON.stringify(baseline);
  const stale = base !== revision;
  const invalidLinks = d.links?.some((l) => !safeUrl(l.url.trim()) || !l.label.trim());
  const tabs = [
    ['style', tx('Style', '风格'), Palette],
    ['spotlight', tx('Hero', '主视觉'), LayoutTemplate],
    ['sections', tx('Sections', '区块'), Layers3],
  ] as const;
  const titles: Record<Command, string> = {
    draft: tx('Save draft', '保存草稿'),
    publish: tx('Publish design', '发布设计'),
    discard: tx('Discard draft', '放弃草稿'),
    classic: tx('Restore classic layout', '恢复经典布局'),
  };
  const help: Record<Command, string> = {
    draft: '',
    publish: tx(
      'Visitors will see this design immediately. Project and media visibility will stay the same.',
      '访客将立即看到这套设计。项目和媒体各自的公开状态保持不变。',
    ),
    discard: tx(
      'Remove the saved draft and your unsaved edits. Your published page will stay the same.',
      '删除这份草稿和未保存的编辑，线上展示页保持原样。',
    ),
    classic: tx(
      'Switch the public page back to the classic grid and clear this design and draft. Projects, posts and media will stay intact.',
      '公开页将恢复经典网格，并清除当前设计与草稿。项目、日志和媒体都会保留。',
    ),
  };
  useEffect(() => {
    if (session || !dirty) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = true;
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty, session]);

  useEffect(() => {
    if (session) session.edits = dirty ? { history, base, baseline } : undefined;
  }, [session, history, dirty, base, baseline]);
  useEffect(() => {
    if (stale && !dirty && !pending) accept(state);
  }, [stale, dirty, pending, state]);

  function change(patch: Partial<ShowcaseDesign>) {
    setMessage('');
    setError('');
    const key = Object.keys(patch).join(',');
    const now = Date.now();
    const group =
      lastEdit.current.key === key &&
      now - lastEdit.current.at < 650 &&
      [
        'headline',
        'intro',
        'action_label',
        'focal_x',
        'focal_y',
        'focal_x,focal_y',
        'titles',
        'about',
        'accent',
        'background_color',
      ].includes(key);
    lastEdit.current = { key, at: now };
    setHistory((h) => ({
      current: { ...h.current, ...patch },
      future: [],
      past: group && h.past.length ? h.past : [...h.past.slice(-39), h.current],
    }));
  }
  function step(forward: boolean) {
    setMessage('');
    setError('');
    lastEdit.current.at = 0;
    setHistory((h) =>
      forward
        ? { past: [...h.past, h.current], current: h.future[0], future: h.future.slice(1) }
        : {
            past: h.past.slice(0, -1),
            current: h.past[h.past.length - 1],
            future: [h.current, ...h.future],
          },
    );
  }
  function accept(newState?: ShowcaseDesignState) {
    const next = currentDesign(newState, overview.profile.accent_color);
    setHistory(initialHistory(next));
    setBaseline(next);
    if (session && session.edits?.history === history) session.edits = undefined;
    setBase(newState?.revision ?? 0);
    lastEdit.current.at = 0;
    setError('');
    setMessage('');
  }
  function combine() {
    const merged = reapplyEdits(baseline, d, initial);
    accept(state);
    setHistory({ past: [initial], current: merged, future: [] });
  }
  async function send(action: Command) {
    if (pending || !onCommit) return;
    setConfirm(undefined);
    setPending(action);
    setError('');
    setMessage('');
    try {
      const result = await onCommit(
        action === 'draft' || action === 'publish'
          ? { action, revision: base, design: d }
          : { action, revision: base },
      );
      onSaved(result);
      accept(result);
      setMessage(
        {
          publish: tx('Design published', '设计已发布'),
          draft: tx('Draft saved', '草稿已保存'),
          classic: tx('Classic layout restored', '已恢复经典布局'),
          discard: tx('Draft discarded', '已放弃草稿'),
        }[action],
      );
    } catch (e) {
      const status = (e as { status?: number }).status;
      setError(
        status === 409
          ? tx(
              'This page changed in another window. Refresh to load it. Your edits are still here.',
              '另一个窗口更新了设计。请先刷新，当前编辑仍保留在这里。',
            )
          : status === 400
            ? tx(
                'Check the fields and link addresses. Your edits have been kept.',
                '请检查填写的内容与链接地址。当前编辑已保留。',
              )
            : tx('Could not save the design. Please retry.', '设计未能保存，请重试。'),
      );
    } finally {
      setPending(undefined);
    }
  }
  const status =
    message ||
    (dirty
      ? tx('Unsaved changes', '有未保存的更改')
      : state?.draft
        ? tx('Private draft', '私有草稿')
        : state?.live
          ? tx('Published', '已发布')
          : tx('New design preview', '新设计预览'));
  const block = pending !== undefined || !onCommit || stale || invalidLinks;
  return (
    <div
      className="designer"
      hidden={!active}
      onKeyDown={(e) => {
        if (
          !active ||
          confirm ||
          expanded ||
          e.nativeEvent.isComposing ||
          !(e.metaKey || e.ctrlKey) ||
          e.altKey
        )
          return;
        const key = e.key.toLowerCase();
        if (key === 's') {
          e.preventDefault();
          if (!block) void send('draft');
        } else if (
          key === 'z' &&
          !pending &&
          !(e.target as HTMLElement).closest('input,textarea,[contenteditable]')
        ) {
          e.preventDefault();
          if (e.shiftKey ? history.future.length : history.past.length) step(e.shiftKey);
        }
      }}
    >
      <div className="designer-top">
        <div className="design-tools">
          <button
            type="button"
            className="design-icon"
            disabled={!!pending || !history.past.length}
            onClick={() => step(false)}
            title={tx('Undo', '撤销')}
            aria-label={tx('Undo', '撤销')}
          >
            <Undo2 size={15} />
          </button>
          <button
            type="button"
            className="design-icon"
            disabled={!!pending || !history.future.length}
            onClick={() => step(true)}
            title={tx('Redo', '重做')}
            aria-label={tx('Redo', '重做')}
          >
            <Redo2 size={15} />
          </button>
          <span role="status" className="designer-status" data-dirty={dirty}>
            {message && <Check size={14} />}
            {status}
          </span>
        </div>
        <div className="design-tools">
          <button
            type="button"
            aria-keyshortcuts="Meta+s Control+s"
            disabled={block}
            onClick={() => void send('draft')}
            className="design-button"
          >
            {pending === 'draft' ? (
              <Loader2 className="animate-spin" size={14} />
            ) : (
              <Save size={14} />
            )}
            {titles.draft}
          </button>
          <button
            type="button"
            disabled={block}
            onClick={() => setConfirm('publish')}
            className="design-button design-publish"
          >
            {pending === 'publish' ? (
              <Loader2 className="animate-spin" size={14} />
            ) : (
              <Rocket size={14} />
            )}
            {titles.publish}
          </button>
        </div>
      </div>
      {(error || invalidLinks || stale || !onCommit) && (
        <div className="design-feedback" role="alert">
          {stale ? (
            <div className="design-conflict">
              <p>
                {tx(
                  'A newer design is available. Merging keeps your edits where the same field or list changed. Review the result before saving.',
                  '已有更新版本。合并时，同一项或同一列表以你的修改为准。请先预览，再保存。',
                )}
              </p>
              <button type="button" onClick={combine}>
                {tx('Merge my edits', '合并我的修改')}
              </button>
              <button type="button" onClick={() => accept(state)}>
                {tx('Replace my local edits', '载入新版并放弃本地编辑')}
              </button>
            </div>
          ) : (
            error ||
            (invalidLinks
              ? tx(
                  'In Sections, complete the label and http(s) URL for each link.',
                  '请在「区块」补全每条外链的名称与 http(s) 网址。',
                )
              : tx(
                  'Preview only. Sign in to save or publish.',
                  '演示模式仅供预览，登录后可保存或发布。',
                ))
          )}
        </div>
      )}
      <div className="design-layout">
        <div className="design-sidebar">
          <div className="design-tabs">
            {tabs.map(([id, name, Icon]) => (
              <button
                type="button"
                key={id}
                aria-pressed={id === tab}
                onClick={() => {
                  setTab(id);
                  if (controls.current) controls.current.scrollTop = 0;
                }}
              >
                {tab === id && (
                  <motion.span layoutId="design-tab" transition={EXORIG_PILL_SPRING} />
                )}
                <Icon size={14} />
                <strong>{name}</strong>
              </button>
            ))}
          </div>
          <div className="design-scroller" ref={controls}>
            <fieldset disabled={!!pending} key={tab}>
              {tab === 'style' && (
                <StyleControls
                  design={d}
                  change={change}
                  projects={projects}
                  onProfile={onProfile}
                  onMedia={onMedia}
                  hasCover={!!cover}
                  hasBanner={!!overview.profile.banner_url}
                />
              )}
              {tab === 'spotlight' && (
                <SpotlightControls
                  design={d}
                  image={heroImage(d, site.profile, cover)}
                  onMedia={onMedia}
                  change={change}
                  projects={projects}
                  hasBanner={!!overview.profile.banner_url}
                  onProfile={onProfile}
                />
              )}
              {tab === 'sections' && (
                <SectionControls design={d} change={change} projects={projects} onMedia={onMedia} />
              )}
              <div className="design-reset">
                {dirty && (
                  <button type="button" onClick={() => accept(state)}>
                    {tx('Revert edits', '撤销所有更改')}
                  </button>
                )}
                {state?.draft && (
                  <button type="button" disabled={stale} onClick={() => setConfirm('discard')}>
                    {titles.discard}
                  </button>
                )}
                {state?.live && (
                  <button type="button" disabled={stale} onClick={() => setConfirm('classic')}>
                    {titles.classic}
                  </button>
                )}
              </div>
            </fieldset>
          </div>
        </div>
        {active && (
          <Canvas
            site={site}
            phone={phone}
            setPhone={setPhone}
            onExpand={() => setExpanded(true)}
          />
        )}
      </div>
      {expanded && (
        <Modal large label={tx('Site preview', '主页预览')} onClose={() => setExpanded(false)}>
          <Canvas site={site} phone={phone} setPhone={setPhone} large />
        </Modal>
      )}
      {confirm && (
        <Modal label={titles[confirm]} onClose={() => setConfirm(undefined)}>
          <div className="design-confirm">
            <p>{help[confirm]}</p>
            {confirm === 'publish' && <strong>{overview.public_url}</strong>}
            <div className="design-tools">
              <button type="button" className="design-button" onClick={() => setConfirm(undefined)}>
                {tx('Cancel', '取消')}
              </button>
              <button
                type="button"
                className="design-button design-publish"
                onClick={() => void send(confirm)}
              >
                {titles[confirm]}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
