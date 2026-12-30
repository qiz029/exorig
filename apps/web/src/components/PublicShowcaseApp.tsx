import React, { useEffect, useState } from 'react';
import { LayoutGroup, motion } from 'motion/react';
import {
  ArrowLeft,
  Box,
  Calendar,
  ChevronDown,
  ChevronUp,
  Download,
  ExternalLink,
  FileText,
  Film,
  Globe,
  Image as ImageIcon,
  Layers,
  Loader2,
  Maximize2,
  Sparkles,
} from 'lucide-react';
import { fetchPublicShowcaseProject, fetchPublicShowcaseSite } from '../api/client';
import type {
  PublicProjectDetailResponse,
  PublicSiteResponse,
  ShowcaseReleasePlatform,
} from '../types/exorig';
import { getPublicShowcaseApiBaseUrl } from '../utils/hostRouting';
import { useI18n } from '../i18n/I18nContext';
import { ExoRigMark } from './ExoRigLogo';
import { LanguageToggle } from './LanguageToggle';
import { ShowcaseHome, SpaceFrame, SpaceFooter, SpaceHeader } from './showcase/ShowcaseHome';
import { projectHref, wallpaperImage } from './showcase/design';
import { ArtworkViewer } from './showcase/ArtworkWall';
import { DURATION_PANEL, EXORIG_EASE } from './MotionPrimitives';

const Model3DViewer = React.lazy(() =>
  import('./artifacts/Model3DViewer').then(({ Model3DViewer }) => ({ default: Model3DViewer })),
);

interface PublicShowcaseAppProps {
  handle: string;
  initialSlug?: string;
  basePath?: string;
  apiBaseUrl?: string;
  initialSite?: PublicSiteResponse | null;
  initialProjectDetail?: PublicProjectDetailResponse | null;
  onFetchSite?: (handle: string) => Promise<PublicSiteResponse>;
  onFetchProject?: (handle: string, slug: string) => Promise<PublicProjectDetailResponse>;
}

function buildPlatformMeta(
  tx: (en: string, zh: string) => string,
): Record<ShowcaseReleasePlatform, { label: string; cls: string }> {
  return {
    macos: {
      label: 'macOS',
      cls: 'bg-sky-500/12 border-sky-400/35 text-sky-200',
    },
    windows: {
      label: 'Windows',
      cls: 'bg-indigo-500/12 border-indigo-400/35 text-indigo-200',
    },
    linux: {
      label: 'Linux',
      cls: 'bg-emerald-500/12 border-emerald-400/35 text-emerald-200',
    },
    web: {
      label: tx('Web', '网页版'),
      cls: 'bg-cyan-500/12 border-cyan-400/35 text-cyan-200',
    },
    other: {
      label: tx('Build', '构建包'),
      cls: 'bg-white/[0.05] border-white/[0.12] text-slate-300',
    },
  };
}

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function monogramFor(displayName: string, handle: string): string {
  const src = (displayName || handle || 'EX').trim();
  const parts = src.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return (parts[0][0] + parts[1][0]).toUpperCase();
  }
  return src.slice(0, 2).toUpperCase();
}

export const PublicShowcaseApp: React.FC<PublicShowcaseAppProps> = ({
  handle,
  initialSlug,
  basePath = '',
  apiBaseUrl,
  initialSite = null,
  initialProjectDetail = null,
  onFetchSite,
  onFetchProject,
}) => {
  const { tx, isZh } = useI18n();
  const platformMeta = buildPlatformMeta(tx);
  const resolvedApiBase = apiBaseUrl ?? getPublicShowcaseApiBaseUrl();
  const [activeSlug, setActiveSlug] = useState<string | undefined>(initialSlug);
  const [site, setSite] = useState<PublicSiteResponse | null>(initialSite);
  const [projectDetail, setProjectDetail] = useState<PublicProjectDetailResponse | null>(
    initialProjectDetail,
  );
  const [loading, setLoading] = useState<boolean>(
    initialSlug ? !initialProjectDetail : !initialSite,
  );
  const [error, setError] = useState<string | null>(null);
  const [errorFallbackKind, setErrorFallbackKind] = useState<'project' | 'site' | null>(null);
  const [activeMediaId, setActiveMediaId] = useState<string | null>(null);
  const [lightboxMedia, setLightboxMedia] = useState<string | null>(null);
  const [modelId, setModelId] = useState<string | null>(null);
  const [expandedPostId, setExpandedPostId] = useState<string | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onPopState = () => {
      const p = window.location.pathname;
      const stripped = basePath && p.startsWith(basePath) ? p.slice(basePath.length) : p;
      const segs = stripped.split('/').filter(Boolean);
      setActiveMediaId(null);
      setModelId(null);
      setLightboxMedia(null);
      setExpandedPostId(null);
      setActiveSlug(segs[0] ? decodeURIComponent(segs[0]) : undefined);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [basePath]);

  useEffect(() => {
    let cancelled = false;
    if (activeSlug) {
      if (initialProjectDetail && initialProjectDetail.project.slug === activeSlug) {
        setProjectDetail(initialProjectDetail);
        setLoading(false);
        setError(null);
        setErrorFallbackKind(null);
        return;
      }
      setLoading(true);
      setError(null);
      setErrorFallbackKind(null);
      const loader = onFetchProject
        ? onFetchProject(handle, activeSlug)
        : fetchPublicShowcaseProject(handle, activeSlug, resolvedApiBase);
      void loader
        .then((res) => {
          if (cancelled) return;
          setProjectDetail(res);
          setActiveMediaId(res.project.cover_media_id ?? res.project.media[0]?.media_id ?? null);
          setLoading(false);
        })
        .catch((err: unknown) => {
          if (cancelled) return;
          if (err instanceof Error && err.message) {
            setError(err.message);
            setErrorFallbackKind(null);
          } else {
            setError(null);
            setErrorFallbackKind('project');
          }
          setLoading(false);
        });
      return () => {
        cancelled = true;
      };
    }

    if (initialSite && initialSite.profile.handle === handle) {
      setSite(initialSite);
      setLoading(false);
      setError(null);
      setErrorFallbackKind(null);
      return;
    }
    setLoading(true);
    setError(null);
    setErrorFallbackKind(null);
    const siteLoader = onFetchSite
      ? onFetchSite(handle)
      : fetchPublicShowcaseSite(handle, resolvedApiBase);
    void siteLoader
      .then((res) => {
        if (cancelled) return;
        setSite(res);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (err instanceof Error && err.message) {
          setError(err.message);
          setErrorFallbackKind(null);
        } else {
          setError(null);
          setErrorFallbackKind('site');
        }
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [
    activeSlug,
    handle,
    resolvedApiBase,
    onFetchSite,
    onFetchProject,
    initialSite,
    initialProjectDetail,
  ]);

  const navigateToSlug = (slug?: string, post?: string) => {
    if (slug !== activeSlug) setLoading(true);
    setModelId(null);
    setActiveSlug(slug);
    setActiveMediaId(null);
    setLightboxMedia(null);
    setExpandedPostId(null);
    if (typeof window !== 'undefined' && window.history?.pushState) {
      const nextUrl = slug ? projectHref(basePath, slug, post) : basePath || '/';
      window.history.pushState({}, '', nextUrl);
      window.scrollTo?.(0, 0);
    }
  };

  const activeProfile = activeSlug ? (projectDetail?.profile ?? site?.profile) : site?.profile;
  const design = activeProfile?.design?.version === 1 ? activeProfile.design : undefined;
  const project = projectDetail?.project;

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const displayName = activeProfile?.display_name || `@${handle}`;
    if (activeSlug && project?.title) {
      document.title = `${project.title} — ${displayName} · ExoRig`;
    } else {
      document.title = `${displayName} (@${activeProfile?.handle || handle}) — ExoRig`;
    }
  }, [activeSlug, project?.title, activeProfile?.display_name, activeProfile?.handle, handle]);
  useEffect(() => {
    if (loading || !activeSlug || project?.slug !== activeSlug || typeof document === 'undefined')
      return;
    const showPost = () => {
      const post = project.posts?.find(
        (p) => p.status !== 'draft' && location.hash === '#update-' + encodeURIComponent(p.slug),
      );
      if (!post) return;
      setExpandedPostId(post.post_id);
      document.getElementById('update-' + post.slug)?.scrollIntoView({ block: 'start' });
    };
    showPost();
    window.addEventListener('hashchange', showPost);
    return () => window.removeEventListener('hashchange', showPost);
  }, [loading, activeSlug, project]);

  const orderedMedia = project
    ? [...project.media].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    : [];
  const photos = orderedMedia.flatMap((m) =>
    m.kind === 'image' && m.url ? [{ ...m, url: m.url }] : [],
  );
  const publishedPosts = project?.posts
    ? [...project.posts].filter((p) => p.status !== 'draft')
    : [];
  const selectedMedia =
    orderedMedia.find((m) => m.media_id === activeMediaId) ??
    orderedMedia.find((m) => m.media_id === project?.cover_media_id) ??
    orderedMedia[0] ??
    null;
  const resolvedError =
    error ??
    (errorFallbackKind === 'project'
      ? tx('Unable to load project showcase', '无法加载项目展示页')
      : errorFallbackKind === 'site'
        ? tx('Showcase site not found', '未找到该作品主页')
        : null);

  if (design && site && !activeSlug && !loading && !resolvedError) {
    return (
      <main data-testid="public-showcase-app">
        <ShowcaseHome design={design} site={site} basePath={basePath} onVisit={navigateToSlug} />
      </main>
    );
  }

  const classicHeader = (
    <>
      {/* Top Ambient Accent Bar */}
      <div
        className="h-1 w-full bg-gradient-to-r from-cyan-400/70 via-emerald-400/60 to-violet-500/70"
        aria-hidden="true"
      />

      {/* Editorial Creator Header with optional Banner Hero */}
      <header className="border-b border-white/[0.07] bg-[#0B0E14]/90 backdrop-blur-md">
        {activeProfile?.banner_url && (
          <div
            data-testid="public-creator-banner"
            className="relative h-40 sm:h-52 w-full overflow-hidden border-b border-white/[0.07] bg-[#05070B]"
          >
            <img
              src={activeProfile.banner_url}
              alt={
                isZh
                  ? `${activeProfile.display_name || handle} 横幅`
                  : `${activeProfile.display_name || handle} banner`
              }
              className="w-full h-full object-cover"
            />
            <div
              className="absolute inset-0 bg-gradient-to-t from-[#0B0E14] via-[#0B0E14]/25 to-transparent"
              aria-hidden="true"
            />
          </div>
        )}
        <div className="max-w-6xl mx-auto px-5 py-6 flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-4 min-w-0">
            {activeProfile?.avatar_url ? (
              <img
                data-testid="public-creator-avatar"
                src={activeProfile.avatar_url}
                alt={activeProfile.display_name}
                className="h-12 w-12 rounded-lg object-cover border border-white/[0.12] shrink-0"
              />
            ) : (
              <div className="h-12 w-12 rounded-lg bg-gradient-to-br from-cyan-400/20 via-slate-900 to-violet-500/25 border border-cyan-400/35 flex items-center justify-center font-mono text-sm font-bold text-cyan-200 shrink-0">
                {monogramFor(activeProfile?.display_name ?? '', handle)}
              </div>
            )}

            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => navigateToSlug(undefined)}
                  className="text-lg font-semibold tracking-tight text-white hover:text-cyan-200 transition cursor-pointer text-left"
                >
                  {activeProfile?.display_name || `@${handle}`}
                </button>
                <span className="px-2 py-0.5 rounded bg-white/[0.05] border border-white/[0.09] font-mono text-[11px] text-cyan-300">
                  @{activeProfile?.handle || handle}
                </span>
              </div>
              {activeProfile?.bio && (
                <p className="text-xs text-slate-400 mt-1 max-w-2xl leading-relaxed">
                  {activeProfile.bio}
                </p>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2.5 text-xs">
            <LanguageToggle compact />
            {activeProfile?.website_url && (
              <a
                href={activeProfile.website_url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-white/[0.1] bg-white/[0.03] hover:bg-white/[0.07] text-slate-200 transition"
              >
                <Globe className="w-3.5 h-3.5 text-cyan-400" />
                {tx('Website', '个人网站')}
                <ExternalLink className="w-3 h-3 text-slate-400" />
              </a>
            )}
          </div>
        </div>
      </header>
    </>
  );

  const body = (
    <LayoutGroup id="public-showcase-continuity">
      <main className="flex-1 max-w-6xl w-full mx-auto px-5 py-8">
        {loading ? (
          <div className="exorig-panel rounded-lg p-12 flex flex-col items-center justify-center gap-3 text-xs font-mono text-slate-400">
            <Loader2 className="w-5 h-5 text-cyan-400 animate-spin" />
            <span>{tx('Loading showcase...', '正在加载作品主页…')}</span>
          </div>
        ) : resolvedError ? (
          <div
            data-testid="public-showcase-error"
            className="exorig-panel rounded-lg p-10 text-center space-y-3"
          >
            <div className="text-sm font-semibold text-white">
              {tx('Showcase not found', '未找到作品主页')}
            </div>
            <p className="text-xs text-slate-400 max-w-md mx-auto">{resolvedError}</p>
            {activeSlug && (
              <button
                type="button"
                onClick={() => navigateToSlug(undefined)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-cyan-400 text-slate-950 font-medium text-xs cursor-pointer"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                {tx('Back to all projects', '返回全部项目')}
              </button>
            )}
          </div>
        ) : activeSlug && project ? (
          /* Project Detail Page */
          <div data-testid="public-project-detail" className="space-y-8">
            <div className="space-y-3">
              <button
                type="button"
                data-testid="public-back-to-album"
                onClick={() => navigateToSlug(undefined)}
                className="inline-flex items-center gap-1.5 text-xs font-mono text-slate-400 hover:text-cyan-300 transition cursor-pointer"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                {tx('All Projects', '全部项目')}
              </button>

              <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="space-y-1.5">
                  <motion.h1
                    layoutId={`showcase-title-${project.slug}`}
                    transition={{ duration: DURATION_PANEL, ease: EXORIG_EASE }}
                    className="text-2xl sm:text-3xl font-semibold tracking-tight text-white"
                  >
                    {project.title}
                  </motion.h1>
                  {project.tagline && (
                    <p className="text-sm text-slate-300 max-w-2xl">{project.tagline}</p>
                  )}
                </div>
                {project.tags.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {project.tags.map((tag) => (
                      <span
                        key={tag}
                        className="px-2 py-0.5 rounded bg-white/[0.04] border border-white/[0.09] font-mono text-[11px] text-slate-300"
                      >
                        #{tag}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {/* Interactive Media Gallery */}
            {orderedMedia.length > 0 && selectedMedia && (
              <motion.section
                layoutId={`showcase-cover-${project.slug}`}
                transition={{ duration: DURATION_PANEL, ease: EXORIG_EASE }}
                data-testid="public-media-gallery"
                className="exorig-panel rounded-lg overflow-hidden"
              >
                <div
                  className={
                    'relative bg-[#05070B] w-full flex items-center justify-center overflow-hidden ' +
                    (selectedMedia.kind === 'model' ? 'min-h-64' : 'aspect-[16/9] max-h-[540px]')
                  }
                >
                  {selectedMedia.kind === 'video' && selectedMedia.url ? (
                    <video
                      key={selectedMedia.media_id}
                      src={selectedMedia.url}
                      controls
                      className="w-full h-full object-contain"
                    />
                  ) : selectedMedia.kind === 'model' &&
                    selectedMedia.url &&
                    modelId === selectedMedia.media_id ? (
                    <div className="w-full p-3">
                      <React.Suspense
                        fallback={
                          <div role="status" className="p-9 text-sm text-slate-300">
                            {tx('Loading 3D view…', '正在加载 3D 视图…')}
                          </div>
                        }
                      >
                        <Model3DViewer
                          embeddedOnly
                          initialAutoRotate={design?.motion !== 'quiet'}
                          heightClass="h-[clamp(260px,52dvh,540px)]"
                          url={selectedMedia.url}
                        />
                      </React.Suspense>
                      <a
                        href={selectedMedia.url}
                        target="_blank"
                        rel="noreferrer"
                        className="mt-3 inline-flex items-center gap-2 text-xs text-cyan-200"
                      >
                        <Download size={14} />
                        {tx('Download 3D Model', '下载 3D 模型')}
                      </a>
                    </div>
                  ) : selectedMedia.kind === 'model' ? (
                    <div className="flex flex-col items-center justify-center gap-3 p-8 text-center">
                      <div className="h-14 w-14 rounded-lg bg-violet-500/15 border border-violet-400/40 flex items-center justify-center text-violet-300">
                        <Box className="w-7 h-7" />
                      </div>
                      <div className="space-y-1">
                        <div className="text-sm font-semibold text-white">
                          {selectedMedia.title || tx('Interactive 3D Asset', '交互式 3D 资产')}
                        </div>
                        <div className="text-xs font-mono text-slate-400">
                          {selectedMedia.content_type} · {formatFileSize(selectedMedia.size_bytes)}
                        </div>
                      </div>
                      {selectedMedia.url &&
                        design &&
                        (/^model\/gltf(?:-(?:binary|json)|\+json)\b/i.test(
                          selectedMedia.content_type,
                        ) ||
                          /\.gl(?:b|tf)(?:[?#]|$)/i.test(selectedMedia.url)) && (
                          <button
                            type="button"
                            className="rounded-md bg-cyan-300 px-4 py-2 text-xs font-semibold text-slate-950"
                            onClick={() => setModelId(selectedMedia.media_id)}
                          >
                            {tx('View in 3D', '查看 3D 模型')}
                          </button>
                        )}
                      {selectedMedia.url && (
                        <a
                          href={selectedMedia.url}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-violet-500/20 hover:bg-violet-500/30 border border-violet-400/40 text-violet-100 text-xs font-medium"
                        >
                          <Download className="w-3.5 h-3.5" />
                          {tx('Download 3D Model', '下载 3D 模型')}
                        </a>
                      )}
                    </div>
                  ) : selectedMedia.url ? (
                    <>
                      <img
                        src={selectedMedia.url}
                        alt={selectedMedia.title || project.title}
                        className="w-full h-full object-contain"
                      />
                      <button
                        type="button"
                        aria-label={tx('Open fullscreen preview', '全屏预览')}
                        onClick={() => setLightboxMedia(selectedMedia.media_id)}
                        className="absolute bottom-3 right-3 inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md bg-black/75 hover:bg-black/90 border border-white/[0.15] text-[11px] font-mono text-slate-200 cursor-pointer"
                      >
                        <Maximize2 className="w-3 h-3 text-cyan-400" />
                        {tx('Fullscreen', '全屏预览')}
                      </button>
                    </>
                  ) : null}
                </div>

                {(selectedMedia.title || selectedMedia.caption) && (
                  <div className="px-4 py-2.5 border-t border-white/[0.06] bg-[#0B0E14] flex flex-wrap items-baseline justify-between gap-2 text-xs">
                    <span className="font-medium text-white">{selectedMedia.title}</span>
                    {selectedMedia.caption && (
                      <span className="text-slate-400">{selectedMedia.caption}</span>
                    )}
                  </div>
                )}

                {orderedMedia.length > 1 && (
                  <div className="p-3 border-t border-white/[0.06] bg-[#080A0F] flex items-center gap-2 overflow-x-auto">
                    {orderedMedia.map((m) => {
                      const active = m.media_id === selectedMedia.media_id;
                      return (
                        <button
                          key={m.media_id}
                          type="button"
                          aria-pressed={active}
                          data-testid={`public-media-thumb-${m.media_id}`}
                          onClick={() => setActiveMediaId(m.media_id)}
                          className={`relative h-14 w-24 rounded-md overflow-hidden border shrink-0 transition cursor-pointer flex items-center justify-center bg-[#0B0E14] ${
                            active
                              ? 'border-cyan-400 ring-1 ring-cyan-400/50'
                              : 'border-white/[0.09] opacity-75 hover:opacity-100'
                          }`}
                        >
                          {m.kind === 'image' && m.url ? (
                            <img
                              src={m.url}
                              alt={m.title || tx('Media thumbnail', '媒体缩略图')}
                              className="w-full h-full object-cover"
                            />
                          ) : m.kind === 'video' ? (
                            <div className="flex flex-col items-center gap-0.5 text-[10px] font-mono text-cyan-300">
                              <Film className="w-4 h-4" />
                              {tx('Video', '视频')}
                            </div>
                          ) : (
                            <div className="flex flex-col items-center gap-0.5 text-[10px] font-mono text-violet-300">
                              <Box className="w-4 h-4" />
                              3D
                            </div>
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}
              </motion.section>
            )}

            {/* Description & Downloads Grid */}
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
              {project.description_markdown && (
                <section className="lg:col-span-7 exorig-panel rounded-lg p-5 space-y-2">
                  <h2 className="text-xs font-mono uppercase tracking-wider text-slate-400">
                    {tx('Overview', '项目简介')}
                  </h2>
                  <div className="text-sm text-slate-200 leading-relaxed whitespace-pre-wrap">
                    {project.description_markdown}
                  </div>
                </section>
              )}

              <section
                data-testid="public-downloads-section"
                className={`${
                  project.description_markdown ? 'lg:col-span-5' : 'lg:col-span-12'
                } exorig-panel rounded-lg overflow-hidden`}
              >
                <div className="px-4 py-3 border-b border-white/[0.07] bg-white/[0.015] flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <Download className="w-4 h-4 text-emerald-400" />
                    <h2 className="text-xs font-semibold text-white">
                      {tx('Downloads', '版本下载')}
                    </h2>
                  </div>
                  <span className="font-mono text-[11px] tabular-nums text-slate-500">
                    {isZh
                      ? `${project.releases.length} 个构建`
                      : `${project.releases.length} ${project.releases.length === 1 ? 'build' : 'builds'}`}
                  </span>
                </div>

                <div className="p-4 space-y-2.5">
                  {project.releases.length === 0 ? (
                    <div className="text-xs text-slate-500 text-center py-4">
                      {tx(
                        'No downloadable builds published yet.',
                        '暂未发布可供下载的客户端构建。',
                      )}
                    </div>
                  ) : (
                    project.releases.map((rel) => {
                      const pMeta = platformMeta[rel.platform] ?? platformMeta.other;
                      return (
                        <div
                          key={rel.release_id}
                          data-testid={`public-release-${rel.release_id}`}
                          className="exorig-well rounded-md p-3 space-y-2"
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div className="space-y-1 min-w-0">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span
                                  className={`px-1.5 py-0.5 rounded border text-[10px] font-mono ${pMeta.cls}`}
                                >
                                  {pMeta.label}
                                </span>
                                <span className="font-mono text-xs font-semibold text-white">
                                  v{rel.version.replace(/^v/i, '')}
                                </span>
                                {rel.label && (
                                  <span className="text-xs text-slate-300 truncate">
                                    {rel.label}
                                  </span>
                                )}
                              </div>
                              <div className="text-[11px] font-mono tabular-nums text-slate-400 truncate">
                                {isZh
                                  ? `${rel.filename} · ${formatFileSize(rel.size_bytes)} · ${rel.download_count} 次下载`
                                  : `${rel.filename} · ${formatFileSize(rel.size_bytes)} · ${rel.download_count} downloads`}
                              </div>
                            </div>

                            {rel.download_url && (
                              <a
                                href={rel.download_url}
                                data-testid={`public-download-link-${rel.release_id}`}
                                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-cyan-400 hover:bg-cyan-300 text-slate-950 font-semibold text-xs shrink-0 transition"
                              >
                                <Download className="w-3.5 h-3.5" />
                                {tx('Download', '下载')}
                              </a>
                            )}
                          </div>
                          {rel.release_notes && (
                            <p className="text-[11px] text-slate-400 leading-relaxed whitespace-pre-wrap border-t border-white/[0.06] pt-2">
                              {rel.release_notes}
                            </p>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
              </section>
            </div>

            {/* Updates / Changelog Timeline */}
            {publishedPosts.length > 0 && (
              <section
                data-testid="public-updates-section"
                className="exorig-panel rounded-lg overflow-hidden"
              >
                <div className="px-4 py-3 border-b border-white/[0.07] bg-white/[0.015] flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <FileText className="w-4 h-4 text-cyan-400" />
                    <h2 className="text-xs font-semibold text-white">
                      {tx('Updates & Changelog', '开发日志与更新记录')}
                    </h2>
                  </div>
                  <span className="font-mono text-[11px] tabular-nums text-slate-500">
                    {isZh
                      ? `${publishedPosts.length} 篇更新`
                      : `${publishedPosts.length} ${publishedPosts.length === 1 ? 'update' : 'updates'}`}
                  </span>
                </div>

                <div className="p-4 space-y-3">
                  {publishedPosts.map((post, idx) => {
                    const isExpanded =
                      expandedPostId === post.post_id || (expandedPostId === null && idx === 0);
                    const dateStr = post.published_at || post.updated_at || post.created_at;
                    const formattedDate = dateStr ? dateStr.slice(0, 10) : '';
                    return (
                      <article
                        key={post.post_id}
                        id={'update-' + post.slug}
                        data-testid={`public-post-${post.slug}`}
                        className="exorig-well rounded-md overflow-hidden"
                      >
                        <button
                          type="button"
                          aria-expanded={isExpanded}
                          data-testid={`public-post-toggle-${post.slug}`}
                          onClick={() => setExpandedPostId(isExpanded ? '__none__' : post.post_id)}
                          className="w-full px-4 py-3 flex items-start justify-between gap-3 text-left hover:bg-white/[0.02] transition cursor-pointer"
                        >
                          <div className="space-y-1 min-w-0">
                            <h3 className="text-sm font-semibold text-white">{post.title}</h3>
                            <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono text-slate-400">
                              {formattedDate && (
                                <span className="inline-flex items-center gap-1">
                                  <Calendar className="w-3 h-3 text-cyan-400" />
                                  {formattedDate}
                                </span>
                              )}
                              {post.author_label && (
                                <span className="text-slate-300">
                                  {isZh ? `作者：${post.author_label}` : `by ${post.author_label}`}
                                </span>
                              )}
                              {post.tags.map((t) => (
                                <span
                                  key={t}
                                  className="px-1.5 py-0.5 rounded bg-white/[0.04] border border-white/[0.08] text-[10px] text-slate-300"
                                >
                                  #{t}
                                </span>
                              ))}
                            </div>
                          </div>
                          <span className="text-slate-400 shrink-0 mt-0.5">
                            {isExpanded ? (
                              <ChevronUp className="w-4 h-4" />
                            ) : (
                              <ChevronDown className="w-4 h-4" />
                            )}
                          </span>
                        </button>

                        {isExpanded && (
                          <div
                            data-testid={`public-post-body-${post.slug}`}
                            className="px-4 pb-4 pt-2 border-t border-white/[0.06] space-y-3"
                          >
                            {post.cover_url && (
                              <img
                                src={post.cover_url}
                                alt={post.title}
                                className="w-full max-h-72 object-cover rounded-md border border-white/[0.08]"
                              />
                            )}
                            <div className="text-sm text-slate-200 leading-relaxed whitespace-pre-wrap">
                              {post.body_markdown}
                            </div>
                          </div>
                        )}
                      </article>
                    );
                  })}
                </div>
              </section>
            )}
          </div>
        ) : (
          /* Album Grid Home */
          <div data-testid="public-album-grid" className="space-y-6">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Layers className="w-4 h-4 text-cyan-400" />
                <h1 className="text-sm font-semibold tracking-tight text-white">
                  {tx('Published Projects', '已发布项目')}
                </h1>
              </div>
              <span className="text-xs font-mono tabular-nums text-slate-500">
                {isZh
                  ? `${site?.projects.length ?? 0} 个项目`
                  : `${site?.projects.length ?? 0} ${(site?.projects.length ?? 0) === 1 ? 'project' : 'projects'}`}
              </span>
            </div>

            {!site || site.projects.length === 0 ? (
              <div
                data-testid="public-album-empty"
                className="exorig-panel rounded-lg p-12 text-center space-y-2"
              >
                <Sparkles className="w-6 h-6 text-cyan-400/70 mx-auto" />
                <div className="text-sm font-semibold text-white">
                  {tx('No public projects yet', '暂无公开项目')}
                </div>
                <p className="text-xs text-slate-400">
                  {isZh
                    ? `@${handle} 暂未发布任何公开展示项目。`
                    : `@${handle} hasn't published any showcase projects yet.`}
                </p>
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
                {site.projects.map((card) => (
                  <button
                    key={card.slug}
                    type="button"
                    data-testid={`public-album-card-${card.slug}`}
                    onClick={() => navigateToSlug(card.slug)}
                    className="group text-left exorig-panel rounded-lg overflow-hidden hover:border-cyan-400/50 transition flex flex-col cursor-pointer"
                  >
                    <motion.div
                      layoutId={`showcase-cover-${card.slug}`}
                      transition={{ duration: DURATION_PANEL, ease: EXORIG_EASE }}
                      className="relative aspect-[16/10] w-full bg-[#090C12] overflow-hidden border-b border-white/[0.06]"
                    >
                      {card.cover_url ? (
                        <img
                          src={card.cover_url}
                          alt={card.title}
                          className="w-full h-full object-cover group-hover:scale-[1.03] transition-transform duration-300"
                        />
                      ) : (
                        <div className="w-full h-full flex flex-col items-center justify-center gap-2 bg-gradient-to-br from-cyan-400/[0.06] via-[#090C12] to-violet-500/[0.08] text-slate-500">
                          <ImageIcon className="w-6 h-6 text-slate-600" />
                          <span className="font-mono text-[10px] uppercase tracking-wider">
                            {card.slug}
                          </span>
                        </div>
                      )}
                      {card.latest_version && (
                        <span className="absolute top-2.5 right-2.5 px-2 py-0.5 rounded bg-black/75 border border-white/[0.14] font-mono text-[10px] text-cyan-200 backdrop-blur-sm">
                          v{card.latest_version.replace(/^v/i, '')}
                        </span>
                      )}
                    </motion.div>

                    <div className="p-4 flex-1 flex flex-col justify-between gap-3">
                      <div className="space-y-1.5">
                        <motion.h2
                          layoutId={`showcase-title-${card.slug}`}
                          transition={{ duration: DURATION_PANEL, ease: EXORIG_EASE }}
                          className="text-sm font-semibold text-white group-hover:text-cyan-200 transition"
                        >
                          {card.title}
                        </motion.h2>
                        {card.tagline && (
                          <p className="text-xs text-slate-400 line-clamp-2 leading-relaxed">
                            {card.tagline}
                          </p>
                        )}
                      </div>

                      <div className="space-y-2 pt-2 border-t border-white/[0.06]">
                        {card.tags.length > 0 && (
                          <div className="flex flex-wrap gap-1">
                            {card.tags.slice(0, 4).map((tag) => (
                              <span
                                key={tag}
                                className="px-1.5 py-0.5 rounded bg-white/[0.04] border border-white/[0.07] font-mono text-[10px] text-slate-400"
                              >
                                {tag}
                              </span>
                            ))}
                          </div>
                        )}

                        <div className="flex items-center justify-between gap-2 text-[10px] font-mono tabular-nums">
                          <div className="flex flex-wrap items-center gap-1">
                            {card.platforms.map((plat) => {
                              const meta = platformMeta[plat] ?? platformMeta.other;
                              return (
                                <span
                                  key={plat}
                                  className={`px-1.5 py-0.5 rounded border ${meta.cls}`}
                                >
                                  {meta.label}
                                </span>
                              );
                            })}
                          </div>
                          <span className="text-slate-500">
                            {isZh ? `${card.media_count} 项媒体` : `${card.media_count} media`}
                          </span>
                        </div>
                      </div>
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </main>

      {lightboxMedia && (
        <ArtworkViewer
          detail
          classic={!design}
          images={photos}
          index={photos.findIndex((m) => m.media_id === lightboxMedia)}
          onSelect={(index) => {
            setActiveMediaId(photos[index].media_id);
            setLightboxMedia(photos[index].media_id);
          }}
          onClose={() => setLightboxMedia(null)}
        />
      )}
    </LayoutGroup>
  );

  if (design && activeProfile) {
    return (
      <div data-testid="public-showcase-app">
        <SpaceFrame
          design={design}
          wallpaper={wallpaperImage(
            design,
            activeProfile,
            orderedMedia.find((m) => m.kind === 'image')?.url,
          )}
        >
          <SpaceHeader profile={activeProfile} onHome={() => navigateToSlug()} />
          {body}
          <SpaceFooter profile={activeProfile} />
        </SpaceFrame>
      </div>
    );
  }

  return (
    <div
      data-testid="public-showcase-app"
      className="min-h-screen bg-[#07090E] text-slate-100 flex flex-col"
    >
      {classicHeader}
      {body}
      <footer className="border-t border-white/[0.06] py-5 px-5 text-center text-[11px] font-mono text-slate-500">
        <a
          href="https://exorig.dev"
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1.5 hover:text-cyan-300 transition"
        >
          <ExoRigMark size={16} />
          {tx('Powered by ExoRig', '由 ExoRig 强力驱动')}
        </a>
      </footer>
    </div>
  );
};
