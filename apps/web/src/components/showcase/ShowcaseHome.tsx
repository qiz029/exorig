import { useId, useState, type ReactNode } from 'react';
import { ArrowDown, ArrowRight, ArrowUpRight, Globe, Layers, MoveUpRight } from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';
import type {
  PublicDesign,
  PublicProjectCard,
  PublicSiteResponse,
  ShowcaseSection,
} from '../../types/exorig';
import { ExoRigMark } from '../ExoRigLogo';
import { LanguageToggle } from '../LanguageToggle';
import {
  designStyle,
  heroImage,
  projectHref,
  safeUrl,
  sectionNames,
  wallpaperImage,
} from './design';
import { ArtworkWall } from './ArtworkWall';
import { HorizonArt } from './HorizonArt';
import './space.css';

type Profile = PublicSiteResponse['profile'];
type Visit = (slug: string, post?: string) => void;

export function SpaceFrame({
  design: d,
  children,
  wallpaper,
}: {
  design: PublicDesign;
  children: ReactNode;
  wallpaper?: string;
}) {
  return (
    <div
      className="creator-space"
      style={designStyle(d)}
      data-palette={d.palette}
      data-font={d.font}
      data-motion={d.motion}
      data-texture={d.texture}
    >
      <div className="space-page">
        {wallpaper && (
          <div className="space-wallpaper" aria-hidden="true">
            <img alt="" src={wallpaper} />
          </div>
        )}
        {children}
      </div>
    </div>
  );
}

function Identity({ profile }: { profile: Profile }) {
  const [broken, setBroken] = useState('');
  return (
    <>
      {profile.avatar_url && broken !== profile.avatar_url ? (
        <img
          className="space-avatar"
          alt=""
          src={profile.avatar_url}
          onError={() => setBroken(profile.avatar_url!)}
        />
      ) : (
        <svg
          className="space-emblem"
          viewBox="0 0 40 40"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M20 2 36 11V29L20 38 4 29V11Z" opacity=".45" />
          <path d="M5 28 20 8 35 28H5ZM13 28 20 19 27 28" />
          <path d="M11 20H29M20 2V9" />
        </svg>
      )}
      <strong>{profile.display_name || '@' + profile.handle}</strong>
    </>
  );
}

export function SpaceHeader({
  profile,
  children,
  onHome,
  preview,
}: {
  profile: Profile;
  children?: ReactNode;
  onHome?: () => void;
  preview?: boolean;
}) {
  const { tx } = useI18n();
  const url = safeUrl(profile.website_url);
  return (
    <header className="space-header">
      {onHome ? (
        <button type="button" className="space-identity" onClick={onHome}>
          <Identity profile={profile} />
        </button>
      ) : (
        <div className="space-identity">
          <Identity profile={profile} />
        </div>
      )}
      {children}
      <div className="space-actions">
        {url && (
          <a
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={tx('Website', '个人网站')}
          >
            <Globe size={15} />
            <span>{tx('Website', '个人网站')}</span>
          </a>
        )}
        {!preview && (
          <div className="space-lang">
            <LanguageToggle compact />
          </div>
        )}
      </div>
    </header>
  );
}

export function SpaceFooter({ profile }: { profile: Profile }) {
  const { tx } = useI18n();
  return (
    <footer className="space-footer">
      <span>@{profile.handle}</span>
      <a href="https://exorig.dev" target="_blank" rel="noreferrer">
        <ExoRigMark size={16} />
        {tx('Powered by ExoRig', '由 ExoRig 驱动')}
      </a>
    </footer>
  );
}

function Cover({
  src,
  seed,
  portrait = false,
  hero = false,
  focal = 50,
  horizontal = 50,
}: {
  src?: string;
  seed: string;
  portrait?: boolean;
  hero?: boolean;
  focal?: number;
  horizontal?: number;
}) {
  const [broken, setBroken] = useState('');
  return src && broken !== src ? (
    <img
      src={src}
      alt=""
      onError={() => setBroken(src)}
      style={{ objectPosition: horizontal + '% ' + focal + '%' }}
      loading={hero ? 'eager' : 'lazy'}
    />
  ) : (
    <HorizonArt seed={seed} wide={hero && !portrait} />
  );
}

function ProjectTile({ card, idx }: { card: PublicProjectCard; idx: number }) {
  const { tx } = useI18n();
  return (
    <>
      <span className="space-card-image">
        <Cover src={card.cover_url} seed={card.slug} />
        <span className="space-number">{String(idx + 1).padStart(2, '0')}</span>
      </span>
      <span className="space-card-body">
        <span className="space-card-title">
          <strong>{card.title}</strong>
          <MoveUpRight size={17} />
        </span>
        {card.tagline && <span className="space-description">{card.tagline}</span>}
        <span className="space-card-meta">
          {card.latest_version && <span>v{card.latest_version.replace(/^v/i, '')}</span>}
          {card.platforms.map((plat) => (
            <span key={plat}>
              {plat === 'macos'
                ? 'macOS'
                : plat === 'web'
                  ? tx('Web', '网页版')
                  : plat === 'other'
                    ? tx('Build', '构建包')
                    : plat === 'linux'
                      ? 'Linux'
                      : 'Windows'}
            </span>
          ))}
          {card.tags.slice(0, 3).map((tag, i) => (
            <span key={i}>#{tag}</span>
          ))}
        </span>
      </span>
    </>
  );
}

interface Props {
  site: PublicSiteResponse;
  design: PublicDesign;
  basePath?: string;
  onVisit?: Visit;
  preview?: boolean;
}

export function ShowcaseHome({ site, design: d, basePath = '', onVisit, preview = false }: Props) {
  const { tx } = useI18n();
  const prefix = useId();
  const { profile, projects, updates = [], artworks = [] } = site;
  const featured = projects.find((p) => p.slug === site.featured_slug) ?? projects[0];
  const banner = heroImage(d, profile, featured?.cover_url);
  const wallpaper = wallpaperImage(d, profile, featured?.cover_url);
  const headline = d.headline || featured?.title || profile.display_name;
  const intro = d.intro || featured?.tagline || profile.bio;
  const links = d.links?.filter((link) => safeUrl(link.url) && link.label.trim()) ?? [];
  const sections = d.sections.filter(
    (k) =>
      ({
        spotlight: true,
        projects: !!projects.length,
        artworks: !!artworks.length,
        about:
          !!(d.about || profile.bio) &&
          (!d.sections.includes('spotlight') || (d.about || profile.bio) !== intro),
        updates: !!updates.length,
        links: !!links.length,
      })[k],
  );
  const label = (key: ShowcaseSection) =>
    d.titles?.[key] || tx(sectionNames[key][0], sectionNames[key][1]);
  const jump = (key: ShowcaseSection) => {
    const el = document.getElementById(prefix + key);
    if (!el) return;
    const behavior =
      d.motion === 'quiet' || matchMedia('(prefers-reduced-motion: reduce)').matches
        ? 'instant'
        : 'smooth';
    const screen = preview ? el.closest<HTMLElement>('.design-screen') : null;
    if (screen) {
      const zoom = Number.parseFloat(screen.style.zoom) || 1;
      screen.scrollBy({
        top: (el.getBoundingClientRect().top - screen.getBoundingClientRect().top) / zoom - 18,
        behavior,
      });
    } else {
      el.scrollIntoView({ block: 'start', behavior });
    }
  };
  const visit = (slug: string, post?: string) => ({
    href: projectHref(basePath, slug, post),
    target: preview ? '_blank' : undefined,
    rel: preview ? 'noopener noreferrer' : undefined,
    onClick: (event: React.MouseEvent<HTMLAnchorElement>) => {
      if (
        onVisit &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.shiftKey &&
        !event.altKey &&
        event.button === 0
      ) {
        event.preventDefault();
        onVisit(slug, post);
      }
    },
  });
  const next = sections.find((s) => s !== 'spotlight');
  const menuItems = sections.filter((k) => k !== 'spotlight');
  const detail = featured && !d.headline ? profile.display_name : featured?.title;
  const content: Record<ShowcaseSection, ReactNode> = {
    spotlight: (
      <div className="space-hero" data-layout={d.hero}>
        <div className="space-hero-image" key={banner || 'illustration'}>
          <Cover
            src={banner}
            seed={profile.handle}
            portrait={d.hero !== 'wide'}
            hero
            focal={d.focal_y}
            horizontal={d.focal_x}
          />
        </div>
        <div className="space-hero-copy">
          <span className="space-kicker">
            <i />
            {d.titles?.spotlight || detail || '@' + profile.handle}
          </span>
          <h1>{headline}</h1>
          {intro && <p>{intro}</p>}
          {featured ? (
            <a className="space-cta" {...visit(featured.slug)}>
              {d.action_label || tx('Explore project', '探索作品')}
              <ArrowRight size={17} />
            </a>
          ) : next ? (
            <button type="button" onClick={() => jump(next)} className="space-cta">
              {d.action_label || label(next)}
              <ArrowDown size={16} />
            </button>
          ) : (
            safeUrl(profile.website_url) && (
              <a
                className="space-cta"
                href={safeUrl(profile.website_url)}
                rel="noreferrer"
                target="_blank"
              >
                {d.action_label || tx('Website', '个人网站')}
                <ArrowUpRight size={16} />
              </a>
            )
          )}
        </div>
      </div>
    ),
    projects: (
      <div className="space-projects" data-layout={d.gallery} data-testid="public-album-grid">
        {projects.map((card, i) => (
          <a
            key={card.slug}
            data-testid={'public-album-card-' + card.slug}
            className="space-project"
            {...visit(card.slug)}
          >
            <ProjectTile card={card} idx={i} />
          </a>
        ))}
      </div>
    ),
    artworks: <ArtworkWall artworks={artworks} />,
    updates: (
      <div className="space-journal">
        {updates.map((post) => {
          const card = projects.find((p) => p.slug === post.project_slug);
          return (
            <a
              key={post.project_slug + '/' + post.post_slug}
              {...visit(post.project_slug, post.post_slug)}
            >
              <time dateTime={post.date}>{post.date.slice(0, 10)}</time>
              <strong>{post.title}</strong>
              <span>{card?.title}</span>
              <ArrowUpRight size={17} />
            </a>
          );
        })}
      </div>
    ),
    about: <p className="space-about">{d.about || profile.bio}</p>,
    links: (
      <div className="space-links">
        {links.map((link, i) => (
          <a key={i} href={safeUrl(link.url)} target="_blank" rel="noopener noreferrer">
            {link.label}
            <ArrowUpRight size={15} />
          </a>
        ))}
      </div>
    ),
  };

  return (
    <SpaceFrame design={d} wallpaper={wallpaper}>
      <SpaceHeader profile={profile} preview={preview}>
        {!!menuItems.length && (
          <nav aria-label={tx('Site navigation', '展示页导航')}>
            {menuItems.map((k) => (
              <button key={k} title={label(k)} onClick={() => jump(k)} type="button">
                {label(k)}
              </button>
            ))}
          </nav>
        )}
      </SpaceHeader>
      <div className="space-body">
        {!sections.includes('spotlight') && (
          <div className="space-intro">
            <h1>{profile.display_name}</h1>
            {profile.bio && !sections.includes('about') && <p>{profile.bio}</p>}
          </div>
        )}
        {sections.map((k) => (
          <section
            key={k}
            id={prefix + k}
            className={'space-block space-block-' + k}
            data-section={k}
          >
            {k !== 'spotlight' && (
              <div className="space-caption">
                <h2>{label(k)}</h2>
                {k === 'projects' && (
                  <span>
                    <Layers size={13} />
                    {projects.length}
                  </span>
                )}
                <i />
              </div>
            )}
            {content[k]}
          </section>
        ))}
        {!sections.length && (
          <div className="space-empty" data-testid="public-album-empty">
            {tx('No public projects yet', '暂无公开项目')}
          </div>
        )}
      </div>
      <SpaceFooter profile={profile} />
    </SpaceFrame>
  );
}
