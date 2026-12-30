import { useState, useRef, type ReactNode } from 'react';
import { motion } from 'motion/react';
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  Eye,
  EyeOff,
  GripVertical,
  Plus,
  Search,
  Trash2,
} from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';
import type { ProjectShowcaseRecord, ShowcaseDesign, ShowcaseSection } from '../../types/exorig';
import { ColorField, ImageChoice, FocusPicker } from './DesignFields';
import { EXORIG_EASE } from '../MotionPrimitives';
import {
  applyPreset,
  palettes,
  presets,
  sectionKeys,
  sectionNames,
  selectableArtworks,
  type Preset,
} from './design';

interface Props {
  design: ShowcaseDesign;
  change: (patch: Partial<ShowcaseDesign>) => void;
}
interface CollectionProps extends Props {
  projects: ProjectShowcaseRecord[];
}

function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  return (
    <div className="design-field">
      <div className="design-label">
        {label}
        {hint && <span>{hint}</span>}
      </div>
      {children}
    </div>
  );
}

function Choices<T extends string>({
  label,
  value,
  choices,
  onChoose,
}: {
  label: string;
  value: T;
  choices: readonly (readonly [T, string])[];
  onChoose: (key: T) => void;
}) {
  return (
    <Field label={label}>
      <div className="design-choices" role="group" aria-label={label}>
        {choices.map(([k, name]) => (
          <button
            type="button"
            key={k}
            aria-pressed={k === value}
            data-choice={k}
            onClick={() => onChoose(k)}
          >
            {name}
          </button>
        ))}
      </div>
    </Field>
  );
}

export function StyleControls({
  design: d,
  change,
  projects,
  hasBanner,
  hasCover,
  onProfile,
  onMedia,
}: CollectionProps & {
  hasBanner: boolean;
  hasCover: boolean;
  onProfile: () => void;
  onMedia: () => void;
}) {
  const { tx, isZh } = useI18n();
  const lang = isZh ? 1 : 0;
  return (
    <>
      <Field label={tx('Templates', '选择模板')} hint={tx('Keeps your copy', '保留自填内容')}>
        <div className="design-templates">
          {(Object.keys(presets) as Preset[]).map((k) => {
            const p = presets[k],
              scheme = palettes[p.palette];
            return (
              <button
                type="button"
                key={k}
                aria-pressed={
                  d.hero === p.hero && d.gallery === p.gallery && d.palette === p.palette
                }
                data-template={k}
                onClick={() => change(applyPreset(k, d))}
              >
                <span
                  className="design-sample"
                  style={{ background: scheme.bg, color: scheme.accent }}
                  aria-hidden="true"
                >
                  <i />
                  <i />
                  <i />
                  <i />
                  <i />
                </span>
                <span>{p.name[lang]}</span>
              </button>
            );
          })}
        </div>
      </Field>
      <Field
        label={tx('Palette', '整体配色')}
        hint={
          d.background_color || d.accent !== palettes[d.palette].accent
            ? tx('Custom', '自定义')
            : palettes[d.palette].name[lang]
        }
      >
        <div className="design-tones">
          {(Object.keys(palettes) as Array<keyof typeof palettes>).map((k) => {
            const p = palettes[k];
            return (
              <button
                type="button"
                key={k}
                title={p.name[lang]}
                aria-label={p.name[lang]}
                data-tone={k}
                aria-pressed={k === d.palette}
                style={{ background: p.bg, color: p.accent }}
                onClick={() =>
                  change({ palette: k, accent: p.accent, background_color: undefined })
                }
              >
                {k === d.palette && <Check size={15} strokeWidth={3} />}
                <i />
              </button>
            );
          })}
        </div>
      </Field>
      <div className="design-colors">
        <ColorField
          label={tx('Accent', '强调色')}
          value={d.accent}
          setColor={(accent) => change({ accent })}
          reset={
            d.accent !== palettes[d.palette].accent
              ? () => change({ accent: palettes[d.palette].accent })
              : undefined
          }
        />
        <ColorField
          label={tx('Background', '页面底色')}
          value={d.background_color ?? palettes[d.palette].bg}
          setColor={(background_color) => change({ background_color })}
          reset={d.background_color ? () => change({ background_color: undefined }) : undefined}
        />
      </div>
      <Choices
        label={tx('Heading font', '标题字体')}
        value={d.font}
        choices={[
          ['sans', tx('Modern', '现代')],
          ['serif', tx('Serif', '衬线')],
          ['mono', tx('Mono', '等宽')],
        ]}
        onChoose={(font) => change({ font })}
      />
      <Choices
        label={tx('Backdrop', '页面纹理')}
        value={d.texture}
        choices={[
          ['aurora', tx('Glow', '柔光')],
          ['grid', tx('Grid', '网格')],
          ['stars', tx('Stars', '星点')],
          ['plain', tx('Solid', '纯色')],
        ]}
        onChoose={(texture) => change({ texture })}
      />
      <Choices
        label={tx('Page background', '页面背景图')}
        value={d.wallpaper ?? 'off'}
        onChoose={(wallpaper) => change({ wallpaper })}
        choices={[
          ['off', tx('None', '无')],
          ['project', tx('Cover', '主推封面')],
          ['banner', tx('Banner', '主页横幅')],
          ['image', tx('Image', '选图')],
        ]}
      />
      {d.wallpaper === 'image' && (
        <ImageChoice
          label={tx('Background image', '背景图片')}
          projects={projects}
          value={d.wallpaper_image}
          onChange={(wallpaper_image) => change({ wallpaper_image })}
          onMedia={onMedia}
        />
      )}
      {d.wallpaper === 'banner' && !hasBanner && (
        <button type="button" className="design-minor" onClick={onProfile}>
          {tx('Add a banner in Profile', '去主页资料上传横幅')} →
        </button>
      )}
      {d.wallpaper === 'project' && !hasCover && (
        <small className="text-slate-400">
          {tx(
            'Add a public image to the featured project to use its cover.',
            '主推作品有公开图片后，就可以作为背景。',
          )}
        </small>
      )}
      <Choices
        label={tx('Corners', '卡片边角')}
        value={d.corners}
        choices={[
          ['sharp', tx('Square', '直角')],
          ['soft', tx('Soft', '小圆角')],
          ['round', tx('Round', '大圆角')],
        ]}
        onChoose={(corners) => change({ corners })}
      />
      <Choices
        label={tx('Motion', '页面动效')}
        value={d.motion}
        choices={[
          ['smooth', tx('Animated', '灵动')],
          ['quiet', tx('Still', '静态')],
        ]}
        onChoose={(motion) => change({ motion })}
      />
    </>
  );
}

export function ProjectChoice({
  value,
  options,
  label,
  onSelect,
  disabled,
}: {
  value: string;
  options: { id: string; name: string }[];
  label: string;
  onSelect: (id: string) => void;
  disabled?: boolean;
}) {
  const { tx } = useI18n();
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const filtered = options.filter((p) => p.name.toLowerCase().includes(query.trim().toLowerCase()));
  const current = options.find((p) => p.id === value);
  const close = () => {
    menu.current?.hidePopover();
    trigger.current?.focus({ preventScroll: true });
  };
  function toggle() {
    const el = menu.current,
      button = trigger.current;
    if (!el || !button) return;
    if (el.matches(':popover-open')) {
      close();
      return;
    }
    const rect = button.getBoundingClientRect();
    const width = Math.min(window.innerWidth - 24, Math.max(rect.width, 275));
    const bottom = innerHeight - rect.bottom - 10;
    const above = bottom < 260 && rect.top > bottom;
    Object.assign(el.style, {
      width: width + 'px',
      left: Math.max(12, Math.min(innerWidth - 12 - width, rect.left)) + 'px',
      top: above ? 'auto' : rect.bottom + 5 + 'px',
      bottom: above ? innerHeight - rect.top + 5 + 'px' : 'auto',
      maxHeight: Math.min(340, above ? rect.top - 10 : bottom) + 'px',
      transformOrigin: above ? 'bottom' : 'top',
    });
    setQuery('');
    el.showPopover();
    el.querySelector('input')?.focus({ preventScroll: true });
  }
  return (
    <>
      <button
        ref={trigger}
        type="button"
        aria-haspopup="dialog"
        aria-label={label + ' · ' + (current?.name ?? tx('No projects', '暂无项目'))}
        aria-expanded={open}
        onClick={toggle}
        disabled={disabled || options.length === 0}
        className="design-picker"
      >
        <span>{current?.name ?? tx('No projects', '暂无项目')}</span>
        <ChevronDown size={15} />
      </button>
      <div
        ref={menu}
        popover="auto"
        role="dialog"
        aria-label={label}
        className="project-popover design-menu"
        onToggle={(e) => setOpen(e.newState === 'open')}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            close();
            return;
          }
          const items = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('button'));
          const index = items.indexOf(document.activeElement as HTMLButtonElement);
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            const target = index + (e.key === 'ArrowDown' ? 1 : -1);
            if (target < 0) e.currentTarget.querySelector('input')?.focus();
            else items[Math.min(items.length - 1, target)]?.focus();
          } else if (e.key === 'Enter' && index === -1) {
            e.preventDefault();
            items[0]?.click();
          }
        }}
      >
        <label>
          <Search size={14} />
          <input
            value={query}
            placeholder={tx('Find a project', '搜索作品')}
            aria-label={tx('Find a project', '搜索作品')}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        <div>
          {filtered.map((p) => (
            <button
              type="button"
              key={p.id}
              aria-pressed={p.id === value}
              onClick={() => {
                close();
                onSelect(p.id);
              }}
            >
              <span>{p.name}</span>
              {p.id === value && <Check size={15} />}
            </button>
          ))}
          {!filtered.length && <p>{tx('No matches', '没有匹配的作品')}</p>}
        </div>
      </div>
    </>
  );
}

export function SpotlightControls({
  design: d,
  projects,
  change,
  hasBanner,
  onProfile,
  onMedia,
  image,
}: CollectionProps & {
  hasBanner: boolean;
  onProfile: () => void;
  onMedia: () => void;
  image?: string;
}) {
  const { tx } = useI18n();
  const selection = projects.find((p) => p.project_id === d.featured_project_id);
  const active = selection ?? projects[0];
  const enabled = d.sections.includes('spotlight');
  return (
    <>
      {!enabled && (
        <button
          type="button"
          className="design-minor"
          onClick={() => change({ sections: ['spotlight', ...d.sections] })}
        >
          <Plus size={15} />
          {tx('Show spotlight', '启用首屏主视觉')}
        </button>
      )}
      <Choices
        label={tx('Composition', '主视觉排版')}
        value={d.hero}
        onChoose={(hero) => change({ hero })}
        choices={[
          ['wide', tx('Poster', '海报')],
          ['split', tx('Split', '分栏')],
          ['center', tx('Centered', '居中')],
        ]}
      />
      <Field label={tx('Featured project', '主推作品')}>
        <ProjectChoice
          value={selection?.project_id ?? ''}
          label={tx('Featured project', '主推作品')}
          onSelect={(featured_project_id) => change({ featured_project_id })}
          options={[
            {
              id: '',
              name: tx('Automatic · first published project', '自动 · 排在最前的公开作品'),
            },
            ...projects.map((p) => ({ id: p.project_id, name: p.title })),
          ]}
        />
        {!active && (
          <small>
            {tx(
              'Your studio name and bio are used until you publish a project.',
              '还没有公开作品，首屏会展示工作室名称和简介。',
            )}
          </small>
        )}
      </Field>
      <Choices
        label={tx('Cover image', '封面来源')}
        value={d.backdrop}
        onChoose={(backdrop) => change({ backdrop })}
        choices={[
          ['project', tx('Project', '作品封面')],
          ['banner', tx('Banner', '主页横幅')],
          ['art', tx('Orbit', '星轨插画')],
          ['image', tx('Image', '选图')],
        ]}
      />
      {d.backdrop === 'image' && (
        <ImageChoice
          label={tx('Hero image', '首屏图片')}
          projects={projects}
          value={d.hero_image}
          onChange={(hero_image) => change({ hero_image })}
          onMedia={onMedia}
        />
      )}
      {d.backdrop !== 'art' && (
        <>
          {d.backdrop === 'banner' && !hasBanner && (
            <button type="button" onClick={onProfile} className="design-minor">
              {tx('Upload your banner in Profile', '去主页资料上传横幅')} →
            </button>
          )}
          {image && <FocusPicker src={image} x={d.focal_x ?? 50} y={d.focal_y} onMove={change} />}
          <Field label={tx('Horizontal focus', '图片左右位置')} hint={(d.focal_x ?? 50) + '%'}>
            <input
              aria-label={tx('Horizontal focus', '图片左右位置')}
              type="range"
              min="0"
              max="100"
              value={d.focal_x ?? 50}
              onChange={(e) => change({ focal_x: Number(e.target.value) })}
            />
          </Field>
          <Field label={tx('Image focal point', '图片上下位置')} hint={d.focal_y + '%'}>
            <input
              aria-label={tx('Image focal point', '图片上下位置')}
              type="range"
              min="0"
              max="100"
              value={d.focal_y}
              onChange={(e) => change({ focal_y: Number(e.target.value) })}
            />
          </Field>
        </>
      )}
      <label className="design-field">
        {tx('Kicker', '标题上方的小字')}
        <input
          maxLength={60}
          placeholder={tx('Automatic', '自动')}
          value={d.titles?.spotlight ?? ''}
          onChange={(e) => change({ titles: { ...d.titles, spotlight: e.target.value } })}
        />
      </label>
      <label className="design-field">
        {tx('Headline', '主标题')}
        <input
          maxLength={100}
          placeholder={active?.title || tx('Studio name', '工作室名称')}
          value={d.headline ?? ''}
          onChange={(e) => change({ headline: e.target.value })}
        />
      </label>
      <label className="design-field">
        {tx('Introduction', '介绍文案')}
        <textarea
          maxLength={380}
          placeholder={active?.tagline || tx('Use your bio', '默认使用主页简介')}
          rows={3}
          value={d.intro ?? ''}
          onChange={(e) => change({ intro: e.target.value })}
        />
      </label>
      <label className="design-field">
        {tx('Button label', '行动按钮文字')}
        <input
          maxLength={40}
          placeholder={active ? tx('Explore project', '探索作品') : tx('Automatic', '自动')}
          value={d.action_label ?? ''}
          onChange={(e) => change({ action_label: e.target.value })}
        />
      </label>
    </>
  );
}

export function move<T>(list: readonly T[], from: number, to: number): T[] {
  if (from < 0 || to < 0 || from >= list.length || to >= list.length || from === to)
    return [...list];
  const next = [...list];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item);
  return next;
}

function Reorder({
  items,
  onMove,
  onToggle,
}: {
  items: { id: string; title: string; hidden?: boolean }[];
  onMove: (from: number, to: number) => void;
  onToggle?: (id: string) => void;
}) {
  const { tx } = useI18n();
  const [from, setFrom] = useState<number>();
  const [over, setOver] = useState<number>();
  const visible = items.filter((item) => !item.hidden).length;
  const end = () => {
    setFrom(undefined);
    setOver(undefined);
  };
  return (
    <div className="design-order">
      {items.map((item, i) => {
        const title = item.title;
        const visibility = (item.hidden ? tx('Show ', '显示') : tx('Hide ', '隐藏')) + title;
        return (
          <motion.div
            key={item.id}
            layout="position"
            transition={{ duration: 0.21, ease: EXORIG_EASE }}
            data-drag={from === i ? 'from' : over === i ? 'to' : undefined}
            data-hidden={item.hidden}
            onDragOver={(e) => {
              if (from !== undefined && !item.hidden) {
                e.preventDefault();
                setOver(i);
              }
            }}
            onDrop={(e) => {
              if (from !== undefined && !item.hidden) {
                e.preventDefault();
                onMove(from, i);
              }
              end();
            }}
          >
            <span
              draggable={!item.hidden}
              onDragStart={(e) => {
                e.dataTransfer.setData('text/plain', item.id);
                e.dataTransfer.effectAllowed = 'move';
                setFrom(i);
              }}
              onDragEnd={end}
            >
              <GripVertical size={15} />
              <span title={title}>{title}</span>
            </span>
            {!item.hidden && (
              <>
                <button
                  type="button"
                  aria-label={tx('Move up ', '上移') + title}
                  disabled={i === 0}
                  onClick={() => onMove(i, i - 1)}
                >
                  <ArrowUp size={14} />
                </button>
                <button
                  type="button"
                  aria-label={tx('Move down ', '下移') + title}
                  disabled={i >= visible - 1}
                  onClick={() => onMove(i, i + 1)}
                >
                  <ArrowDown size={14} />
                </button>
              </>
            )}
            {onToggle && (
              <button
                type="button"
                aria-label={visibility}
                title={visibility}
                disabled={!item.hidden && visible === 1}
                onClick={() => onToggle(item.id)}
              >
                {item.hidden ? <EyeOff size={14} /> : <Eye size={14} />}
              </button>
            )}
          </motion.div>
        );
      })}
    </div>
  );
}

export function SectionControls({
  design: d,
  change,
  projects,
  onMedia,
}: CollectionProps & { onMedia: () => void }) {
  const { tx, isZh } = useI18n();
  const enabled = (k: ShowcaseSection) => d.sections.includes(k);
  const ids = projects.map((p) => p.project_id);
  const links = d.links ?? [];
  const setLink = (i: number, patch: Partial<(typeof links)[number]>) =>
    change({ links: links.map((l, idx) => (idx === i ? { ...l, ...patch } : l)) });
  const titleField = (key: ShowcaseSection) => (
    <label className="design-field" key={key}>
      {sectionNames[key][isZh ? 1 : 0]}
      {tx(' heading', '标题')}
      <input
        maxLength={60}
        value={d.titles?.[key] ?? ''}
        placeholder={sectionNames[key][isZh ? 1 : 0]}
        onChange={(e) => change({ titles: { ...d.titles, [key]: e.target.value } })}
      />
    </label>
  );
  return (
    <>
      <Field
        label={tx('Page sections', '区块顺序')}
        hint={tx('Drag or use arrows', '拖动或用箭头排序')}
      >
        <Reorder
          items={[...d.sections, ...sectionKeys.filter((k) => !enabled(k))].map((k) => ({
            id: k,
            title: sectionNames[k][isZh ? 1 : 0],
            hidden: !enabled(k),
          }))}
          onMove={(a, b) => change({ sections: move(d.sections, a, b) })}
          onToggle={(id) => {
            const k = id as ShowcaseSection;
            change({
              sections: enabled(k) ? d.sections.filter((x) => x !== k) : [...d.sections, k],
            });
          }}
        />
        <small>
          {tx(
            'Empty sections stay hidden. Hiding a section does not unpublish a project.',
            '空区块自动隐藏。隐藏作品集不会撤回已公开的项目。',
          )}
        </small>
      </Field>
      {enabled('projects') && (
        <>
          <Choices
            label={tx('Project layout', '作品排版')}
            value={d.gallery}
            choices={[
              ['grid', tx('Grid', '网格')],
              ['mosaic', tx('Mosaic', '错落')],
              ['list', tx('List', '列表')],
            ]}
            onChoose={(gallery) => change({ gallery })}
          />
          {titleField('projects')}
          {projects.length > 1 && (
            <Field label={tx('Project order', '作品顺序')}>
              <Reorder
                items={projects.slice(0, 200).map((p) => ({ id: p.project_id, title: p.title }))}
                onMove={(a, b) => change({ project_order: move(ids.slice(0, 200), a, b) })}
              />
              {!!d.project_order?.length && (
                <button
                  type="button"
                  className="design-minor"
                  onClick={() => change({ project_order: [] })}
                >
                  {tx('Restore newest first', '恢复最近更新优先')}
                </button>
              )}
            </Field>
          )}
        </>
      )}
      {enabled('artworks') && (
        <>
          {titleField('artworks')}
          <ArtworkControls design={d} change={change} projects={projects} onMedia={onMedia} />
        </>
      )}
      {enabled('updates') && titleField('updates')}
      {enabled('about') && (
        <>
          {titleField('about')}
          <label className="design-field">
            {tx('About text', '关于我们正文')}
            <textarea
              maxLength={2000}
              rows={4}
              value={d.about ?? ''}
              placeholder={tx('Use your bio', '默认使用主页简介')}
              onChange={(e) => change({ about: e.target.value })}
            />
          </label>
        </>
      )}
      {enabled('links') && (
        <>
          {titleField('links')}
          <Field label={tx('Links', '外部链接')} hint={links.length + ' / 6'}>
            {links.map((link, i) => (
              <div className="design-link" key={i}>
                <div>
                  <input
                    maxLength={48}
                    aria-label={tx('Link label ', '链接名称 ') + (i + 1)}
                    placeholder={tx('Link label', '链接名称')}
                    value={link.label}
                    onChange={(e) => setLink(i, { label: e.target.value })}
                  />
                  <button
                    type="button"
                    aria-label={tx('Remove link ', '移除链接 ') + (i + 1)}
                    onClick={() => change({ links: links.filter((_, idx) => idx !== i) })}
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
                <input
                  aria-label={tx('Link URL ', '链接地址 ') + (i + 1)}
                  maxLength={1024}
                  type="url"
                  placeholder="https://"
                  value={link.url}
                  onChange={(e) => setLink(i, { url: e.target.value })}
                />
              </div>
            ))}
            {links.length < 6 && (
              <button
                type="button"
                className="design-minor"
                onClick={() => change({ links: [...links, { label: '', url: '' }] })}
              >
                <Plus size={14} />
                {tx('Add link', '添加链接')}
              </button>
            )}
          </Field>
        </>
      )}
    </>
  );
}

function ArtworkControls({
  design,
  change,
  projects,
  onMedia,
}: CollectionProps & { onMedia: () => void }) {
  const { tx } = useI18n();
  const options = selectableArtworks(projects);
  const list = design.artwork_order ?? [];
  const selected = list.map(({ project_id, media_id }) =>
    options.find((a) => a.project_id === project_id && a.media_id === media_id),
  );
  return (
    <Field label={tx('Gallery images', '挑选画廊图片')} hint={list.length + ' / 12'}>
      <small>
        {tx(
          'Choose public images in display order. Click again to remove.',
          '从公开作品中按顺序挑选图片，再次点击可移除。',
        )}
      </small>
      {!!options.length && (
        <div className="design-gallery">
          {options.map((a) => {
            const index = selected.indexOf(a);
            return (
              <button
                type="button"
                key={a.project_id + '/' + a.media_id}
                title={a.label}
                aria-label={a.label}
                aria-pressed={index >= 0}
                disabled={index === -1 && list.length >= 12}
                onClick={() =>
                  change({
                    artwork_order:
                      index >= 0
                        ? list.filter((_, i) => i !== index)
                        : [...list, { project_id: a.project_id, media_id: a.media_id }],
                  })
                }
              >
                <img src={a.url} alt="" loading="lazy" />
                {index >= 0 && <span>{index + 1}</span>}
              </button>
            );
          })}
        </div>
      )}
      {selected.includes(undefined) && (
        <button
          type="button"
          className="design-minor"
          onClick={() => change({ artwork_order: list.filter((_, i) => !!selected[i]) })}
        >
          {tx('Remove unavailable images', '移除已失效的图片')}
        </button>
      )}
      {list.length > 1 && (
        <Reorder
          items={list.map(({ project_id, media_id }, i) => ({
            id: project_id + '/' + media_id,
            title: selected[i]?.label ?? tx('Unavailable', '不再公开'),
          }))}
          onMove={(a, b) => change({ artwork_order: move(list, a, b) })}
        />
      )}
      <button type="button" className="design-minor" onClick={onMedia}>
        <Plus size={14} />
        {tx('Manage project media', '管理作品媒体')}
      </button>
    </Field>
  );
}
