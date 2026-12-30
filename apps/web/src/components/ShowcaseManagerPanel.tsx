import React, { useEffect, useRef, useState } from 'react';
import { motion } from 'motion/react';
import { DURATION_PANEL, EXORIG_EASE } from './MotionPrimitives';
import { DesignEditor, type DesignSession } from './showcase/DesignEditor';
import { HorizonArt } from './showcase/HorizonArt';
import { ProjectChoice } from './showcase/EditorControls';
import { useI18n } from '../i18n/I18nContext';
import {
  ArrowLeft,
  ArrowRight,
  Bot,
  Box,
  Check,
  CheckCircle2,
  Copy,
  Download,
  ExternalLink,
  FileText,
  Film,
  Globe,
  Image as ImageIcon,
  Loader2,
  Package,
  Palette,
  Pencil,
  UserRound,
  PanelsTopLeft,
  Plus,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Star,
  Trash2,
  Upload,
} from 'lucide-react';
import type {
  AgentPublishMode,
  Project,
  ProjectShowcaseRecord,
  ShowcaseDesignChange,
  ShowcaseDesignState,
  ShowcaseMediaKind,
  ShowcaseOverviewResponse,
  ShowcasePost,
  ShowcaseProfileAssetSlot,
  ShowcaseReleasePlatform,
  TenantShowcaseProfile,
} from '../types/exorig';

interface ShowcaseManagerPanelProps {
  projects: Project[];
  activeProjectId?: string;
  onFetchOverview: () => Promise<ShowcaseOverviewResponse>;
  designSession?: DesignSession;
  onChangeDesign?: (change: ShowcaseDesignChange) => Promise<ShowcaseDesignState>;
  onUpdateProfile: (patch: {
    handle?: string;
    display_name?: string;
    bio?: string;
    website_url?: string;
  }) => Promise<{ profile: TenantShowcaseProfile; public_url: string }>;
  onUploadProfileAsset?: (
    slot: ShowcaseProfileAssetSlot,
    file: File,
  ) => Promise<{ profile: TenantShowcaseProfile; public_url: string }>;
  onDeleteProfileAsset?: (
    slot: ShowcaseProfileAssetSlot,
  ) => Promise<{ profile: TenantShowcaseProfile; public_url: string }>;
  onSaveProjectShowcase: (
    projectId: string,
    patch: {
      published?: boolean;
      agent_publish_mode?: AgentPublishMode;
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
  onReorderMedia?: (
    projectId: string,
    mediaIds: string[],
  ) => Promise<ProjectShowcaseRecord>;
  onApproveMedia?: (
    projectId: string,
    mediaId: string,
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
  onApproveRelease?: (
    projectId: string,
    releaseId: string,
  ) => Promise<ProjectShowcaseRecord>;
  onDeleteRelease?: (projectId: string, releaseId: string) => Promise<void>;
  onCreatePost?: (
    projectId: string,
    input: {
      title: string;
      slug?: string;
      body_markdown: string;
      status: 'draft' | 'published';
      cover_media_id?: string;
      tags?: string[];
    },
  ) => Promise<{ post: ShowcasePost; showcase?: ProjectShowcaseRecord }>;
  onUpdatePost?: (
    projectId: string,
    postId: string,
    patch: {
      title?: string;
      slug?: string;
      body_markdown?: string;
      status?: 'draft' | 'published';
      cover_media_id?: string | null;
      tags?: string[];
    },
  ) => Promise<{ post: ShowcasePost; showcase?: ProjectShowcaseRecord }>;
  onDeletePost?: (projectId: string, postId: string) => Promise<void>;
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
  onChangeDesign,
  designSession,
  onUpdateProfile,
  onUploadProfileAsset,
  onDeleteProfileAsset,
  onSaveProjectShowcase,
  onUploadMedia,
  onReorderMedia,
  onApproveMedia,
  onDeleteMedia,
  onUploadRelease,
  onApproveRelease,
  onDeleteRelease,
  onCreatePost,
  onUpdatePost,
  onDeletePost,
}) => {
  const { tx } = useI18n();
  const txRef = useRef(tx);
  txRef.current = tx;

  const [overview, setOverview] = useState<ShowcaseOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [profileError, setProfileError] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [copiedUrl, setCopiedUrl] = useState(false);

  const [page, setPage] = useState<'design' | 'profile' | 'projects'>('design');
  const [projectTab, setProjectTab] = useState<'details' | 'media' | 'releases' | 'posts'>(
    'details',
  );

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
  const [agentPolicyDraft, setAgentPolicyDraft] = useState<AgentPublishMode>('disabled');
  const [slugDraft, setSlugDraft] = useState('');
  const [titleDraft, setTitleDraft] = useState('');
  const [taglineDraft, setTaglineDraft] = useState('');
  const [descDraft, setDescDraft] = useState('');
  const [tagsDraft, setTagsDraft] = useState('');

  // Media upload & reorder drafts
  const [mediaTitleDraft, setMediaTitleDraft] = useState('');
  const [mediaCaptionDraft, setMediaCaptionDraft] = useState('');
  const [draggingMediaId, setDraggingMediaId] = useState<string | null>(null);

  // Release upload drafts
  const [relVersionDraft, setRelVersionDraft] = useState('0.1.0');
  const [relPlatformDraft, setRelPlatformDraft] = useState<ShowcaseReleasePlatform>('macos');
  const [relLabelDraft, setRelLabelDraft] = useState('');
  const [relNotesDraft, setRelNotesDraft] = useState('');

  // Devlog / Updates post editor drafts
  const [editingPostId, setEditingPostId] = useState<string | null>(null);
  const [postTitleDraft, setPostTitleDraft] = useState('');
  const [postSlugDraft, setPostSlugDraft] = useState('');
  const [postBodyDraft, setPostBodyDraft] = useState('');
  const [postTagsDraft, setPostTagsDraft] = useState('');
  const [postCoverDraft, setPostCoverDraft] = useState('');
  const [postStatusDraft, setPostStatusDraft] = useState<'draft' | 'published'>('published');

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
    setAgentPolicyDraft(rec?.agent_publish_mode ?? 'disabled');
    setSlugDraft(
      rec?.slug ||
        sanitizeSlugFallback(meta?.slug || meta?.name || projId),
    );
    setTitleDraft(rec?.title || meta?.name || '');
    setTaglineDraft(rec?.tagline || meta?.description || '');
    setDescDraft(rec?.description_markdown || '');
    setTagsDraft((rec?.tags ?? []).join(', '));
    setEditingPostId(null);
    setPostTitleDraft('');
    setPostSlugDraft('');
    setPostBodyDraft('');
    setPostTagsDraft('');
    setPostCoverDraft('');
    setPostStatusDraft('published');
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
      setError(err instanceof Error ? err.message : txRef.current('Failed to load showcase settings', '加载公开展示页配置失败'));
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
      setProfileError(err instanceof Error ? err.message : tx('Failed to save profile', '保存主页资料失败'));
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
        agent_publish_mode: agentPolicyDraft,
        slug: slugDraft.trim().toLowerCase(),
        title: titleDraft.trim(),
        tagline: taglineDraft.trim(),
        description_markdown: descDraft.trim(),
        tags: parsedTags,
      });
      setPublishedDraft(saved.published);
      if (saved.agent_publish_mode) setAgentPolicyDraft(saved.agent_publish_mode);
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
      setError(err instanceof Error ? err.message : tx('Failed to save project showcase', '保存项目展示配置失败'));
    } finally {
      setBusyKey(null);
    }
  };

  const replaceProjectInOverview = (saved: ProjectShowcaseRecord) => {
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
  };

  const handleProfileAssetUpload = async (
    slot: ShowcaseProfileAssetSlot,
    e: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const file = e.target.files?.[0];
    if (!file || !onUploadProfileAsset) return;
    setBusyKey(`profile-asset:${slot}`);
    setProfileError(null);
    try {
      const updated = await onUploadProfileAsset(slot, file);
      setOverview((prev) =>
        prev
          ? { ...prev, profile: updated.profile, public_url: updated.public_url }
          : { profile: updated.profile, public_url: updated.public_url, projects: [] },
      );
    } catch (err: unknown) {
      setProfileError(
        err instanceof Error
          ? err.message
          : tx(`Failed to upload ${slot}`, slot === 'avatar' ? '上传头像失败' : '上传横幅失败'),
      );
    } finally {
      setBusyKey(null);
      e.target.value = '';
    }
  };

  const handleProfileAssetDelete = async (slot: ShowcaseProfileAssetSlot) => {
    if (!onDeleteProfileAsset) return;
    setBusyKey(`profile-asset:${slot}`);
    setProfileError(null);
    try {
      const updated = await onDeleteProfileAsset(slot);
      setOverview((prev) =>
        prev
          ? { ...prev, profile: updated.profile, public_url: updated.public_url }
          : { profile: updated.profile, public_url: updated.public_url, projects: [] },
      );
    } catch (err: unknown) {
      setProfileError(
        err instanceof Error
          ? err.message
          : tx(`Failed to remove ${slot}`, slot === 'avatar' ? '移除头像失败' : '移除横幅失败'),
      );
    } finally {
      setBusyKey(null);
    }
  };

  const handleAgentPolicyChange = async (mode: AgentPublishMode) => {
    if (!selectedProjectId) return;
    const prevMode = agentPolicyDraft;
    setAgentPolicyDraft(mode);
    setBusyKey('agent-policy');
    setError(null);
    try {
      const saved = await onSaveProjectShowcase(selectedProjectId, {
        agent_publish_mode: mode,
      });
      replaceProjectInOverview(saved);
    } catch (err: unknown) {
      setAgentPolicyDraft(prevMode);
      setError(err instanceof Error ? err.message : tx('Failed to update agent publish policy', '更新 Agent 发布策略失败'));
    } finally {
      setBusyKey(null);
    }
  };

  const orderedMedia = activeRecord
    ? [...activeRecord.media].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    : [];

  const commitMediaOrder = async (nextIds: string[]) => {
    if (!selectedProjectId || !onReorderMedia) return;
    setBusyKey('media-reorder');
    setError(null);
    try {
      const saved = await onReorderMedia(selectedProjectId, nextIds);
      replaceProjectInOverview(saved);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : tx('Failed to reorder media', '调整媒体排序失败'));
    } finally {
      setBusyKey(null);
    }
  };

  const handleMoveMedia = async (mediaId: string, delta: -1 | 1) => {
    const ids = orderedMedia.map((m) => m.media_id);
    const idx = ids.indexOf(mediaId);
    const target = idx + delta;
    if (idx < 0 || target < 0 || target >= ids.length) return;
    const next = [...ids];
    const [moved] = next.splice(idx, 1);
    next.splice(target, 0, moved);
    await commitMediaOrder(next);
  };

  const handleDropMedia = async (targetId: string) => {
    if (!draggingMediaId || draggingMediaId === targetId) {
      setDraggingMediaId(null);
      return;
    }
    const ids = orderedMedia.map((m) => m.media_id);
    const fromIdx = ids.indexOf(draggingMediaId);
    const toIdx = ids.indexOf(targetId);
    setDraggingMediaId(null);
    if (fromIdx < 0 || toIdx < 0) return;
    const next = [...ids];
    const [moved] = next.splice(fromIdx, 1);
    next.splice(toIdx, 0, moved);
    await commitMediaOrder(next);
  };

  const handleApproveMediaItem = async (mediaId: string) => {
    if (!selectedProjectId || !onApproveMedia) return;
    setBusyKey(`approve-media:${mediaId}`);
    setError(null);
    try {
      const saved = await onApproveMedia(selectedProjectId, mediaId);
      replaceProjectInOverview(saved);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : tx('Failed to approve media', '审批媒体草稿失败'));
    } finally {
      setBusyKey(null);
    }
  };

  const handleApproveReleaseItem = async (releaseId: string) => {
    if (!selectedProjectId || !onApproveRelease) return;
    setBusyKey(`approve-release:${releaseId}`);
    setError(null);
    try {
      const saved = await onApproveRelease(selectedProjectId, releaseId);
      replaceProjectInOverview(saved);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : tx('Failed to approve release', '审批客户端版本草稿失败'));
    } finally {
      setBusyKey(null);
    }
  };

  const resetPostEditor = () => {
    setEditingPostId(null);
    setPostTitleDraft('');
    setPostSlugDraft('');
    setPostBodyDraft('');
    setPostTagsDraft('');
    setPostCoverDraft('');
    setPostStatusDraft('published');
  };

  const startEditPost = (post: ShowcasePost) => {
    setEditingPostId(post.post_id);
    setPostTitleDraft(post.title);
    setPostSlugDraft(post.slug);
    setPostBodyDraft(post.body_markdown);
    setPostTagsDraft((post.tags ?? []).join(', '));
    setPostCoverDraft(post.cover_media_id || '');
    setPostStatusDraft(post.status);
  };

  const handleSavePost = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedProjectId) return;
    if (!postTitleDraft.trim() || !postBodyDraft.trim()) {
      setError(tx('Post title and body markdown are required.', '请填写日志标题和 Markdown 正文。'));
      return;
    }
    const tags = postTagsDraft
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    setBusyKey('post-save');
    setError(null);
    try {
      if (editingPostId && onUpdatePost) {
        const res = await onUpdatePost(selectedProjectId, editingPostId, {
          title: postTitleDraft.trim(),
          slug: postSlugDraft.trim().toLowerCase() || undefined,
          body_markdown: postBodyDraft.trim(),
          status: postStatusDraft,
          cover_media_id: postCoverDraft || null,
          tags,
        });
        if (res.showcase) {
          replaceProjectInOverview(res.showcase);
        } else {
          setOverview((prev) =>
            prev
              ? {
                  ...prev,
                  projects: prev.projects.map((p) =>
                    p.project_id === selectedProjectId
                      ? {
                          ...p,
                          posts: (p.posts ?? []).map((x) =>
                            x.post_id === res.post.post_id ? res.post : x,
                          ),
                        }
                      : p,
                  ),
                }
              : prev,
          );
        }
        resetPostEditor();
      } else if (onCreatePost) {
        const res = await onCreatePost(selectedProjectId, {
          title: postTitleDraft.trim(),
          slug: postSlugDraft.trim().toLowerCase() || undefined,
          body_markdown: postBodyDraft.trim(),
          status: postStatusDraft,
          cover_media_id: postCoverDraft || undefined,
          tags,
        });
        if (res.showcase) {
          replaceProjectInOverview(res.showcase);
        } else {
          setOverview((prev) =>
            prev
              ? {
                  ...prev,
                  projects: prev.projects.map((p) =>
                    p.project_id === selectedProjectId
                      ? { ...p, posts: [res.post, ...(p.posts ?? [])] }
                      : p,
                  ),
                }
              : prev,
          );
        }
        resetPostEditor();
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : tx('Failed to save update post', '保存开发日志失败'));
    } finally {
      setBusyKey(null);
    }
  };

  const handleTogglePostStatus = async (post: ShowcasePost) => {
    if (!selectedProjectId || !onUpdatePost) return;
    const nextStatus = post.status === 'published' ? 'draft' : 'published';
    setBusyKey(`post-status:${post.post_id}`);
    setError(null);
    try {
      const res = await onUpdatePost(selectedProjectId, post.post_id, {
        status: nextStatus,
      });
      if (res.showcase) {
        replaceProjectInOverview(res.showcase);
      } else {
        setOverview((prev) =>
          prev
            ? {
                ...prev,
                projects: prev.projects.map((p) =>
                  p.project_id === selectedProjectId
                    ? {
                        ...p,
                        posts: (p.posts ?? []).map((x) =>
                          x.post_id === res.post.post_id ? res.post : x,
                        ),
                      }
                    : p,
                ),
              }
            : prev,
        );
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : tx('Failed to update post status', '更新日志发布状态失败'));
    } finally {
      setBusyKey(null);
    }
  };

  const handleDeletePostItem = async (postId: string) => {
    if (!selectedProjectId || !onDeletePost) return;
    setBusyKey(`post-delete:${postId}`);
    setError(null);
    try {
      await onDeletePost(selectedProjectId, postId);
      setOverview((prev) =>
        prev
          ? {
              ...prev,
              projects: prev.projects.map((p) =>
                p.project_id === selectedProjectId
                  ? { ...p, posts: (p.posts ?? []).filter((x) => x.post_id !== postId) }
                  : p,
              ),
            }
          : prev,
      );
      if (editingPostId === postId) resetPostEditor();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : tx('Failed to delete update post', '删除开发日志失败'));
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
      setError(err instanceof Error ? err.message : tx('Failed to update publish state', '更新公开状态失败'));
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
      setError(err instanceof Error ? err.message : tx('Media upload failed', '媒体上传失败'));
    } finally {
      setBusyKey(null);
      e.target.value = '';
    }
  };

  const handleReleaseFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !selectedProjectId || !onUploadRelease) return;
    if (!relVersionDraft.trim()) {
      setError(tx('Release version is required before uploading a build.', '上传客户端安装包前请先填写版本号。'));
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
      setError(err instanceof Error ? err.message : tx('Release upload failed', '客户端版本上传失败'));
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

  const projectOptions = new Map(projects.map((p) => [p.project_id, p.name]));
  for (const p of overview?.projects ?? []) {
    if (!projectOptions.has(p.project_id))
      projectOptions.set(p.project_id, p.project_name || p.title || p.project_id);
  }

  const handleCopyUrl = async () => {
    try {
      await navigator.clipboard.writeText(publicUrl);
    } catch {
      setError(
        tx(
          'Clipboard unavailable. Copy the displayed URL instead.',
          '无法访问剪贴板，请手动复制当前网址。',
        ),
      );
      return;
    }
    setCopiedUrl(true);
    setTimeout(() => setCopiedUrl(false), 1800);
  };

  return (
    <div data-testid="showcase-manager-panel" className="showcase-manager">
      <section className="showcase-heading">
        <div className="showcase-name">
          <span>
            <Globe size={21} />
          </span>
          <div>
            <h2>{tx('Public showcase', '公开展示')}</h2>
            <div data-testid="showcase-public-url" title={publicUrl}>
              {publicUrl}
            </div>
          </div>
        </div>
        <div className="design-tools">
          <button
            type="button"
            className="design-button"
            onClick={() => void handleCopyUrl()}
            disabled={!overview}
            aria-label={copiedUrl ? tx('Copied', '已复制') : tx('Copy URL', '复制链接')}
          >
            {copiedUrl ? <Check size={15} /> : <Copy size={15} />}
            <span>{copiedUrl ? tx('Copied', '已复制') : tx('Copy URL', '复制链接')}</span>
          </button>
          {overview && (
            <a
              href={publicUrl}
              target="_blank"
              rel="noreferrer"
              className="design-button"
              aria-label={tx('View live site', '查看线上主页')}
            >
              <span>{tx('View live site', '查看线上主页')}</span>
              <ExternalLink size={14} />
            </a>
          )}
          <button
            type="button"
            className="design-icon"
            onClick={() => void refresh()}
            disabled={!!busyKey || loading}
            aria-label={tx('Refresh showcase', '刷新公开展示页')}
            title={tx('Refresh showcase', '刷新公开展示页')}
          >
            <RefreshCw size={15} className={loading ? 'animate-spin' : ''} />
          </button>
        </div>
      </section>
      <div className="showcase-tabbar">
        {(
          [
            ['design', tx('Site design', '空间设计'), Palette],
            ['profile', tx('Profile', '主页资料'), UserRound],
            ['projects', tx('Projects & posts', '作品与动态'), PanelsTopLeft],
          ] as const
        ).map(([id, title, Icon]) => (
          <button
            key={id}
            type="button"
            data-showcase-tab={id}
            aria-pressed={id === page}
            onClick={() => setPage(id)}
          >
            <Icon size={15} />
            {title}
            {page === id && (
              <motion.span
                layoutId="showcase-page"
                transition={{ type: 'spring', stiffness: 460, damping: 36 }}
              />
            )}
          </button>
        ))}
      </div>

      {error && (
        <div className="rounded-md border border-rose-500/35 bg-rose-500/[0.08] px-4 py-2.5 text-xs text-rose-200 flex items-center gap-2">
          <ShieldAlert className="w-4 h-4 text-rose-400 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {loading && !overview ? (
        <div className="exorig-panel rounded-lg p-8 flex items-center justify-center gap-2 text-xs font-mono text-slate-400">
          <Loader2 className="w-4 h-4 text-cyan-400 animate-spin" />
          <span>{tx('Loading showcase configuration...', '正在加载公开展示页配置…')}</span>
        </div>
      ) : (
        <>
          {overview && (
            <DesignEditor
              active={page === 'design'}
              overview={overview}
              onProfile={() => setPage('profile')}
              onMedia={() => {
                setProjectTab('media');
                setPage('projects');
              }}
              session={designSession}
              onCommit={onChangeDesign}
              onSaved={(design_state) =>
                setOverview((prev) =>
                  prev ? { ...prev, profile: { ...prev.profile, design_state } } : prev,
                )
              }
            />
          )}
          <section hidden={page !== 'profile'} className="showcase-profile exorig-panel">
            <div className="px-4 py-3 border-b border-white/[0.07] bg-white/[0.015] flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-cyan-400" />
              <h3 className="text-xs font-semibold text-white">
                {tx('Creator Site Profile', '创作者主页资料')}
              </h3>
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
                <span className="text-slate-300 font-medium">
                  {tx('Public Subdomain Handle', '公开子域名前缀')}
                </span>
                <div className="flex items-center rounded-md bg-[#080A0F] border border-white/[0.1] overflow-hidden focus-within:border-cyan-400/70">
                  <input
                    type="text"
                    data-testid="showcase-handle-input"
                    aria-label={tx('Showcase Handle', '展示页子域名前缀')}
                    maxLength={32}
                    value={handleDraft}
                    onChange={(e) => setHandleDraft(e.target.value)}
                    placeholder={tx('your-handle', '输入英文标识，如 my-studio')}
                    className="flex-1 min-w-0 px-2.5 py-1.5 bg-transparent font-mono text-white focus:outline-none"
                  />
                  <span className="px-2.5 py-1.5 bg-white/[0.03] border-l border-white/[0.08] font-mono text-[11px] text-slate-400">
                    .exorig.dev
                  </span>
                </div>
              </label>

              <label className="block space-y-1">
                <span className="text-slate-300 font-medium">{tx('Display Name', '显示名称')}</span>
                <input
                  type="text"
                  aria-label={tx('Display Name', '显示名称')}
                  maxLength={80}
                  value={displayNameDraft}
                  onChange={(e) => setDisplayNameDraft(e.target.value)}
                  placeholder={tx('Studio or Creator Name', '工作室或创作者名称')}
                  className="w-full px-3 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] text-white focus:outline-none focus:border-cyan-400/70"
                />
              </label>

              <label className="block space-y-1">
                <span className="text-slate-300 font-medium">{tx('Bio', '简介')}</span>
                <textarea
                  rows={3}
                  aria-label={tx('Creator Bio', '创作者简介')}
                  maxLength={500}
                  value={bioDraft}
                  onChange={(e) => setBioDraft(e.target.value)}
                  placeholder={tx(
                    'Short description shown on your public album header',
                    '显示在公开展示页顶部的简短介绍',
                  )}
                  className="w-full px-3 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] text-white focus:outline-none focus:border-cyan-400/70"
                />
              </label>

              <label className="block space-y-1">
                <span className="text-slate-300 font-medium">
                  {tx('Website URL (optional)', '官网链接（可选）')}
                </span>
                <input
                  type="text"
                  aria-label={tx('Website URL', '官网链接')}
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
                {busyKey === 'profile'
                  ? tx('Saving Profile...', '正在保存主页资料…')
                  : tx('Save Site Profile', '保存主页资料')}
              </button>
            </form>

            {/* Direct S3 Profile Avatar & Banner Uploaders */}
            {(onUploadProfileAsset || onDeleteProfileAsset) && (
              <div
                data-testid="showcase-profile-assets"
                className="px-4 pb-4 pt-3 border-t border-white/[0.07] space-y-3 text-xs"
              >
                <div className="text-xs font-medium text-slate-200">
                  {tx('Brand imagery', '品牌视觉资源')}
                  <p className="mt-1 font-sans text-xs normal-case tracking-normal">
                    {tx(
                      'Avatar and banner changes go live immediately.',
                      '上传或移除头像和横幅后，线上主页会立即更新。',
                    )}
                  </p>
                </div>

                <div className="showcase-profile-card">
                  <div className="profile-art">
                    {overview?.profile.banner_url ? (
                      <img
                        data-testid="showcase-banner-preview"
                        src={overview.profile.banner_url}
                        alt={tx('Banner preview', '横幅预览')}
                      />
                    ) : (
                      <HorizonArt seed={overview?.profile.handle || 'exorig'} wide />
                    )}
                  </div>
                  <div className="profile-signature">
                    {overview?.profile.avatar_url ? (
                      <img
                        data-testid="showcase-avatar-preview"
                        src={overview.profile.avatar_url}
                        alt={tx('Avatar preview', '头像预览')}
                      />
                    ) : (
                      <span aria-hidden="true">
                        {Array.from(displayNameDraft.trim())[0] || '✦'}
                      </span>
                    )}
                    <div>
                      <strong>{displayNameDraft || overview?.profile.display_name}</strong>
                      <small>@{handleDraft || overview?.profile.handle}</small>
                    </div>
                  </div>
                </div>

                {/* Avatar */}
                <div className="exorig-well rounded-md p-2.5 flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <UserRound size={18} className="text-slate-400 shrink-0" />
                    <div className="min-w-0">
                      <div className="font-medium text-white">{tx('Avatar', '头像')}</div>
                      <div className="text-[10px] text-slate-400">
                        {tx('Square PNG/JPG/WebP', '方形 PNG / JPG / WebP')}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {onUploadProfileAsset && (
                      <label className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-white/[0.06] hover:bg-white/[0.12] border border-white/[0.1] text-slate-100 cursor-pointer">
                        <Upload className="w-3 h-3 text-cyan-400" />
                        {busyKey === 'profile-asset:avatar'
                          ? tx('Uploading...', '上传中…')
                          : tx('Upload', '上传')}
                        <input
                          type="file"
                          data-testid="showcase-avatar-upload"
                          aria-label={tx('Upload Avatar', '上传头像')}
                          accept="image/png,image/jpeg,image/webp,image/gif"
                          disabled={busyKey === 'profile-asset:avatar'}
                          onChange={(e) => void handleProfileAssetUpload('avatar', e)}
                          className="hidden"
                        />
                      </label>
                    )}
                    {onDeleteProfileAsset && overview?.profile.avatar_url && (
                      <button
                        type="button"
                        data-testid="showcase-avatar-remove"
                        aria-label={tx('Remove Avatar', '移除头像')}
                        disabled={busyKey === 'profile-asset:avatar'}
                        onClick={() => void handleProfileAssetDelete('avatar')}
                        className="p-1 rounded hover:bg-rose-500/15 text-slate-400 hover:text-rose-300 cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>

                {/* Banner */}
                <div className="exorig-well rounded-md p-2.5 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <ImageIcon size={18} className="text-slate-400 shrink-0" />
                      <div>
                        <div className="font-medium text-white">
                          {tx('Header Banner', '顶部横幅')}
                        </div>
                        <div className="text-[10px] text-slate-400">
                          {tx('Wide hero image (16:4)', '宽幅头图（16:4）')}
                        </div>
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      {onUploadProfileAsset && (
                        <label className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-white/[0.06] hover:bg-white/[0.12] border border-white/[0.1] text-slate-100 cursor-pointer">
                          <Upload className="w-3 h-3 text-cyan-400" />
                          {busyKey === 'profile-asset:banner'
                            ? tx('Uploading...', '上传中…')
                            : tx('Upload', '上传')}
                          <input
                            type="file"
                            data-testid="showcase-banner-upload"
                            aria-label={tx('Upload Banner', '上传横幅')}
                            accept="image/png,image/jpeg,image/webp,image/gif"
                            disabled={busyKey === 'profile-asset:banner'}
                            onChange={(e) => void handleProfileAssetUpload('banner', e)}
                            className="hidden"
                          />
                        </label>
                      )}
                      {onDeleteProfileAsset && overview?.profile.banner_url && (
                        <button
                          type="button"
                          data-testid="showcase-banner-remove"
                          aria-label={tx('Remove Banner', '移除横幅')}
                          disabled={busyKey === 'profile-asset:banner'}
                          onClick={() => void handleProfileAssetDelete('banner')}
                          className="p-1 rounded hover:bg-rose-500/15 text-slate-400 hover:text-rose-300 cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            )}
          </section>

          <section hidden={page !== 'projects'} className="showcase-project exorig-panel">
            <div className="showcase-project-bar">
              <div>
                <span className="text-xs text-slate-400">
                  {tx('Editing project', '当前编辑作品')}
                </span>
                <ProjectChoice
                  value={selectedProjectId}
                  label={tx('Select project to edit showcase', '选择要编辑展示页的项目')}
                  options={Array.from(projectOptions, ([id, name]) => ({ id, name }))}
                  onSelect={handleSelectProject}
                  disabled={!!busyKey}
                />
              </div>

              <button
                type="button"
                data-testid="showcase-publish-toggle"
                aria-pressed={publishedDraft}
                title={
                  publishedDraft
                    ? tx('Make this project private', '将此作品转为私有')
                    : tx('Publish this project', '公开此作品')
                }
                disabled={!!busyKey || !selectedProjectId}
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
                {publishedDraft
                  ? tx('Published (Public)', '已公开')
                  : tx('Draft (Private)', '私有草稿')}
                <span className="showcase-visibility-action">
                  {publishedDraft
                    ? tx('Make private', '转为私有')
                    : tx('Publish project', '发布作品')}
                </span>
              </button>
            </div>

            {!selectedProjectId && (
              <p className="p-6 text-center text-sm text-slate-400">
                {tx(
                  'Create a project to add a public page, media or updates.',
                  '创建项目后，就可以在这里添加公开作品、媒体和日志。',
                )}
              </p>
            )}
            <div hidden={!selectedProjectId} className="showcase-project-tabs">
              {(
                [
                  ['details', tx('Details', '介绍'), undefined],
                  ['media', tx('Media', '媒体'), activeRecord?.media.length ?? 0],
                  ['releases', tx('Builds', '版本'), activeRecord?.releases.length ?? 0],
                  ['posts', tx('Posts', '日志'), activeRecord?.posts?.length ?? 0],
                ] as const
              ).map(([id, label, count]) => (
                <button
                  type="button"
                  data-editor-tab={id}
                  key={id}
                  aria-pressed={id === projectTab}
                  onClick={() => setProjectTab(id)}
                >
                  {label}
                  {count !== undefined && <span>{count}</span>}
                </button>
              ))}
            </div>
            <div hidden={!selectedProjectId} className="showcase-project-form p-4 text-xs">
              {/* Metadata Form */}
              <form
                hidden={projectTab !== 'details'}
                data-testid="showcase-project-form"
                onSubmit={(e) => void handleSaveProject(e)}
                className="space-y-3"
              >
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <label className="block space-y-1">
                    <span className="text-slate-300 font-medium">
                      {tx('Project Title', '项目标题')}
                    </span>
                    <input
                      type="text"
                      aria-label={tx('Project Showcase Title', '项目展示标题')}
                      value={titleDraft}
                      onChange={(e) => setTitleDraft(e.target.value)}
                      placeholder={tx('Project title', '项目标题')}
                      className="w-full px-3 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] text-white focus:outline-none focus:border-cyan-400/70"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-slate-300 font-medium">
                      {tx('Public URL Slug', '公开路径 Slug')}
                    </span>
                    <input
                      type="text"
                      data-testid="showcase-project-slug-input"
                      aria-label={tx('Project Showcase Slug', '项目公开路径 Slug')}
                      value={slugDraft}
                      onChange={(e) => setSlugDraft(e.target.value)}
                      placeholder="my-project"
                      className="w-full px-3 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] font-mono text-white focus:outline-none focus:border-cyan-400/70"
                    />
                  </label>
                </div>

                <label className="block space-y-1">
                  <span className="text-slate-300 font-medium">{tx('Tagline', '一句话简介')}</span>
                  <input
                    type="text"
                    aria-label={tx('Project Tagline', '项目一句话简介')}
                    value={taglineDraft}
                    onChange={(e) => setTaglineDraft(e.target.value)}
                    placeholder={tx('One-line summary shown on the album card', '展示在项目卡片上的一句话简介')}
                    className="w-full px-3 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] text-white focus:outline-none focus:border-cyan-400/70"
                  />
                </label>

                <label className="block space-y-1">
                  <span className="text-slate-300 font-medium">{tx('Description (Markdown)', '详细介绍（Markdown）')}</span>
                  <textarea
                    rows={4}
                    aria-label={tx('Project Description', '项目详细介绍')}
                    value={descDraft}
                    onChange={(e) => setDescDraft(e.target.value)}
                    placeholder={tx(
                      'Describe highlights, controls, architecture, or release notes...',
                      '介绍核心亮点、操作说明、架构设计或版本变更…',
                    )}
                    className="w-full px-3 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] text-white focus:outline-none focus:border-cyan-400/70"
                  />
                </label>

                <div className="flex flex-wrap items-end gap-3">
                  <label className="flex-1 min-w-[200px] block space-y-1">
                    <span className="text-slate-300 font-medium">{tx('Tags (comma-separated)', '标签（英文逗号分隔）')}</span>
                    <input
                      type="text"
                      aria-label={tx('Project Tags', '项目标签')}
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
                    {busyKey === 'project' ? tx('Saving...', '保存中…') : tx('Save Showcase Details', '保存展示页信息')}
                  </button>
                </div>

                {/* Agent Publishing Policy */}
                <div className="exorig-well rounded-md p-3 flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-start gap-2 min-w-0">
                    <Bot className="w-4 h-4 text-cyan-400 shrink-0 mt-0.5" />
                    <div className="min-w-0">
                      <div className="font-medium text-white">{tx('Agent Publishing Policy', 'Agent 发布与草稿审批策略')}</div>
                      <div className="text-[11px] text-slate-400">
                        {tx(
                          'Control whether cloud workers & foremen can stage media, builds, and updates for this project.',
                          '控制云端执行节点与总控是否可为该项目暂存媒体、客户端版本和开发日志。',
                        )}
                      </div>
                    </div>
                  </div>
                  <select
                    data-testid="showcase-agent-policy-select"
                    aria-label={tx('Agent Publishing Policy', 'Agent 发布策略')}
                    value={agentPolicyDraft}
                    disabled={busyKey === 'agent-policy' || !selectedProjectId}
                    onChange={(e) => void handleAgentPolicyChange(e.target.value as AgentPublishMode)}
                    className="px-2.5 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.12] font-mono text-xs text-slate-100 focus:outline-none focus:border-cyan-400/70"
                  >
                    <option value="disabled">{tx('Disabled (Owner Only)', '禁用（仅所有者发布）')}</option>
                    <option value="draft_only">{tx('Stage as Drafts (Owner Approves)', '仅暂存草稿（需所有者审批）')}</option>
                    <option value="publish">{tx('Foreman Auto-Publish (Workers Stage Drafts)', '总控自动发布（执行节点暂存草稿）')}</option>
                  </select>
                </div>
              </form>

              {/* Media Gallery Manager */}
              <div hidden={projectTab !== 'media'} className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 font-semibold text-white">
                    <ImageIcon className="w-4 h-4 text-cyan-400" />
                    <span>{tx('Media Gallery (Images, MP4, GLB)', '媒体画廊（图片、MP4、GLB）')}</span>
                  </div>
                  <span className="font-mono text-[11px] text-slate-500">
                    {tx(`${activeRecord?.media.length ?? 0} items`, `${activeRecord?.media.length ?? 0} 项媒体`)}
                  </span>
                </div>

                {onUploadMedia && (
                  <div className="exorig-well rounded-md p-3 flex flex-wrap items-center gap-2">
                    <input
                      type="text"
                      aria-label={tx('Media Title', '媒体标题')}
                      value={mediaTitleDraft}
                      onChange={(e) => setMediaTitleDraft(e.target.value)}
                      placeholder={tx('Optional title', '可选标题')}
                      className="flex-1 min-w-[140px] px-2.5 py-1.5 rounded bg-[#080A0F] border border-white/[0.1] text-white"
                    />
                    <input
                      type="text"
                      aria-label={tx('Media Caption', '媒体说明')}
                      value={mediaCaptionDraft}
                      onChange={(e) => setMediaCaptionDraft(e.target.value)}
                      placeholder={tx('Optional caption', '可选说明')}
                      className="flex-1 min-w-[160px] px-2.5 py-1.5 rounded bg-[#080A0F] border border-white/[0.1] text-white"
                    />
                    <label className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-white/[0.06] hover:bg-white/[0.12] border border-white/[0.12] text-slate-100 font-medium cursor-pointer">
                      <Upload className="w-3.5 h-3.5 text-cyan-400" />
                      {busyKey === 'media-upload' ? tx('Uploading...', '上传中…') : tx('Upload Media', '上传媒体')}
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

                {orderedMedia.length > 0 && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-2.5">
                    {orderedMedia.map((m, idx) => {
                      const isCover = activeRecord?.cover_media_id === m.media_id;
                      const isDraft = m.status === 'draft';
                      return (
                        <motion.div
                          key={m.media_id}
                          layout
                          transition={{ duration: DURATION_PANEL, ease: EXORIG_EASE }}
                          draggable={Boolean(onReorderMedia)}
                          onDragStart={() => setDraggingMediaId(m.media_id)}
                          onDragOver={(e) => {
                            if (onReorderMedia) e.preventDefault();
                          }}
                          onDrop={() => void handleDropMedia(m.media_id)}
                          data-testid={`manager-media-${m.media_id}`}
                          className={`exorig-well rounded-md overflow-hidden flex flex-col ${
                            isDraft ? 'border-amber-400/45' : ''
                          }`}
                        >
                          <div className="relative h-24 bg-[#07090E] flex items-center justify-center overflow-hidden">
                            {m.kind === 'image' ? (
                              m.url ? (
                                <img
                                  src={m.url}
                                  alt={m.title || tx('Media', '媒体')}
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
                            {isDraft && (
                              <span
                                data-testid={`media-draft-badge-${m.media_id}`}
                                className="absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded bg-amber-500/20 border border-amber-400/60 font-mono text-[9px] font-semibold text-amber-200 uppercase"
                              >
                                {tx('DRAFT', '草稿')}
                              </span>
                            )}
                          </div>
                          <div className="p-2 space-y-1.5 border-t border-white/[0.06]">
                            <div className="flex items-center justify-between gap-1">
                              <span className="truncate font-mono text-[10px] text-slate-200">
                                {m.title || m.media_id}
                              </span>
                              {onReorderMedia && orderedMedia.length > 1 && (
                                <div className="flex items-center gap-0.5 shrink-0">
                                  <button
                                    type="button"
                                    data-testid={`move-media-left-${m.media_id}`}
                                    aria-label={tx(`Move ${m.title || m.media_id} left`, `将 ${m.title || m.media_id} 左移`)}
                                    disabled={idx === 0 || busyKey === 'media-reorder'}
                                    onClick={() => void handleMoveMedia(m.media_id, -1)}
                                    className="p-0.5 rounded hover:bg-white/[0.08] disabled:opacity-30 text-slate-400 hover:text-white cursor-pointer"
                                  >
                                    <ArrowLeft className="w-3 h-3" />
                                  </button>
                                  <button
                                    type="button"
                                    data-testid={`move-media-right-${m.media_id}`}
                                    aria-label={tx(`Move ${m.title || m.media_id} right`, `将 ${m.title || m.media_id} 右移`)}
                                    disabled={
                                      idx === orderedMedia.length - 1 || busyKey === 'media-reorder'
                                    }
                                    onClick={() => void handleMoveMedia(m.media_id, 1)}
                                    className="p-0.5 rounded hover:bg-white/[0.08] disabled:opacity-30 text-slate-400 hover:text-white cursor-pointer"
                                  >
                                    <ArrowRight className="w-3 h-3" />
                                  </button>
                                </div>
                              )}
                            </div>

                            {m.uploaded_by && (
                              <div className="font-mono text-[9px] text-slate-500 truncate">
                                {tx('staged by', '暂存来源')} {m.uploaded_by}
                              </div>
                            )}

                            <div className="flex flex-wrap items-center justify-between gap-1">
                              <div className="flex items-center gap-1">
                                {isDraft && onApproveMedia && (
                                  <button
                                    type="button"
                                    data-testid={`approve-media-${m.media_id}`}
                                    disabled={busyKey === `approve-media:${m.media_id}`}
                                    onClick={() => void handleApproveMediaItem(m.media_id)}
                                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-400/50 text-emerald-200 text-[10px] font-medium cursor-pointer"
                                  >
                                    <CheckCircle2 className="w-2.5 h-2.5" />
                                    {tx('Approve & Publish', '审批并发布')}
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={() => void handleSetCover(m.media_id)}
                                  title={tx('Set as album cover', '设为封面图')}
                                  className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border text-[10px] cursor-pointer ${
                                    isCover
                                      ? 'bg-amber-500/15 border-amber-400/50 text-amber-200'
                                      : 'bg-white/[0.03] border-white/[0.09] text-slate-400 hover:text-white'
                                  }`}
                                >
                                  <Star className="w-2.5 h-2.5" />
                                  {isCover ? tx('Cover', '当前封面') : tx('Set Cover', '设为封面')}
                                </button>
                              </div>
                              {onDeleteMedia && (
                                <button
                                  type="button"
                                  aria-label={tx(`Delete media ${m.media_id}`, `删除媒体 ${m.media_id}`)}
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
                        </motion.div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Client Releases Manager */}
              <div hidden={projectTab !== 'releases'} className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 font-semibold text-white">
                    <Package className="w-4 h-4 text-emerald-400" />
                    <span>{tx('Downloadable Client Builds', '客户端版本下载')}</span>
                  </div>
                  <span className="font-mono text-[11px] text-slate-500">
                    {tx(`${activeRecord?.releases.length ?? 0} builds`, `${activeRecord?.releases.length ?? 0} 个版本`)}
                  </span>
                </div>

                {onUploadRelease && (
                  <div className="exorig-well rounded-md p-3 space-y-2">
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                      <input
                        type="text"
                        aria-label={tx('Release Version', '客户端版本号')}
                        value={relVersionDraft}
                        onChange={(e) => setRelVersionDraft(e.target.value)}
                        placeholder="0.1.0"
                        className="px-2.5 py-1.5 rounded bg-[#080A0F] border border-white/[0.1] font-mono text-white"
                      />
                      <select
                        aria-label={tx('Release Platform', '目标平台')}
                        value={relPlatformDraft}
                        onChange={(e) =>
                          setRelPlatformDraft(e.target.value as ShowcaseReleasePlatform)
                        }
                        className="px-2.5 py-1.5 rounded bg-[#080A0F] border border-white/[0.1] font-mono text-white"
                      >
                        {PLATFORMS.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.id === 'other' ? tx('Other', '其他') : p.label}
                          </option>
                        ))}
                      </select>
                      <input
                        type="text"
                        aria-label={tx('Release Label', '版本标签')}
                        value={relLabelDraft}
                        onChange={(e) => setRelLabelDraft(e.target.value)}
                        placeholder={tx('Label (e.g. Apple Silicon)', '标签（例如：Apple Silicon）')}
                        className="px-2.5 py-1.5 rounded bg-[#080A0F] border border-white/[0.1] text-white"
                      />
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        type="text"
                        aria-label={tx('Release Notes', '版本说明')}
                        value={relNotesDraft}
                        onChange={(e) => setRelNotesDraft(e.target.value)}
                        placeholder={tx('Optional release notes', '可选版本更新说明')}
                        className="flex-1 min-w-[200px] px-2.5 py-1.5 rounded bg-[#080A0F] border border-white/[0.1] text-white"
                      />
                      <label className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-400/40 text-emerald-200 font-medium cursor-pointer">
                        <Upload className="w-3.5 h-3.5" />
                        {busyKey === 'release-upload' ? tx('Uploading...', '上传中…') : tx('Upload Build', '上传客户端版本')}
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
                    {activeRecord!.releases.map((rel) => {
                      const isDraft = rel.status === 'draft';
                      return (
                        <div
                          key={rel.release_id}
                          data-testid={`manager-release-${rel.release_id}`}
                          className={`exorig-well rounded-md px-3 py-2 flex flex-wrap items-center justify-between gap-2 ${
                            isDraft ? 'border-amber-400/45' : ''
                          }`}
                        >
                          <div className="font-mono text-[11px] flex flex-wrap items-center gap-2">
                            {isDraft && (
                              <span
                                data-testid={`release-draft-badge-${rel.release_id}`}
                                className="px-1.5 py-0.5 rounded bg-amber-500/20 border border-amber-400/60 text-[10px] font-semibold text-amber-200 uppercase"
                              >
                                {tx('DRAFT', '草稿')}
                              </span>
                            )}
                            <span className="px-1.5 py-0.5 rounded bg-white/[0.06] text-cyan-300 uppercase">
                              {rel.platform}
                            </span>
                            <span className="font-semibold text-white">v{rel.version}</span>
                            <span className="text-slate-300">{rel.filename}</span>
                            <span className="text-slate-500">
                              {formatBytes(rel.size_bytes)} · {tx(`${rel.download_count} downloads`, `${rel.download_count} 次下载`)}
                            </span>
                            {rel.uploaded_by && (
                              <span className="text-[10px] text-slate-500">
                                ({rel.uploaded_by})
                              </span>
                            )}
                          </div>
                          <div className="flex items-center gap-1.5">
                            {isDraft && onApproveRelease && (
                              <button
                                type="button"
                                data-testid={`approve-release-${rel.release_id}`}
                                disabled={busyKey === `approve-release:${rel.release_id}`}
                                onClick={() => void handleApproveReleaseItem(rel.release_id)}
                                className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-400/50 text-emerald-200 text-[10px] font-medium cursor-pointer"
                              >
                                <CheckCircle2 className="w-3 h-3" />
                                {tx('Approve & Publish', '审批并发布')}
                              </button>
                            )}
                            {rel.download_url && (
                              <a
                                href={rel.download_url}
                                className="p-1 rounded hover:bg-white/[0.07] text-cyan-400"
                                title={tx('Download build', '下载客户端版本')}
                              >
                                <Download className="w-3.5 h-3.5" />
                              </a>
                            )}
                            {onDeleteRelease && (
                              <button
                                type="button"
                                aria-label={tx(`Delete release ${rel.release_id}`, `删除客户端版本 ${rel.release_id}`)}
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
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Project Updates / Devlog Posts Manager */}
              {(onCreatePost || onUpdatePost || (activeRecord?.posts?.length ?? 0) > 0) && (
                <div
                  data-testid="showcase-posts-section"
                  hidden={projectTab !== 'posts'}
                  className="space-y-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 font-semibold text-white">
                      <FileText className="w-4 h-4 text-cyan-400" />
                      <span>{tx('Updates & Devlog Posts', '开发日志与项目动态')}</span>
                    </div>
                    <span className="font-mono text-[11px] text-slate-500">
                      {tx(`${activeRecord?.posts?.length ?? 0} posts`, `${activeRecord?.posts?.length ?? 0} 篇日志`)}
                    </span>
                  </div>

                  {(onCreatePost || onUpdatePost) && (
                    <form
                      data-testid="showcase-post-form"
                      onSubmit={(e) => void handleSavePost(e)}
                      className="exorig-well rounded-md p-3 space-y-2.5"
                    >
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        <input
                          type="text"
                          data-testid="showcase-post-title-input"
                          aria-label={tx('Post Title', '日志标题')}
                          value={postTitleDraft}
                          onChange={(e) => setPostTitleDraft(e.target.value)}
                          placeholder={tx('Update headline (e.g. v1.2 Release Notes)', '日志标题（例如：v1.2 版本更新说明）')}
                          className="px-2.5 py-1.5 rounded bg-[#080A0F] border border-white/[0.1] text-white"
                        />
                        <input
                          type="text"
                          data-testid="showcase-post-slug-input"
                          aria-label={tx('Post Slug', '日志 Slug')}
                          value={postSlugDraft}
                          onChange={(e) => setPostSlugDraft(e.target.value)}
                          placeholder={tx('Optional slug (auto-generated)', '可选路径 Slug（留空自动生成）')}
                          className="px-2.5 py-1.5 rounded bg-[#080A0F] border border-white/[0.1] font-mono text-white"
                        />
                      </div>

                      <textarea
                        rows={3}
                        data-testid="showcase-post-body-input"
                        aria-label={tx('Post Body Markdown', '日志 Markdown 正文')}
                        value={postBodyDraft}
                        onChange={(e) => setPostBodyDraft(e.target.value)}
                        placeholder={tx('Write update details in Markdown...', '使用 Markdown 撰写更新内容…')}
                        className="w-full px-2.5 py-1.5 rounded bg-[#080A0F] border border-white/[0.1] text-white"
                      />

                      <div className="flex flex-wrap items-center gap-2">
                        <input
                          type="text"
                          data-testid="showcase-post-tags-input"
                          aria-label={tx('Post Tags', '日志标签')}
                          value={postTagsDraft}
                          onChange={(e) => setPostTagsDraft(e.target.value)}
                          placeholder={tx('Tags (comma-separated)', '标签（英文逗号分隔）')}
                          className="flex-1 min-w-[140px] px-2.5 py-1.5 rounded bg-[#080A0F] border border-white/[0.1] font-mono text-white"
                        />
                        <select
                          data-testid="showcase-post-cover-select"
                          aria-label={tx('Post Cover Media', '日志封面图')}
                          value={postCoverDraft}
                          onChange={(e) => setPostCoverDraft(e.target.value)}
                          className="px-2.5 py-1.5 rounded bg-[#080A0F] border border-white/[0.1] font-mono text-white"
                        >
                          <option value="">{tx('No cover image', '无封面图')}</option>
                          {orderedMedia
                            .filter((m) => m.kind === 'image')
                            .map((m) => (
                              <option key={m.media_id} value={m.media_id}>
                                {m.title || m.media_id}
                              </option>
                            ))}
                        </select>
                        <select
                          data-testid="showcase-post-status-select"
                          aria-label={tx('Post Status', '日志状态')}
                          value={postStatusDraft}
                          onChange={(e) =>
                            setPostStatusDraft(e.target.value as 'draft' | 'published')
                          }
                          className="px-2.5 py-1.5 rounded bg-[#080A0F] border border-white/[0.1] font-mono text-white"
                        >
                          <option value="published">{tx('Published', '已发布')}</option>
                          <option value="draft">{tx('Draft', '草稿')}</option>
                        </select>
                        <button
                          type="submit"
                          disabled={busyKey === 'post-save' || !selectedProjectId}
                          className="inline-flex items-center gap-1 px-3 py-1.5 rounded-md bg-cyan-400 hover:bg-cyan-300 disabled:opacity-40 text-slate-950 font-semibold cursor-pointer"
                        >
                          <Plus className="w-3.5 h-3.5" />
                          {busyKey === 'post-save'
                            ? tx('Saving...', '保存中…')
                            : editingPostId
                              ? tx('Update Post', '更新日志')
                              : tx('Save Post', '保存日志')}
                        </button>
                        {editingPostId && (
                          <button
                            type="button"
                            onClick={resetPostEditor}
                            className="px-2.5 py-1.5 rounded-md border border-white/[0.1] text-slate-300 hover:text-white cursor-pointer"
                          >
                            {tx('Cancel', '取消')}
                          </button>
                        )}
                      </div>
                    </form>
                  )}

                  {(activeRecord?.posts?.length ?? 0) > 0 && (
                    <div className="space-y-2">
                      {activeRecord!.posts!.map((post) => {
                        const isDraft = post.status === 'draft';
                        return (
                          <div
                            key={post.post_id}
                            data-testid={`manager-post-${post.post_id}`}
                            className={`exorig-well rounded-md px-3 py-2.5 flex flex-wrap items-center justify-between gap-2 ${
                              isDraft ? 'border-amber-400/45' : ''
                            }`}
                          >
                            <div className="min-w-0 space-y-0.5">
                              <div className="flex flex-wrap items-center gap-2">
                                <span
                                  data-testid={`post-status-badge-${post.post_id}`}
                                  className={`px-1.5 py-0.5 rounded border font-mono text-[10px] uppercase ${
                                    isDraft
                                      ? 'bg-amber-500/20 border-amber-400/60 text-amber-200 font-semibold'
                                      : 'bg-emerald-500/15 border-emerald-400/40 text-emerald-200'
                                  }`}
                                >
                                  {isDraft ? tx('DRAFT', '草稿') : tx('PUBLISHED', '已发布')}
                                </span>
                                <span className="font-semibold text-white truncate">
                                  {post.title}
                                </span>
                                <span className="font-mono text-[10px] text-slate-500">
                                  /{post.slug}
                                </span>
                              </div>
                              {post.uploaded_by && (
                                <div className="font-mono text-[10px] text-slate-500">
                                  {tx('staged by', '暂存来源')} {post.uploaded_by}
                                </div>
                              )}
                            </div>

                            <div className="flex items-center gap-1.5 shrink-0">
                              {onUpdatePost && (
                                <button
                                  type="button"
                                  data-testid={`approve-post-${post.post_id}`}
                                  disabled={busyKey === `post-status:${post.post_id}`}
                                  onClick={() => void handleTogglePostStatus(post)}
                                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[10px] font-medium cursor-pointer ${
                                    isDraft
                                      ? 'bg-emerald-500/20 hover:bg-emerald-500/30 border-emerald-400/50 text-emerald-200'
                                      : 'bg-white/[0.04] hover:bg-white/[0.08] border-white/[0.1] text-slate-300'
                                  }`}
                                >
                                  {isDraft ? (
                                    <>
                                      <CheckCircle2 className="w-3 h-3" />
                                      {tx('Approve & Publish', '审批并发布')}
                                    </>
                                  ) : (
                                    tx('Unpublish', '撤回发布')
                                  )}
                                </button>
                              )}
                              {onUpdatePost && (
                                <button
                                  type="button"
                                  aria-label={tx(`Edit post ${post.post_id}`, `编辑日志 ${post.post_id}`)}
                                  onClick={() => startEditPost(post)}
                                  className="p-1 rounded hover:bg-white/[0.08] text-slate-400 hover:text-white cursor-pointer"
                                >
                                  <Pencil className="w-3.5 h-3.5" />
                                </button>
                              )}
                              {onDeletePost && (
                                <button
                                  type="button"
                                  aria-label={tx(`Delete post ${post.post_id}`, `删除日志 ${post.post_id}`)}
                                  onClick={() => void handleDeletePostItem(post.post_id)}
                                  className="p-1 rounded hover:bg-rose-500/15 text-slate-400 hover:text-rose-300 cursor-pointer"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          </section>
        </>
      )}
    </div>
  );
};
