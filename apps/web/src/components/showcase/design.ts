import type { CSSProperties } from 'react';
import type {
  ProjectShowcaseRecord,
  PublicDesign,
  PublicProjectCard,
  PublicSiteResponse,
  ShowcaseDesign,
  ShowcaseDesignState,
  ShowcaseImageRef,
  ShowcaseOverviewResponse,
  ShowcaseSection,
} from '../../types/exorig';

export const palettes = {
  midnight: { bg: '#080d15', panel: '#101a25', accent: '#65ece1', name: ['Midnight', '深海'] },
  paper: { bg: '#f5f2ea', panel: '#fffdf8', accent: '#b34022', name: ['Parchment', '暖纸'] },
  plum: { bg: '#150f20', panel: '#231831', accent: '#e1b1ff', name: ['Wisteria', '紫藤'] },
  forest: { bg: '#081912', panel: '#10281e', accent: '#c9f784', name: ['Forest', '森野'] },
  ember: { bg: '#1a1010', panel: '#2b1917', accent: '#ffab72', name: ['Ember', '余烬'] },
  ocean: { bg: '#eaf2f9', panel: '#f9fdff', accent: '#2853c2', name: ['Glacier', '冰川'] },
} as const;

export const sectionKeys: ShowcaseSection[] = [
  'spotlight',
  'projects',
  'artworks',
  'updates',
  'about',
  'links',
];
export const sectionNames = {
  spotlight: ['Spotlight', '首屏主视觉'],
  projects: ['Projects', '作品集'],
  artworks: ['Gallery', '画廊'],
  updates: ['Devlog', '开发日志'],
  about: ['About', '关于我们'],
  links: ['Links', '外部链接'],
} as const;

export const presets = {
  cinema: {
    name: ['Premiere', '首映'],
    palette: 'midnight',
    font: 'sans',
    hero: 'wide',
    backdrop: 'project',
    texture: 'aurora',
    gallery: 'grid',
    corners: 'soft',
    sections: sectionKeys,
  },
  gallery: {
    name: ['Atelier', '画室'],
    palette: 'paper',
    font: 'serif',
    hero: 'split',
    backdrop: 'project',
    texture: 'plain',
    gallery: 'mosaic',
    corners: 'sharp',
    sections: ['spotlight', 'artworks', 'about', 'projects', 'updates', 'links'],
  },
  journal: {
    name: ['Journal', '手记'],
    palette: 'forest',
    font: 'mono',
    hero: 'center',
    backdrop: 'art',
    texture: 'grid',
    gallery: 'list',
    corners: 'round',
    sections: ['updates', 'spotlight', 'projects', 'artworks', 'about', 'links'],
  },
} as const;
export type Preset = keyof typeof presets;

export function applyPreset(key: Preset, existing?: ShowcaseDesign): ShowcaseDesign {
  const { name: _name, sections, ...style } = presets[key];
  return {
    version: 1,
    focal_x: 50,
    focal_y: 50,
    wallpaper: 'off',
    motion: 'smooth',
    ...existing,
    ...style,
    accent: palettes[style.palette].accent,
    background_color: undefined,
    ...(existing?.backdrop === 'image' ? { backdrop: existing.backdrop } : {}),
    // A template change must never reveal text that the owner deliberately hid.
    sections: sections.filter((k) => !existing || existing.sections.includes(k)),
  };
}

export function currentDesign(state?: ShowcaseDesignState, accent?: string): ShowcaseDesign {
  if (state?.draft || state?.live) return (state.draft ?? state.live)!;
  const initial = applyPreset('cinema');
  if (accent && /^#[\da-f]{6}$/i.test(accent)) initial.accent = accent;
  return initial;
}

// Apply only fields edited in this tab. Order-sensitive lists stay together,
// while independent section headings can be reconciled individually.
export function reapplyEdits(
  base: ShowcaseDesign,
  local: ShowcaseDesign,
  latest: ShowcaseDesign,
): ShowcaseDesign {
  const next = { ...latest };
  for (const key of Object.keys({ ...base, ...local }) as (keyof ShowcaseDesign)[]) {
    if (key === 'titles') continue;
    if (JSON.stringify(local[key]) !== JSON.stringify(base[key]))
      Object.assign(next, { [key]: local[key] });
  }
  for (const key of sectionKeys) {
    if (local.titles?.[key] !== base.titles?.[key]) {
      next.titles = { ...next.titles, [key]: local.titles?.[key] };
    }
  }
  return next;
}

function luminance(hex: string) {
  const [r, g, b] = [1, 3, 5].map((pos) => {
    const v = parseInt(hex.slice(pos, pos + 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function mix(from: string, to: string, weight: number) {
  return (
    '#' +
    [1, 3, 5]
      .map((pos) => {
        const a = parseInt(from.slice(pos, pos + 2), 16),
          b = parseInt(to.slice(pos, pos + 2), 16);
        return Math.round(a + (b - a) * weight)
          .toString(16)
          .padStart(2, '0');
      })
      .join('')
  );
}

export function designStyle(d: PublicDesign) {
  const scheme = palettes[d.palette] ?? palettes.midnight;
  const custom =
    d.background_color && /^#[\da-f]{6}$/i.test(d.background_color)
      ? d.background_color
      : undefined;
  const bg = custom ?? scheme.bg;
  const light = luminance(bg) > 0.179;
  const panel = custom
    ? mix(bg, light ? '#ffffff' : luminance(bg) > 0.075 ? '#000000' : '#ffffff', 0.085)
    : scheme.panel;
  const ink = light ? '#000000' : '#ffffff';
  // Text and controls also sit on cards. Preserve the chosen fills and only
  // adjust text colors when they would disappear on the page or its panel.
  const levels = [bg, panel].map(luminance);
  function readable(color: string) {
    for (let step = 0; step < 10; step++) {
      const result = mix(color, ink, step / 10);
      const level = luminance(result);
      if (levels.every((b) => (Math.max(level, b) + 0.05) / (Math.min(level, b) + 0.05) >= 4.5))
        return result;
    }
    return ink;
  }
  const accent = /^#[\da-f]{6}$/i.test(d.accent) ? d.accent : scheme.accent;
  return {
    '--space-bg': bg,
    '--space-panel': panel,
    '--space-fg': readable(light ? '#1c2027' : '#f6f8fb'),
    '--space-muted': readable(light ? '#515963' : '#abb9c9'),
    '--space-accent': accent,
    '--space-on-accent': luminance(accent) > 0.179 ? '#000000' : '#ffffff',
    '--space-key': readable(accent),
    '--space-radius': { sharp: '0px', soft: '12px', round: '26px' }[d.corners],
    '--space-heading': {
      sans: '"Space Grotesk", Inter, "PingFang SC", system-ui, sans-serif',
      serif: 'Georgia, "Times New Roman", "Songti SC", "Noto Serif CJK SC", serif',
      mono: '"JetBrains Mono", ui-monospace, "SFMono-Regular", monospace',
    }[d.font],
    colorScheme: light ? 'light' : 'dark',
  } as CSSProperties;
}

export function safeUrl(input?: string) {
  if (!input || !/^https?:\/\//i.test(input)) return;
  try {
    const url = new URL(input);
    if (url.hostname && !url.username && !url.password) return url.href;
  } catch {
    return;
  }
}

export function publishedProjects(records: ProjectShowcaseRecord[], order: string[] = []) {
  const rank = new Map(order.map((id, idx) => [id, idx]));
  return records
    .filter((p) => p.published && p.slug)
    .sort(
      (a, b) =>
        (rank.get(a.project_id) ?? Infinity) - (rank.get(b.project_id) ?? Infinity) ||
        (b.updated_at ?? '').localeCompare(a.updated_at ?? ''),
    );
}

export function selectableArtworks(projects: ProjectShowcaseRecord[]) {
  return projects
    .filter((p) => p.published && p.slug)
    .flatMap((p) =>
      p.media
        .filter((m) => m.kind === 'image' && m.status !== 'draft' && m.url)
        .sort((a, b) => a.order - b.order)
        .map((m, i) => ({
          project_id: p.project_id,
          media_id: m.media_id,
          project_slug: p.slug,
          url: m.url!,
          title: m.title,
          caption: m.caption,
          label: m.title || p.title + ' · ' + (i + 1),
        })),
    );
}

// Project editors see unpublished media; the site preview must follow the same filtering as the public API.
export function previewSite(
  overview: ShowcaseOverviewResponse,
  d: ShowcaseDesign,
): PublicSiteResponse {
  const { handle, display_name, bio, website_url, avatar_url, banner_url } = overview.profile;
  const {
    featured_project_id,
    project_order,
    artwork_order,
    hero_image,
    wallpaper_image,
    ...design
  } = d;
  const projects = publishedProjects(overview.projects, project_order);
  const choices = selectableArtworks(projects);
  const findImage = (ref?: ShowcaseImageRef) =>
    ref && choices.find((a) => a.project_id === ref.project_id && a.media_id === ref.media_id);
  const hero_image_url =
    d.backdrop === 'image' && d.sections.includes('spotlight')
      ? findImage(hero_image)?.url
      : undefined;
  const wallpaper_image_url = d.wallpaper === 'image' ? findImage(wallpaper_image)?.url : undefined;
  const artworks = (artwork_order ?? []).flatMap((ref) => {
    const artwork = findImage(ref);
    if (!artwork) return [];
    const { project_slug, url, title, caption } = artwork;
    return [{ project_slug, url, title, caption }];
  });
  const cards = projects.map((p): PublicProjectCard => {
    const media = p.media.filter((m) => m.status !== 'draft').sort((a, b) => a.order - b.order);
    const images = media.filter((m) => m.kind === 'image');
    const releases = p.releases.filter((r) => r.status !== 'draft');
    return {
      slug: p.slug,
      title: p.title,
      tagline: p.tagline,
      tags: p.tags,
      cover_url: (images.find((m) => m.media_id === p.cover_media_id) ?? images[0])?.url,
      media_count: media.length,
      release_count: releases.length,
      latest_version: releases[0]?.version,
      platforms: Array.from(new Set(releases.map((r) => r.platform))),
    };
  });
  const updates = projects
    .flatMap((p) =>
      (p.posts ?? [])
        .filter((post) => post.status === 'published')
        .map((post) => ({
          project_slug: p.slug,
          post_slug: post.slug,
          title: post.title,
          date: post.published_at ?? post.created_at ?? '',
        })),
    )
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, 6);
  return {
    profile: {
      handle,
      display_name,
      bio,
      website_url,
      avatar_url,
      banner_url,
      hero_image_url,
      wallpaper_image_url,
      design,
      public_url: overview.public_url,
    },
    projects: cards,
    featured_slug: d.sections.includes('spotlight')
      ? projects.find((p) => p.project_id === featured_project_id)?.slug
      : undefined,
    updates: d.sections.includes('updates') ? updates : [],
    artworks: d.sections.includes('artworks') ? artworks : [],
  };
}

export function heroImage(
  design: PublicDesign,
  profile: PublicSiteResponse['profile'],
  cover?: string,
) {
  switch (design.backdrop) {
    case 'art':
      return undefined;
    case 'banner':
      return profile.banner_url;
    case 'image':
      return profile.hero_image_url;
    case 'project':
      return cover || profile.banner_url;
  }
}

export function wallpaperImage(
  design: PublicDesign,
  profile: PublicSiteResponse['profile'],
  cover?: string,
) {
  switch (design.wallpaper) {
    case 'image':
      return profile.wallpaper_image_url;
    case 'banner':
      return profile.banner_url;
    case 'project':
      return cover;
    default:
      return undefined;
  }
}

export function projectHref(basePath: string, slug: string, post?: string) {
  return (
    basePath.replace(/\/$/, '') +
    '/' +
    encodeURIComponent(slug) +
    (post ? '#update-' + encodeURIComponent(post) : '')
  );
}
