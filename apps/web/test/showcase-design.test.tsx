import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../src/i18n/I18nContext';
import { PublicShowcaseApp } from '../src/components/PublicShowcaseApp';
import { AppearancePicker, readAppearance } from '../src/components/ConsoleAppearance';
import {
  applyPreset,
  currentDesign,
  designStyle,
  previewSite,
  projectHref,
  publishedProjects,
  reapplyEdits,
  safeUrl,
  selectableArtworks,
} from '../src/components/showcase/design';
import { move, SectionControls, StyleControls } from '../src/components/showcase/EditorControls';
import type {
  ProjectShowcaseRecord,
  ShowcaseDesign,
  ShowcaseOverviewResponse,
} from '../src/types/exorig';

function project(slug: string, published = true): ProjectShowcaseRecord {
  const media = { kind: 'image' as const, content_type: 'image/webp', size_bytes: 10 };
  return {
    slug,
    project_id: 'proj-' + slug,
    title: 'Project ' + slug,
    published,
    tags: ['vfx'],
    releases: [],
    cover_media_id: 'hidden',
    media: [
      { ...media, media_id: 'hidden', url: 'https://cdn.test/private', status: 'draft', order: 0 },
      {
        ...media,
        media_id: 'public',
        url: 'https://cdn.test/' + slug,
        status: 'published',
        order: 1,
      },
    ],
    posts: [
      {
        post_id: '1',
        slug: 'diary',
        title: 'Story ' + slug,
        status: 'published',
        body_markdown: 'Public',
        tags: [],
        created_at: '2026-09-04',
      },
      {
        post_id: '2',
        slug: 'hidden',
        title: 'Sensitive',
        status: 'draft',
        body_markdown: 'Private',
        tags: [],
      },
    ],
  };
}
const overview: ShowcaseOverviewResponse = {
  profile: {
    handle: 'studio',
    display_name: 'Studio',
    bio: 'The team',
    website_url: 'https://example.org',
  },
  public_url: 'https://studio.exorig.dev',
  projects: [project('alpha'), project('beta'), project('internal', false)],
};
const d: ShowcaseDesign = {
  ...applyPreset('cinema'),
  headline: 'Picture & Sound',
  action_label: 'Try it',
  intro: 'What we do',
  featured_project_id: 'proj-alpha',
  project_order: ['proj-internal', 'proj-beta'],
  wallpaper: 'project',
  artwork_order: [
    { project_id: 'proj-alpha', media_id: 'public' },
    { project_id: 'proj-alpha', media_id: 'hidden' },
    { project_id: 'proj-internal', media_id: 'public' },
  ],
  titles: { artworks: 'Window', projects: 'Our games' },
  links: [{ label: 'Hello', url: 'https://example.test/hello' }],
};
const renderSite = (design: ShowcaseDesign) =>
  renderToStaticMarkup(
    <I18nProvider initialLocale="en">
      <PublicShowcaseApp
        handle="studio"
        basePath="/u/studio"
        initialSite={previewSite(overview, design)}
      />
    </I18nProvider>,
  );

describe('Custom public showcase', () => {
  it('uses the owner draft first, then published design, then a classic profile accent', () => {
    const paper = applyPreset('gallery');
    expect(currentDesign({ revision: 4, live: d, draft: paper })).toEqual(paper);
    expect(currentDesign({ revision: 5, live: d })).toEqual(d);
    expect(currentDesign(undefined, '#334455').accent).toBe('#334455');
    expect(currentDesign(undefined, 'red').accent).toBe(applyPreset('cinema').accent);
  });
  it('switches templates without republishing hidden sections, erasing the copy or losing the selected artwork', () => {
    const initial: ShowcaseDesign = {
      ...d,
      sections: ['projects', 'artworks', 'links'],
      motion: 'quiet',
    };
    const next = applyPreset('gallery', initial);
    expect(next.sections).toEqual(['artworks', 'projects', 'links']);
    expect(next).toMatchObject({
      palette: 'paper',
      hero: 'split',
      font: 'serif',
      gallery: 'mosaic',
      headline: d.headline,
      artwork_order: d.artwork_order,
      motion: 'quiet',
    });
    expect(initial.sections).toEqual(['projects', 'artworks', 'links']);
    expect(applyPreset('journal', next).sections).toEqual(['projects', 'artworks', 'links']);
  });
  it('orders only published projects and images and keeps private content out of the canvas', () => {
    const site = previewSite(overview, d);
    expect(site.projects.map((p) => p.slug)).toEqual(['beta', 'alpha']);
    expect(site.featured_slug).toBe('alpha');
    expect(site.artworks?.map((a) => a.url)).toEqual(['https://cdn.test/alpha']);
    expect(site.updates).toHaveLength(2);
    expect(JSON.stringify(site)).not.toMatch(
      /private|hidden|Sensitive|internal|proj-|project_order|artwork_order/,
    );
    expect(selectableArtworks(overview.projects)).toHaveLength(2);
    expect(publishedProjects(overview.projects).map((p) => p.slug)).toEqual(['alpha', 'beta']);
    expect(overview.projects[0].media[0].media_id).toBe('hidden');
  });
  it('renders the live design with accessible sections, working project and log links, and a gallery', () => {
    const html = renderSite(d);
    expect(html).toContain('Picture &amp; Sound');
    expect(html).toContain('href="/u/studio/alpha"');
    expect(html).toContain('href="/u/studio/beta#update-diary"');
    expect(html).toContain('https://example.test/hello');
    expect(html).toContain('class="space-wall"');
    expect(html).toContain('class="space-wallpaper"');
    expect(html.indexOf('data-section="projects"')).toBeLessThan(
      html.indexOf('data-section="updates"'),
    );
    expect(html).not.toMatch(/private|Sensitive|internal|hidden-title/);
    const minimal = renderSite({ ...d, sections: ['links', 'projects'] });
    expect(minimal).not.toMatch(/Picture &amp; Sound|data-section="artworks"|update-diary/);
    expect(minimal.indexOf('data-section="links"')).toBeLessThan(
      minimal.indexOf('data-section="projects"'),
    );
  });
  it('does not render raw HTML, arbitrary CSS, non-web or credentialed links', () => {
    for (const candidate of [
      'javascript:alert(1)',
      '//example.com',
      'data:text/html,hello',
      'https://user:secret@test.org',
      'https://[',
    ]) {
      expect(safeUrl(candidate)).toBeUndefined();
    }
    expect(safeUrl('https://example.org')).toBe('https://example.org/');
    const style = designStyle({ ...d, accent: 'url(https://example.test)' });
    expect(JSON.stringify(style)).not.toContain('url(');
    const markup = renderSite({
      ...d,
      headline: '<b id="fake">X</b>',
      links: [{ label: 'Unsafe', url: 'javascript:alert(1)' }],
    });
    expect(markup).toContain('&lt;b');
    expect(markup).not.toMatch(/<b id="fake"|Unsafe|javascript:/);
    expect(projectHref('/u/studio/', 'a/b', 'hello world')).toBe(
      '/u/studio/a%2Fb#update-hello%20world',
    );
  });
  it('uses readable button text and a contrasting accent for opposite theme combinations', () => {
    const light = designStyle({ ...d, palette: 'paper', accent: '#ffffff' });
    const dark = designStyle({ ...d, palette: 'midnight', accent: '#000000' });
    expect(light).toMatchObject({ '--space-on-accent': '#000000', colorScheme: 'light' });
    expect(dark).toMatchObject({ '--space-on-accent': '#ffffff', colorScheme: 'dark' });
    expect(light).not.toHaveProperty('--space-key', '#ffffff');
    expect(dark).not.toHaveProperty('--space-key', '#000000');
  });
  it('previews custom artwork with an independent feature and never exposes saved image references', () => {
    const custom: ShowcaseDesign = {
      ...d,
      backdrop: 'image',
      wallpaper: 'image',
      hero_image: { project_id: 'proj-beta', media_id: 'public' },
      wallpaper_image: { project_id: 'proj-alpha', media_id: 'public' },
      background_color: '#fdf7f2',
    };
    const site = previewSite(overview, custom);
    expect(site.featured_slug).toBe('alpha');
    expect(site.profile.hero_image_url).toBe('https://cdn.test/beta');
    expect(site.profile.wallpaper_image_url).toBe('https://cdn.test/alpha');
    expect(JSON.stringify(site)).not.toMatch(/media_id|project_id/);
    expect(designStyle(custom)).toMatchObject({ '--space-bg': '#fdf7f2', colorScheme: 'light' });
    expect(renderSite(custom)).toContain('object-position:50% 50%');
    const restricted = previewSite(overview, {
      ...custom,
      sections: ['about'],
      wallpaper_image: { project_id: 'proj-alpha', media_id: 'hidden' },
    });
    expect(restricted.profile.hero_image_url).toBeUndefined();
    expect(restricted.profile.wallpaper_image_url).toBeUndefined();
    const fallback = designStyle({ ...d, background_color: 'url(https://invalid.example)' });
    expect(fallback).toHaveProperty('--space-bg', '#080d15');
  });
  it('reapplies local edits to a newer version without erasing unrelated changes', () => {
    const newer = {
      ...d,
      headline: 'Updated elsewhere',
      accent: '#f0e020',
      titles: { ...d.titles, updates: 'News' },
      links: [],
    };
    const local = {
      ...d,
      headline: 'Local headline',
      intro: undefined,
      titles: { ...d.titles, projects: 'My projects' },
    };
    const merged = reapplyEdits(d, local, newer);
    expect(merged.headline).toBe('Local headline');
    expect(merged.intro).toBeUndefined();
    expect(merged.links).toEqual([]);
    expect(merged.accent).toEqual(newer.accent);
    expect(merged.titles).toMatchObject({ projects: 'My projects', updates: 'News' });
    expect(newer.titles.projects).toBe('Our games');
  });
  it('reorders in either direction and keeps the last visible section enabled', () => {
    const names = ['one', 'two', 'three'];
    expect(move(names, 0, 2)).toEqual(['two', 'three', 'one']);
    expect(move(names, 2, 0)).toEqual(['three', 'one', 'two']);
    expect(move(names, 1, 5)).toEqual(names);
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="zh">
        <SectionControls
          design={{ ...d, sections: ['projects'] }}
          projects={[]}
          change={vi.fn()}
          onMedia={vi.fn()}
        />
        <StyleControls
          design={d}
          change={vi.fn()}
          projects={[]}
          onProfile={vi.fn()}
          onMedia={vi.fn()}
          hasCover
          hasBanner={false}
        />
      </I18nProvider>,
    );
    expect(html).toMatch(/aria-label="隐藏作品集"[^>]*disabled/);
    expect(html).toContain('aria-label="显示画廊"');
    expect(html.match(/data-template=/g)).toHaveLength(3);
    expect(html.match(/data-tone=/g)).toHaveLength(6);
  });
});

describe('Personal console appearance', () => {
  it('uses local preferences only for valid console themes, and handles denied browser storage', () => {
    try {
      vi.stubGlobal('localStorage', {
        getItem: () => JSON.stringify({ theme: 'iris', quiet: true }),
      });
      expect(readAppearance()).toEqual({ theme: 'iris', quiet: true });
      vi.stubGlobal('localStorage', {
        getItem: () => JSON.stringify({ theme: 'arbitrary-css', quiet: 'true' }),
      });
      expect(readAppearance()).toEqual({ theme: 'aurora', quiet: false });
      vi.stubGlobal('localStorage', {
        getItem: () => {
          throw Error('blocked');
        },
      });
      expect(readAppearance()).toEqual({ theme: 'aurora', quiet: false });
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('exposes four palettes, reduced motion, and keeps console colors out of the public site', () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="zh">
        <AppearancePicker value={{ theme: 'solar', quiet: true }} onChange={vi.fn()} />
      </I18nProvider>,
    );
    expect(html.match(/data-scheme=/g)).toHaveLength(4);
    expect(html).toContain('aria-checked="true"');
    expect(html).toContain('减少动态效果');
    expect(renderSite(d)).not.toMatch(/appearance-picker|data-scheme/);
  });
});
