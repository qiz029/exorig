import React, { useEffect, useRef, useState } from 'react';
import {
  Box,
  Check,
  Copy,
  Download,
  ExternalLink,
  Film,
  Globe,
  Image as ImageIcon,
  Loader2,
  Package,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Star,
  Trash2,
  Upload,
} from 'lucide-react';
import type {
  Project,
  ProjectShowcaseRecord,
  ShowcaseMediaKind,
  ShowcaseOverviewResponse,
  ShowcaseReleasePlatform,
  TenantShowcaseProfile,
} from '../types/exorig';

interface ShowcaseManagerPanelProps {
  projects: Project[];
  activeProjectId?: string;
  onFetchOverview: () => Promise<ShowcaseOverviewResponse>;
  onUpdateProfile: (patch: {
    handle?: string;
    display_name?: string;
    bio?: string;
    website_url?: string;
  }) => Promise<{ profile: TenantShowcaseProfile; public_url: string }>;
  onSaveProjectShowcase: (
    projectId: string,
    patch: {
      published?: boolean;
      slug?: string;
      title?: string;
      tagline?: string;
      description_markdown?: string;
      tags?: string[];
      cover_media_id?: string;
    },
  ) => Promise<ProjectShowcaseRecord>;
  onUploadMedia?: (
    projectId: string,
    file: File,
    opts: { kind: ShowcaseMediaKind; title?: string; caption?: string; set_cover?: boolean },
  ) => Promise<ProjectShowcaseRecord>;
  onDeleteMedia?: (projectId: string, mediaId: string) => Promise<void>;
  onUploadRelease?: (
    projectId: string,
    file: File,
    opts: {
      version: string;
      platform: ShowcaseReleasePlatform;
      label?: string;
      release_notes?: string;
    },
  ) => Promise<ProjectShowcaseRecord>;
  onDeleteRelease?: (projectId: string, releaseId: string) => Promise<void>;
}

const PLATFORMS: Array<{ id: ShowcaseReleasePlatform; label: string }> = [
  { id: 'macos', label: 'macOS' },
  { id: 'windows', label: 'Windows' },
  { id: 'linux', label: 'Linux' },
  { id: 'web', label: 'Web' },
  { id: 'other', label: 'Other' },
];

function detectMediaKind(file: File): ShowcaseMediaKind {
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.mp4') || lower.endsWith('.webm') || file.type.startsWith('video/')) {
    return 'video';
  }
  if (lower.endsWith('.glb') || lower.endsWith('.gltf')) {
    return 'model';
  }
  return 'image';
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const ShowcaseManagerPanel: React.FC<ShowcaseManagerPanelProps> = ({
  projects,
  activeProjectId,
  onFetchOverview,
  onUpdateProfile,
  onSaveProjectShowcase,
  onUploadMedia,
  onDeleteMedia,
  onUploadRelease,
  onDeleteRelease,
}) => {
  const [overview, setOverview] = useState<ShowcaseOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [profileError, setProfileError] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [copiedUrl, setCopiedUrl] = useState(false);

  // Profile form drafts
  const [handleDraft, setHandleDraft] = useState('');
  const [displayNameDraft, setDisplayNameDraft] = useState('');
  const [bioDraft, setBioDraft] = useState('');
  const [websiteDraft, setWebsiteDraft] = useState('');

  // Selected project & editor drafts
  const [selectedProjectId, setSelectedProjectId] = useState<string>(
    activeProjectId || projects[0]?.project_id || '',
  );
  const [publishedDraft, setPublishedDraft] = useState(false);
  const [slugDraft, setSlugDraft] = useState('');
  const [titleDraft, setTitleDraft] = useState('');
  const [taglineDraft, setTaglineDraft] = useState('');
  const [descDraft, setDescDraft] = useState('');
  const [tagsDraft, setTagsDraft] = useState('');

  // Media upload drafts
  const [mediaTitleDraft, setMediaTitleDraft] = useState('');
  const [mediaCaptionDraft, setMediaCaptionDraft] = useState('');

  // Release upload drafts
  const [relVersionDraft, setRelVersionDraft] = useState('0.1.0');
  const [relPlatformDraft, setRelPlatformDraft] = useState<ShowcaseReleasePlatform>('macos');
  const [relLabelDraft, setRelLabelDraft] = useState('');
  const [relNotesDraft, setRelNotesDraft] = useState('');

  const sanitizeSlugFallback = (raw: string): string => {
    const cleaned = raw
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48)
      .replace(/-+$/g, '');
    return cleaned || 'project';
  };

  const fetchOverviewRef = useRef(onFetchOverview);
  fetchOverviewRef.current = onFetchOverview;

  const hydrateProjectDrafts = (
    projId: string,
    records: ProjectShowcaseRecord[],
  ) => {
    const rec = records.find((r) => r.project_id === projId);
    const meta = projects.find((p) => p.project_id === projId);
    setPublishedDraft(Boolean(rec?.published));
    setSlugDraft(
      rec?.slug ||
        sanitizeSlugFallback(meta?.slug || meta?.name || projId),
    );
    setTitleDraft(rec?.title || meta?.name || '');
    setTaglineDraft(rec?.tagline || meta?.description || '');
    setDescDraft(rec?.description_markdown || '');
    setTagsDraft((rec?.tags ?? []).join(', '));
  };

  const refresh = async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await fetchOverviewRef.current();
      setOverview(data);
      setHandleDraft(data.profile.handle || '');
      setDisplayNameDraft(data.profile.display_name || '');
      setBioDraft(data.profile.bio || '');
      setWebsiteDraft(data.profile.website_url || '');
      const targetProj =
        selectedProjectId ||
        activeProjectId ||
        data.projects[0]?.project_id ||
        projects[0]?.project_id ||
        '';
      if (targetProj) {
        setSelectedProjectId(targetProj);
        hydrateProjectDrafts(targetProj, data.projects);
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to load showcase settings');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void refresh();
    // Mount-only initial fetch; parent ConsoleShell re-renders on poll ticks
    // and passes fresh arrow callbacks that must not reset user form drafts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const activeRecord: ProjectShowcaseRecord | undefined = overview?.projects.find(
    (p) => p.project_id === selectedProjectId,
  );

  const handleSelectProject = (projId: string) => {
    setSelectedProjectId(projId);
    hydrateProjectDrafts(projId, overview?.projects ?? []);
  };

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusyKey('profile');
    setProfileError(null);
    try {
      const updated = await onUpdateProfile({
        handle: handleDraft.trim().toLowerCase(),
        display_name: displayNameDraft.trim(),
        bio: bioDraft.trim(),
        website_url: websiteDraft.trim(),
      });
      setOverview((prev) =>
        prev
          ? { ...prev, profile: updated.profile, public_url: updated.public_url }
          : { profile: updated.profile, public_url: updated.public_url, projects: [] },
      );
      setHandleDraft(updated.profile.handle);
    } catch (err: unknown) {
      setProfileError(err instanceof Error ? err.message : 'Failed to save profile');
    } finally {
      setBusyKey(null);
    }
  };

  const handleSaveProject = async (
    e: React.FormEvent,
    overridePublished?: boolean,
  ) => {
    e.preventDefault();
    if (!selectedProjectId) return;
    setBusyKey('project');
    setError(null);
    const nextPublished = overridePublished !== undefined ? overridePublished : publishedDraft;
    const parsedTags = tagsDraft
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    try {
      const saved = await onSaveProjectShowcase(selectedProjectId, {
        published: nextPublished,
        slug: slugDraft.trim().toLowerCase(),
        title: titleDraft.trim(),
        tagline: taglineDraft.trim(),
        description_markdown: descDraft.trim(),
        tags: parsedTags,
      });
      setPublishedDraft(saved.published);
      setOverview((prev) =>
        prev
          ? {
              ...prev,
              projects: [
                ...prev.projects.filter((p) => p.project_id !== saved.project_id),
                saved,
              ],
            }
          : prev,
      );
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to save project showcase');
    } finally {
      setBusyKey(null);
    }
  };

  const handleTogglePublished = async () => {
    if (!selectedProjectId) return;
    const next = !publishedDraft;
    setPublishedDraft(next);
    setBusyKey('publish');
    setError(null);
    try {
      const saved = await onSaveProjectShowcase(selectedProjectId, {
        published: next,
        slug: slugDraft.trim().toLowerCase() || undefined,
        title: titleDraft.trim() || undefined,
      });
      setOverview((prev) =>
        prev
          ? {
              ...prev,
              projects: [
                ...prev.projects.filter((p) => p.project_id !== saved.project_id),
                saved,
              ],
            }
          : prev,
      );
    } catch (err: unknown) {
      setPublishedDraft(!next);
      setError(err instanceof Error ? err.message : 'Failed to update publish state');
    } finally {
      setBusyKey(null);
    }
  };

  const handleMediaFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !selectedProjectId || !onUploadMedia) return;
    setBusyKey('media-upload');
    setError(null);
    try {
      const updated = await onUploadMedia(selectedProjectId, file, {
        kind: detectMediaKind(file),
        title: mediaTitleDraft.trim() || file.name,
        caption: mediaCaptionDraft.trim() || undefined,
      });
      setMediaTitleDraft('');
      setMediaCaptionDraft('');
      setOverview((prev) =>
        prev
          ? {
              ...prev,
              projects: [
                ...prev.projects.filter((p) => p.project_id !== updated.project_id),
                updated,
              ],
            }
          : prev,
      );
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Media upload failed');
    } finally {
      setBusyKey(null);
      e.target.value = '';
    }
  };

  const handleReleaseFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !selectedProjectId || !onUploadRelease) return;
    if (!relVersionDraft.trim()) {
      setError('Release version is required before uploading a build.');
      return;
    }
    setBusyKey('release-upload');
    setError(null);
    try {
      const updated = await onUploadRelease(selectedProjectId, file, {
        version: relVersionDraft.trim(),
        platform: relPlatformDraft,
        label: relLabelDraft.trim() || undefined,
        release_notes: relNotesDraft.trim() || undefined,
      });
      setRelLabelDraft('');
      setRelNotesDraft('');
      setOverview((prev) =>
        prev
          ? {
              ...prev,
              projects: [
                ...prev.projects.filter((p) => p.project_id !== updated.project_id),
                updated,
              ],
            }
          : prev,
      );
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Release upload failed');
    } finally {
      setBusyKey(null);
      e.target.value = '';
    }
  };

  const handleSetCover = async (mediaId: string) => {
    if (!selectedProjectId) return;
    setBusyKey(`cover:${mediaId}`);
    try {
      const saved = await onSaveProjectShowcase(selectedProjectId, {
        cover_media_id: mediaId,
      });
      setOverview((prev) =>
        prev
          ? {
              ...prev,
              projects: [
                ...prev.projects.filter((p) => p.project_id !== saved.project_id),
                saved,
              ],
            }
          : prev,
      );
    } finally {
      setBusyKey(null);
    }
  };

  const publicUrl =
    overview?.public_url ||
    (handleDraft ? `https://${handleDraft}.exorig.dev` : 'https://exorig.dev');

  const handleCopyUrl = async () => {
    try {
      await navigator.clipboard?.writeText(publicUrl);
    } catch {
      // clipboard unavailable
    }
    setCopiedUrl(true);
    setTimeout(() => setCopiedUrl(false), 1800);
  };

  return (
    <div data-testid="showcase-manager-panel" className="space-y-4">
      {/* Live Public URL Hero */}
      <section className="exorig-command-hero rounded-lg px-5 py-4 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3 min-w-0">
          <div className="h-9 w-9 rounded-md bg-cyan-400/12 border border-cyan-400/35 flex items-center justify-center text-cyan-300 shrink-0">
            <Globe className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-semibold text-white tracking-tight">
                Public Project Showcase
              </h2>
              <span className="px-1.5 py-0.5 rounded bg-emerald-500/12 border border-emerald-500/35 font-mono text-[10px] text-emerald-300">
                Subdomain Live
              </span>
            </div>
            <div
              data-testid="showcase-public-url"
              className="font-mono text-xs text-cyan-300 truncate mt-0.5"
            >
              {publicUrl}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void handleCopyUrl()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-white/[0.1] bg-white/[0.04] hover:bg-white/[0.08] text-xs font-medium text-slate-200 cursor-pointer"
          >
            {copiedUrl ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5 text-cyan-400" />}
            {copiedUrl ? 'Copied' : 'Copy URL'}
          </button>
          <a
            href={publicUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-cyan-400 hover:bg-cyan-300 text-slate-950 font-semibold text-xs transition"
          >
            Open Public Page
            <ExternalLink className="w-3.5 h-3.5" />
          </a>
          <button
            type="button"
            onClick={() => void refresh()}
            title="Refresh showcase"
            className="p-1.5 rounded-md border border-white/[0.08] bg-white/[0.03] hover:bg-white/[0.07] text-slate-400 hover:text-white cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" />
          </button>
        </div>
      </section>

      {error && (
        <div className="rounded-md border border-rose-500/35 bg-rose-500/[0.08] px-4 py-2.5 text-xs text-rose-200 flex items-center gap-2">
          <ShieldAlert className="w-4 h-4 text-rose-400 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {loading && !overview ? (
        <div className="exorig-panel rounded-lg p-8 flex items-center justify-center gap-2 text-xs font-mono text-slate-400">
          <Loader2 className="w-4 h-4 text-cyan-400 animate-spin" />
          <span>Loading showcase configuration...</span>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
          {/* Left: Site Profile Form */}
          <section className="lg:col-span-4 exorig-panel rounded-lg overflow-hidden">
            <div className="px-4 py-3 border-b border-white/[0.07] bg-white/[0.015] flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-cyan-400" />
              <h3 className="text-xs font-semibold text-white">Creator Site Profile</h3>
            </div>

            <form
              data-testid="showcase-profile-form"
              onSubmit={(e) => void handleSaveProfile(e)}
              className="p-4 space-y-3 text-xs"
            >
              {profileError && (
                <div
                  data-testid="showcase-profile-error"
                  className="rounded-md border border-rose-500/35 bg-rose-500/[0.08] px-3 py-2 text-[11px] text-rose-200"
                >
                  {profileError}
                </div>
              )}

              <label className="block space-y-1">
                <span className="text-slate-300 font-medium">Public Subdomain Handle</span>
                <div className="flex items-center rounded-md bg-[#080A0F] border border-white/[0.1] overflow-hidden focus-within:border-cyan-400/70">
                  <input
                    type="text"
                    data-testid="showcase-handle-input"
                    aria-label="Showcase Handle"
                    value={handleDraft}
                    onChange={(e) => setHandleDraft(e.target.value)}
                    placeholder="your-handle"
                    className="flex-1 min-w-0 px-2.5 py-1.5 bg-transparent font-mono text-white focus:outline-none"
                  />
                  <span className="px-2.5 py-1.5 bg-white/[0.03] border-l border-white/[0.08] font-mono text-[11px] text-slate-400">
                    .exorig.dev
                  </span>
                </div>
              </label>

              <label className="block space-y-1">
                <span className="text-slate-300 font-medium">Display Name</span>
                <input
                  type="text"
                  aria-label="Display Name"
                  value={displayNameDraft}
                  onChange={(e) => setDisplayNameDraft(e.target.value)}
                  placeholder="Studio or Creator Name"
                  className="w-full px-3 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] text-white focus:outline-none focus:border-cyan-400/70"
                />
              </label>

              <label className="block space-y-1">
                <span className="text-slate-300 font-medium">Bio</span>
                <textarea
                  rows={3}
                  aria-label="Creator Bio"
                  value={bioDraft}
                  onChange={(e) => setBioDraft(e.target.value)}
                  placeholder="Short description shown on your public album header"
                  className="w-full px-3 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] text-white focus:outline-none focus:border-cyan-400/70"
                />
              </label>

              <label className="block space-y-1">
                <span className="text-slate-300 font-medium">Website URL (optional)</span>
                <input
                  type="text"
                  aria-label="Website URL"
                  value={websiteDraft}
                  onChange={(e) => setWebsiteDraft(e.target.value)}
                  placeholder="https://example.com"
                  className="w-full px-3 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] font-mono text-white focus:outline-none focus:border-cyan-400/70"
                />
              </label>

              <button
                type="submit"
                disabled={busyKey === 'profile'}
                className="w-full py-2 rounded-md bg-cyan-400 hover:bg-cyan-300 disabled:opacity-40 text-slate-950 font-semibold text-xs cursor-pointer"
              >
                {busyKey === 'profile' ? 'Saving Profile...' : 'Save Site Profile'}
              </button>
            </form>
          </section>

          {/* Right: Project Showcase Editor, Media & Releases */}
          <section className="lg:col-span-8 exorig-panel rounded-lg overflow-hidden">
            <div className="px-4 py-3 border-b border-white/[0.07] bg-white/[0.015] flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <span className="text-xs font-semibold text-white">Project Showcase Editor</span>
                <select
                  aria-label="Select project to edit showcase"
                  value={selectedProjectId}
                  onChange={(e) => handleSelectProject(e.target.value)}
                  className="px-2.5 py-1 rounded-md bg-[#080A0F] border border-white/[0.1] font-mono text-xs text-slate-100 focus:outline-none focus:border-cyan-400/70"
                >
                  {(projects.length > 0
                    ? projects.map((p) => ({ id: p.project_id, name: p.name }))
                    : (overview?.projects ?? []).map((p) => ({
                        id: p.project_id,
                        name: p.title || p.project_id,
                      }))
                  ).map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name}
                    </option>
                  ))}
                </select>
              </div>

              <button
                type="button"
                data-testid="showcase-publish-toggle"
                aria-pressed={publishedDraft}
                disabled={busyKey === 'publish' || !selectedProjectId}
                onClick={() => void handleTogglePublished()}
                className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-md border text-xs font-mono transition cursor-pointer ${
                  publishedDraft
                    ? 'bg-emerald-500/15 border-emerald-400/50 text-emerald-200'
                    : 'bg-white/[0.04] border-white/[0.12] text-slate-300 hover:text-white'
                }`}
              >
                <span
                  className={`h-2 w-2 rounded-full ${
                    publishedDraft ? 'bg-emerald-400' : 'bg-slate-500'
                  }`}
                />
                {publishedDraft ? 'Published (Public)' : 'Draft (Private)'}
              </button>
            </div>

            <div className="p-4 space-y-5 text-xs">
              {/* Metadata Form */}
              <form
                data-testid="showcase-project-form"
                onSubmit={(e) => void handleSaveProject(e)}
                className="space-y-3"
              >
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <label className="block space-y-1">
                    <span className="text-slate-300 font-medium">Project Title</span>
                    <input
                      type="text"
                      aria-label="Project Showcase Title"
                      value={titleDraft}
                      onChange={(e) => setTitleDraft(e.target.value)}
                      placeholder="Project title"
                      className="w-full px-3 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] text-white focus:outline-none focus:border-cyan-400/70"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-slate-300 font-medium">Public URL Slug</span>
                    <input
                      type="text"
                      data-testid="showcase-project-slug-input"
                      aria-label="Project Showcase Slug"
                      value={slugDraft}
                      onChange={(e) => setSlugDraft(e.target.value)}
                      placeholder="my-project"
                      className="w-full px-3 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] font-mono text-white focus:outline-none focus:border-cyan-400/70"
                    />
                  </label>
                </div>

                <label className="block space-y-1">
                  <span className="text-slate-300 font-medium">Tagline</span>
                  <input
                    type="text"
                    aria-label="Project Tagline"
                    value={taglineDraft}
                    onChange={(e) => setTaglineDraft(e.target.value)}
                    placeholder="One-line summary shown on the album card"
                    className="w-full px-3 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] text-white focus:outline-none focus:border-cyan-400/70"
                  />
                </label>

                <label className="block space-y-1">
                  <span className="text-slate-300 font-medium">Description (Markdown)</span>
                  <textarea
                    rows={4}
                    aria-label="Project Description"
                    value={descDraft}
                    onChange={(e) => setDescDraft(e.target.value)}
                    placeholder="Describe highlights, controls, architecture, or release notes..."
                    className="w-full px-3 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] text-white focus:outline-none focus:border-cyan-400/70"
                  />
                </label>

                <div className="flex flex-wrap items-end gap-3">
                  <label className="flex-1 min-w-[200px] block space-y-1">
                    <span className="text-slate-300 font-medium">Tags (comma-separated)</span>
                    <input
                      type="text"
                      aria-label="Project Tags"
                      value={tagsDraft}
                      onChange={(e) => setTagsDraft(e.target.value)}
                      placeholder="desktop, cli, 3d"
                      className="w-full px-3 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] font-mono text-white focus:outline-none focus:border-cyan-400/70"
                    />
                  </label>
                  <button
                    type="submit"
                    disabled={busyKey === 'project' || !selectedProjectId}
                    className="px-4 py-1.5 rounded-md bg-cyan-400 hover:bg-cyan-300 disabled:opacity-40 text-slate-950 font-semibold cursor-pointer"
                  >
                    {busyKey === 'project' ? 'Saving...' : 'Save Showcase Details'}
                  </button>
                </div>
              </form>

              {/* Media Gallery Manager */}
              <div className="pt-4 border-t border-white/[0.07] space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 font-semibold text-white">
                    <ImageIcon className="w-4 h-4 text-cyan-400" />
                    <span>Media Gallery (Images, MP4, GLB)</span>
                  </div>
                  <span className="font-mono text-[11px] text-slate-500">
                    {activeRecord?.media.length ?? 0} items
                  </span>
                </div>

                {onUploadMedia && (
                  <div className="exorig-well rounded-md p-3 flex flex-wrap items-center gap-2">
                    <input
                      type="text"
                      aria-label="Media Title"
                      value={mediaTitleDraft}
                      onChange={(e) => setMediaTitleDraft(e.target.value)}
                      placeholder="Optional title"
                      className="flex-1 min-w-[140px] px-2.5 py-1.5 rounded bg-[#080A0F] border border-white/[0.1] text-white"
                    />
                    <input
                      type="text"
                      aria-label="Media Caption"
                      value={mediaCaptionDraft}
                      onChange={(e) => setMediaCaptionDraft(e.target.value)}
                      placeholder="Optional caption"
                      className="flex-1 min-w-[160px] px-2.5 py-1.5 rounded bg-[#080A0F] border border-white/[0.1] text-white"
                    />
                    <label className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-white/[0.06] hover:bg-white/[0.12] border border-white/[0.12] text-slate-100 font-medium cursor-pointer">
                      <Upload className="w-3.5 h-3.5 text-cyan-400" />
                      {busyKey === 'media-upload' ? 'Uploading...' : 'Upload Media'}
                      <input
                        type="file"
                        accept="image/*,video/mp4,video/webm,.glb,.gltf"
                        disabled={busyKey === 'media-upload'}
                        onChange={(e) => void handleMediaFileChange(e)}
                        className="hidden"
                      />
                    </label>
                  </div>
                )}

                {(activeRecord?.media.length ?? 0) > 0 && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-2.5">
                    {activeRecord!.media.map((m) => {
                      const isCover = activeRecord!.cover_media_id === m.media_id;
                      return (
                        <div
                          key={m.media_id}
                          data-testid={`manager-media-${m.media_id}`}
                          className="exorig-well rounded-md overflow-hidden flex flex-col"
                        >
                          <div className="h-24 bg-[#07090E] flex items-center justify-center overflow-hidden">
                            {m.kind === 'image' ? (
                              m.url ? (
                                <img
                                  src={m.url}
                                  alt={m.title || 'Media'}
                                  className="w-full h-full object-cover"
                                />
                              ) : (
                                <ImageIcon
                                  data-testid={`manager-media-image-icon-${m.media_id}`}
                                  className="w-6 h-6 text-emerald-400"
                                />
                              )
                            ) : m.kind === 'video' ? (
                              <Film
                                data-testid={`manager-media-video-icon-${m.media_id}`}
                                className="w-6 h-6 text-cyan-400"
                              />
                            ) : (
                              <Box
                                data-testid={`manager-media-model-icon-${m.media_id}`}
                                className="w-6 h-6 text-violet-400"
                              />
                            )}
                          </div>
                          <div className="p-2 flex items-center justify-between gap-1.5 border-t border-white/[0.06]">
                            <span className="truncate font-mono text-[10px] text-slate-200">
                              {m.title || m.media_id}
                            </span>
                            <div className="flex items-center gap-1 shrink-0">
                              <button
                                type="button"
                                onClick={() => void handleSetCover(m.media_id)}
                                title="Set as album cover"
                                className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border text-[10px] cursor-pointer ${
                                  isCover
                                    ? 'bg-amber-500/15 border-amber-400/50 text-amber-200'
                                    : 'bg-white/[0.03] border-white/[0.09] text-slate-400 hover:text-white'
                                }`}
                              >
                                <Star className="w-2.5 h-2.5" />
                                {isCover ? 'Cover' : 'Set Cover'}
                              </button>
                              {onDeleteMedia && (
                                <button
                                  type="button"
                                  aria-label={`Delete media ${m.media_id}`}
                                  onClick={() => {
                                    void onDeleteMedia(selectedProjectId, m.media_id).then(() =>
                                      setOverview((prev) =>
                                        prev
                                          ? {
                                              ...prev,
                                              projects: prev.projects.map((p) =>
                                                p.project_id === selectedProjectId
                                                  ? {
                                                      ...p,
                                                      media: p.media.filter(
                                                        (x) => x.media_id !== m.media_id,
                                                      ),
                                                    }
                                                  : p,
                                              ),
                                            }
                                          : prev,
                                      ),
                                    );
                                  }}
                                  className="p-1 rounded hover:bg-rose-500/15 text-slate-400 hover:text-rose-300 cursor-pointer"
                                >
                                  <Trash2 className="w-3 h-3" />
                                </button>
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Client Releases Manager */}
              <div className="pt-4 border-t border-white/[0.07] space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 font-semibold text-white">
                    <Package className="w-4 h-4 text-emerald-400" />
                    <span>Downloadable Client Builds</span>
                  </div>
                  <span className="font-mono text-[11px] text-slate-500">
                    {activeRecord?.releases.length ?? 0} builds
                  </span>
                </div>

                {onUploadRelease && (
                  <div className="exorig-well rounded-md p-3 space-y-2">
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                      <input
                        type="text"
                        aria-label="Release Version"
                        value={relVersionDraft}
                        onChange={(e) => setRelVersionDraft(e.target.value)}
                        placeholder="0.1.0"
                        className="px-2.5 py-1.5 rounded bg-[#080A0F] border border-white/[0.1] font-mono text-white"
                      />
                      <select
                        aria-label="Release Platform"
                        value={relPlatformDraft}
                        onChange={(e) =>
                          setRelPlatformDraft(e.target.value as ShowcaseReleasePlatform)
                        }
                        className="px-2.5 py-1.5 rounded bg-[#080A0F] border border-white/[0.1] font-mono text-white"
                      >
                        {PLATFORMS.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.label}
                          </option>
                        ))}
                      </select>
                      <input
                        type="text"
                        aria-label="Release Label"
                        value={relLabelDraft}
                        onChange={(e) => setRelLabelDraft(e.target.value)}
                        placeholder="Label (e.g. Apple Silicon)"
                        className="px-2.5 py-1.5 rounded bg-[#080A0F] border border-white/[0.1] text-white"
                      />
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        type="text"
                        aria-label="Release Notes"
                        value={relNotesDraft}
                        onChange={(e) => setRelNotesDraft(e.target.value)}
                        placeholder="Optional release notes"
                        className="flex-1 min-w-[200px] px-2.5 py-1.5 rounded bg-[#080A0F] border border-white/[0.1] text-white"
                      />
                      <label className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-400/40 text-emerald-200 font-medium cursor-pointer">
                        <Upload className="w-3.5 h-3.5" />
                        {busyKey === 'release-upload' ? 'Uploading...' : 'Upload Build'}
                        <input
                          type="file"
                          disabled={busyKey === 'release-upload'}
                          onChange={(e) => void handleReleaseFileChange(e)}
                          className="hidden"
                        />
                      </label>
                    </div>
                  </div>
                )}

                {(activeRecord?.releases.length ?? 0) > 0 && (
                  <div className="space-y-2">
                    {activeRecord!.releases.map((rel) => (
                      <div
                        key={rel.release_id}
                        data-testid={`manager-release-${rel.release_id}`}
                        className="exorig-well rounded-md px-3 py-2 flex flex-wrap items-center justify-between gap-2"
                      >
                        <div className="font-mono text-[11px] flex flex-wrap items-center gap-2">
                          <span className="px-1.5 py-0.5 rounded bg-white/[0.06] text-cyan-300 uppercase">
                            {rel.platform}
                          </span>
                          <span className="font-semibold text-white">v{rel.version}</span>
                          <span className="text-slate-300">{rel.filename}</span>
                          <span className="text-slate-500">
                            {formatBytes(rel.size_bytes)} · {rel.download_count} downloads
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5">
                          {rel.download_url && (
                            <a
                              href={rel.download_url}
                              className="p-1 rounded hover:bg-white/[0.07] text-cyan-400"
                              title="Download build"
                            >
                              <Download className="w-3.5 h-3.5" />
                            </a>
                          )}
                          {onDeleteRelease && (
                            <button
                              type="button"
                              aria-label={`Delete release ${rel.release_id}`}
                              onClick={() => {
                                void onDeleteRelease(selectedProjectId, rel.release_id).then(() =>
                                  setOverview((prev) =>
                                    prev
                                      ? {
                                          ...prev,
                                          projects: prev.projects.map((p) =>
                                            p.project_id === selectedProjectId
                                              ? {
                                                  ...p,
                                                  releases: p.releases.filter(
                                                    (x) => x.release_id !== rel.release_id,
                                                  ),
                                                }
                                              : p,
                                          ),
                                        }
                                      : prev,
                                  ),
                                );
                              }}
                              className="p-1 rounded hover:bg-rose-500/15 text-slate-400 hover:text-rose-300 cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </section>
        </div>
      )}
    </div>
  );
};
