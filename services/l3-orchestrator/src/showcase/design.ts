import {
  ShowcaseError,
  type ShowcaseDesign,
  type ShowcaseDesignState,
  type PublicDesign,
  type ShowcaseSection,
} from './types.js';

const sections: ShowcaseSection[] = [
  'spotlight',
  'projects',
  'artworks',
  'updates',
  'about',
  'links',
];

function check(condition: unknown, field: string): asserts condition {
  if (!condition)
    throw new ShowcaseError('Invalid showcase design field: ' + field, 400, 'invalid_design');
}

function record(v: unknown, field: string) {
  check(v && typeof v === 'object' && !Array.isArray(v), field);
  return v as Record<string, unknown>;
}

function text(value: unknown, field: string, limit: number, required = false) {
  if (!required && value === undefined) return undefined;
  check(typeof value === 'string' && value.length <= limit && !value.includes('\0'), field);
  const clean = value.trim();
  check(!required || clean, field);
  return clean || undefined;
}

function parseDesign(input: unknown): ShowcaseDesign {
  const d = record(input, 'design');
  const oneOf = <T extends string>(field: string, options: readonly T[]): T => {
    const v = d[field];
    check(typeof v === 'string' && options.includes(v as T), field);
    return v as T;
  };
  check(d.version === 1, 'version');
  check(typeof d.accent === 'string' && /^#[0-9a-f]{6}$/i.test(d.accent), 'accent');
  const background = d.background_color;
  check(
    background === undefined ||
      (typeof background === 'string' && /^#[0-9a-f]{6}$/i.test(background)),
    'background_color',
  );
  function percentage(value: unknown, field: string) {
    check(
      typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 100,
      field,
    );
    return value;
  }
  check(
    Array.isArray(d.sections) &&
      d.sections.length > 0 &&
      d.sections.length <= sections.length &&
      d.sections.every((s) => sections.includes(s)) &&
      new Set(d.sections).size === d.sections.length,
    'sections',
  );
  const titles = record(d.titles ?? {}, 'titles');
  const links = d.links ?? [];
  check(Array.isArray(links) && links.length <= 6, 'links');
  const order = d.project_order ?? [];
  check(Array.isArray(order) && order.length <= 200, 'project_order');
  const project_order = order.map((id) => text(id, 'project_order', 160, true)!);
  check(new Set(project_order).size === project_order.length, 'project_order');
  const artworks = d.artwork_order ?? [];
  check(Array.isArray(artworks) && artworks.length <= 12, 'artwork_order');
  function imageRef(value: unknown, field: string) {
    const ref = record(value, field);
    return {
      project_id: text(ref.project_id, field + '.project_id', 160, true)!,
      media_id: text(ref.media_id, field + '.media_id', 160, true)!,
    };
  }
  const artwork_order = artworks.map((item, i) => imageRef(item, 'artwork_order.' + i));
  check(
    new Set(artwork_order.map((ref) => JSON.stringify(ref))).size === artwork_order.length,
    'artwork_order',
  );
  return {
    version: 1,
    palette: oneOf('palette', ['midnight', 'paper', 'plum', 'forest', 'ember', 'ocean']),
    accent: d.accent.toLowerCase(),
    ...(background ? { background_color: background.toLowerCase() } : {}),
    ...(d.hero_image !== undefined ? { hero_image: imageRef(d.hero_image, 'hero_image') } : {}),
    ...(d.wallpaper_image !== undefined
      ? { wallpaper_image: imageRef(d.wallpaper_image, 'wallpaper_image') }
      : {}),
    font: oneOf('font', ['sans', 'serif', 'mono']),
    wallpaper:
      d.wallpaper === undefined
        ? 'off'
        : oneOf('wallpaper', ['off', 'banner', 'project', 'image'] as const),
    texture: oneOf('texture', ['aurora', 'grid', 'stars', 'plain']),
    corners: oneOf('corners', ['sharp', 'soft', 'round']),
    motion: oneOf('motion', ['smooth', 'quiet']),
    hero: oneOf('hero', ['wide', 'split', 'center']),
    backdrop: oneOf('backdrop', ['project', 'banner', 'art', 'image']),
    focal_x: d.focal_x === undefined ? 50 : percentage(d.focal_x, 'focal_x'),
    focal_y: percentage(d.focal_y, 'focal_y'),
    gallery: oneOf('gallery', ['grid', 'mosaic', 'list']),
    sections: [...d.sections],
    titles: Object.fromEntries(
      sections.flatMap((key) => {
        const title = text(titles[key], 'titles.' + key, 60);
        return title ? [[key, title]] : [];
      }),
    ),
    headline: text(d.headline, 'headline', 100),
    intro: text(d.intro, 'intro', 380),
    action_label: text(d.action_label, 'action_label', 40),
    about: text(d.about, 'about', 2000),
    links: links.map((entry, i) => {
      const link = record(entry, 'links.' + i);
      const url = text(link.url, 'link.url', 1024, true)!;
      check(/^https?:\/\//i.test(url) && URL.canParse(url), 'link.url');
      const parsed = new URL(url);
      check(!parsed.username && !parsed.password && parsed.hostname, 'link.url');
      return { label: text(link.label, 'link.label', 48, true)!, url };
    }),
    featured_project_id: text(d.featured_project_id, 'featured_project_id', 160),
    project_order,
    artwork_order,
  };
}

export function changeDesign(
  current: ShowcaseDesignState = { revision: 0 },
  input: unknown,
): ShowcaseDesignState {
  const data = record(input, 'change');
  check(Number.isSafeInteger(data.revision), 'revision');
  if (data.revision !== current.revision) {
    throw new ShowcaseError(
      'Showcase design changed. Refresh before saving.',
      409,
      'design_conflict',
    );
  }
  const revision = current.revision + 1;
  switch (data.action) {
    case 'draft':
      return { ...current, revision, draft: parseDesign(data.design) };
    case 'publish':
      return { revision, live: parseDesign(data.design) };
    case 'discard':
      return { revision, live: current.live };
    case 'classic':
      return { revision };
    default:
      throw new ShowcaseError('Invalid design action', 400, 'invalid_design');
  }
}

// Home references are resolved against published records at read time. Never return owner IDs,
// private drafts or the hidden sections' copy and links in the anonymous profile.
export function publicDesign(design: ShowcaseDesign): PublicDesign {
  const {
    version,
    palette,
    accent,
    background_color,
    font,
    texture,
    wallpaper,
    corners,
    motion,
    hero,
    backdrop,
    focal_x,
    focal_y,
    gallery,
    sections,
    titles,
  } = design;
  return {
    version,
    palette,
    accent,
    background_color,
    font,
    texture,
    wallpaper,
    corners,
    motion,
    hero,
    backdrop,
    focal_x,
    focal_y,
    gallery,
    sections,
    titles: Object.fromEntries(sections.filter((s) => titles?.[s]).map((s) => [s, titles![s]])),
    ...(sections.includes('spotlight')
      ? {
          headline: design.headline,
          intro: design.intro,
          action_label: design.action_label,
        }
      : {}),
    ...(sections.includes('about') ? { about: design.about } : {}),
    ...(sections.includes('links') ? { links: design.links } : {}),
  };
}
