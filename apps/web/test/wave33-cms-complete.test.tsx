import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { PublicShowcaseApp } from '../src/components/PublicShowcaseApp';
import { ShowcaseManagerPanel } from '../src/components/ShowcaseManagerPanel';
import type {
  ProjectShowcaseRecord,
  PublicProjectDetailResponse,
  ShowcaseOverviewResponse,
} from '../src/types/exorig';

function mountComponent<P>(Component: React.FC<P>, initialProps: P) {
  const reactInternals = (
    React as unknown as {
      __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE?: { H: unknown };
    }
  ).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  if (!reactInternals) throw new Error('React internals unavailable');

  const stateSlots: unknown[] = [];
  const effectSlots: Array<{ deps?: unknown[]; cleanup?: () => void }> = [];
  let currentProps = initialProps;
  let lastTree: React.ReactElement | null = null;

  const depsChanged = (prev?: unknown[], next?: unknown[]) => {
    if (!prev || !next || prev.length !== next.length) return true;
    return next.some((v, i) => !Object.is(v, prev[i]));
  };

  const render = (nextProps?: P): React.ReactElement => {
    if (nextProps) currentProps = nextProps;
    let stateIdx = 0;
    let effectIdx = 0;
    const pendingEffects: Array<{ idx: number; fn: () => void | (() => void); deps?: unknown[] }> = [];

    const prevDispatcher = reactInternals.H;
    reactInternals.H = {
      useState: (init: unknown) => {
        const idx = stateIdx++;
        if (!(idx in stateSlots)) {
          stateSlots[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
        }
        const setter = (next: unknown) => {
          stateSlots[idx] =
            typeof next === 'function' ? (next as (prev: unknown) => unknown)(stateSlots[idx]) : next;
        };
        return [stateSlots[idx], setter];
      },
      useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
        const idx = effectIdx++;
        if (!effectSlots[idx] || depsChanged(effectSlots[idx].deps, deps)) {
          pendingEffects.push({ idx, fn, deps });
        }
      },
      useRef: (init: unknown) => {
        const idx = stateIdx++;
        if (!(idx in stateSlots)) {
          stateSlots[idx] = { current: init };
        }
        return stateSlots[idx];
      },
    };

    try {
      lastTree = Component(currentProps) as React.ReactElement;
    } finally {
      reactInternals.H = prevDispatcher;
    }

    for (const eff of pendingEffects) {
      effectSlots[eff.idx]?.cleanup?.();
      const cleanup = eff.fn();
      effectSlots[eff.idx] = { deps: eff.deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
    }
    return lastTree!;
  };

  const unmount = () => {
    for (const slot of effectSlots) {
      slot?.cleanup?.();
    }
  };

  return { render, unmount };
}

function findElements(
  node: React.ReactNode,
  predicate: (el: React.ReactElement<Record<string, unknown>>) => boolean,
): Array<React.ReactElement<Record<string, unknown>>> {
  const results: Array<React.ReactElement<Record<string, unknown>>> = [];
  const walk = (n: React.ReactNode) => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) {
      n.forEach(walk);
      return;
    }
    if (React.isValidElement<Record<string, unknown>>(n)) {
      if (predicate(n)) results.push(n);
      walk(n.props.children as React.ReactNode);
    }
  };
  walk(node);
  return results;
}

describe('Wave 33 — Full Tenant CMS (Profile Assets, Media Reorder, Devlog Posts, Agent Draft Staging)', () => {
  it('supports Avatar & Banner uploads, Media Reorder, Agent Publish Policy, Draft 1-click Approval, and Devlog Post CRUD in ShowcaseManagerPanel', async () => {
    const baseProject: ProjectShowcaseRecord = {
      project_id: 'prj-cms-1',
      slug: 'aurora-cli',
      published: true,
      agent_publish_mode: 'disabled',
      title: 'Aurora CLI',
      tagline: 'Cloud workstation toolset',
      tags: ['cli'],
      media: [
        {
          media_id: 'med-1',
          kind: 'image',
          title: 'First Shot',
          url: 'https://cdn.example.com/med-1.png',
          content_type: 'image/png',
          size_bytes: 1024,
          order: 0,
          status: 'published',
        },
        {
          media_id: 'med-2',
          kind: 'image',
          title: 'Staged Agent Shot',
          url: 'https://cdn.example.com/med-2.png',
          content_type: 'image/png',
          size_bytes: 2048,
          order: 1,
          status: 'draft',
          uploaded_by: 'worker:wrk-1',
        },
      ],
      releases: [
        {
          release_id: 'rel-draft-1',
          version: '2.0.0-beta',
          platform: 'macos',
          filename: 'aurora-2.0.0.dmg',
          content_type: 'application/octet-stream',
          size_bytes: 4096,
          download_count: 0,
          status: 'draft',
          uploaded_by: 'worker:wrk-1',
        },
      ],
      posts: [
        {
          post_id: 'post-draft-1',
          slug: 'beta-preview',
          title: 'Beta Preview Notes',
          body_markdown: 'Staged by cloud worker for review.',
          status: 'draft',
          tags: ['beta'],
          uploaded_by: 'worker:wrk-1',
        },
      ],
    };

    const overview: ShowcaseOverviewResponse = {
      profile: {
        handle: 'studio-x',
        display_name: 'Studio X',
        bio: 'Creative tooling',
        public_url: 'https://studio-x.exorig.dev',
      },
      public_url: 'https://studio-x.exorig.dev',
      projects: [baseProject],
    };

    const onUploadProfileAsset = vi.fn().mockImplementation(async (slot: 'avatar' | 'banner') => ({
      profile: {
        ...overview.profile,
        ...(slot === 'avatar'
          ? { avatar_url: 'https://cdn.example.com/avatar.png' }
          : { banner_url: 'https://cdn.example.com/banner.jpg' }),
      },
      public_url: overview.public_url,
    }));
    const onDeleteProfileAsset = vi.fn().mockResolvedValue({
      profile: { ...overview.profile, avatar_url: undefined, banner_url: undefined },
      public_url: overview.public_url,
    });
    const onSaveProjectShowcase = vi.fn().mockImplementation(async (_pid, patch) => ({
      ...baseProject,
      ...patch,
    }));
    const onReorderMedia = vi.fn().mockImplementation(async (_pid, mediaIds: string[]) => ({
      ...baseProject,
      media: mediaIds.map((id, idx) => ({
        ...baseProject.media.find((m) => m.media_id === id)!,
        order: idx,
      })),
    }));
    const onApproveMedia = vi.fn().mockResolvedValue({
      ...baseProject,
      media: baseProject.media.map((m) =>
        m.media_id === 'med-2' ? { ...m, status: 'published' as const } : m,
      ),
    });
    const onApproveRelease = vi.fn().mockResolvedValue({
      ...baseProject,
      releases: baseProject.releases.map((r) => ({ ...r, status: 'published' as const })),
    });
    const onCreatePost = vi.fn().mockResolvedValue({
      post: {
        post_id: 'post-new-2',
        slug: 'v2-launch',
        title: 'v2.0 Launch',
        body_markdown: 'Now live!',
        status: 'published' as const,
        tags: ['release'],
      },
    });
    const onUpdatePost = vi.fn().mockResolvedValue({
      post: {
        ...baseProject.posts![0],
        status: 'published' as const,
      },
    });
    const onDeletePost = vi.fn().mockResolvedValue(undefined);

    const harness = mountComponent(ShowcaseManagerPanel, {
      projects: [],
      activeProjectId: 'prj-cms-1',
      onFetchOverview: vi.fn().mockResolvedValue(overview),
      onUpdateProfile: vi.fn(),
      onUploadProfileAsset,
      onDeleteProfileAsset,
      onSaveProjectShowcase,
      onReorderMedia,
      onApproveMedia,
      onApproveRelease,
      onCreatePost,
      onUpdatePost,
      onDeletePost,
    });

    harness.render();
    await new Promise((r) => setTimeout(r, 10));
    let tree = harness.render();

    // 1. Verify DRAFT badges & real thumbnail URLs rendered
    const initialHtml = renderToStaticMarkup(tree);
    expect(initialHtml).toContain('https://cdn.example.com/med-1.png');
    expect(initialHtml).toContain('data-testid="media-draft-badge-med-2"');
    expect(initialHtml).toContain('data-testid="release-draft-badge-rel-draft-1"');
    expect(initialHtml).toContain('data-testid="post-status-badge-post-draft-1"');

    // 2. Upload Avatar & Banner
    const avatarInput = findElements(
      tree,
      (el) => el.type === 'input' && el.props['data-testid'] === 'showcase-avatar-upload',
    )[0];
    const fakeAvatar = { name: 'avatar.png', type: 'image/png', size: 512 } as unknown as File;
    await (avatarInput.props.onChange as (e: unknown) => Promise<void>)({
      target: { files: [fakeAvatar], value: '' },
    });
    expect(onUploadProfileAsset).toHaveBeenCalledWith('avatar', fakeAvatar);

    const bannerInput = findElements(
      tree,
      (el) => el.type === 'input' && el.props['data-testid'] === 'showcase-banner-upload',
    )[0];
    const fakeBanner = { name: 'banner.jpg', type: 'image/jpeg', size: 1024 } as unknown as File;
    await (bannerInput.props.onChange as (e: unknown) => Promise<void>)({
      target: { files: [fakeBanner], value: '' },
    });
    expect(onUploadProfileAsset).toHaveBeenCalledWith('banner', fakeBanner);
    tree = harness.render();
    expect(renderToStaticMarkup(tree)).toContain('data-testid="showcase-banner-preview"');

    // 3. Switch Agent Publish Policy -> draft_only
    const policySelect = findElements(
      tree,
      (el) => el.type === 'select' && el.props['data-testid'] === 'showcase-agent-policy-select',
    )[0];
    await (policySelect.props.onChange as (e: { target: { value: string } }) => Promise<void>)({
      target: { value: 'draft_only' },
    });
    expect(onSaveProjectShowcase).toHaveBeenCalledWith('prj-cms-1', {
      agent_publish_mode: 'draft_only',
    });

    // 4. Reorder media (Move med-1 Right -> ['med-2', 'med-1'])
    tree = harness.render();
    const moveRightBtn = findElements(
      tree,
      (el) => el.type === 'button' && el.props['data-testid'] === 'move-media-right-med-1',
    )[0];
    await (moveRightBtn.props.onClick as () => Promise<void>)();
    expect(onReorderMedia).toHaveBeenCalledWith('prj-cms-1', ['med-2', 'med-1']);

    // 5. 1-click Approve & Publish on Draft Media, Draft Release, and Draft Post
    tree = harness.render();
    const approveMediaBtn = findElements(
      tree,
      (el) => el.type === 'button' && el.props['data-testid'] === 'approve-media-med-2',
    )[0];
    await (approveMediaBtn.props.onClick as () => Promise<void>)();
    expect(onApproveMedia).toHaveBeenCalledWith('prj-cms-1', 'med-2');

    const approveRelBtn = findElements(
      tree,
      (el) => el.type === 'button' && el.props['data-testid'] === 'approve-release-rel-draft-1',
    )[0];
    await (approveRelBtn.props.onClick as () => Promise<void>)();
    expect(onApproveRelease).toHaveBeenCalledWith('prj-cms-1', 'rel-draft-1');

    const approvePostBtn = findElements(
      tree,
      (el) => el.type === 'button' && el.props['data-testid'] === 'approve-post-post-draft-1',
    )[0];
    await (approvePostBtn.props.onClick as () => Promise<void>)();
    expect(onUpdatePost).toHaveBeenCalledWith('prj-cms-1', 'post-draft-1', {
      status: 'published',
    });

    // 6. Create a new Devlog Post
    tree = harness.render();
    const postTitleInput = findElements(
      tree,
      (el) => el.type === 'input' && el.props['data-testid'] === 'showcase-post-title-input',
    )[0];
    (postTitleInput.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'v2.0 Launch' },
    });
    const postBodyInput = findElements(
      tree,
      (el) => el.type === 'textarea' && el.props['data-testid'] === 'showcase-post-body-input',
    )[0];
    (postBodyInput.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'Now live!' },
    });
    tree = harness.render();
    const postForm = findElements(
      tree,
      (el) => el.type === 'form' && el.props['data-testid'] === 'showcase-post-form',
    )[0];
    await (postForm.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({
      preventDefault: () => {},
    });
    expect(onCreatePost).toHaveBeenCalledWith(
      'prj-cms-1',
      expect.objectContaining({
        title: 'v2.0 Launch',
        body_markdown: 'Now live!',
        status: 'published',
      }),
    );

    harness.unmount();
  });

  it('renders Creator Banner, Avatar, and Published Updates timeline on PublicShowcaseApp while hiding draft posts', () => {
    const detail: PublicProjectDetailResponse = {
      profile: {
        handle: 'studio-x',
        display_name: 'Studio X',
        bio: 'Building workstation tools.',
        avatar_url: 'https://cdn.example.com/avatar.png',
        banner_url: 'https://cdn.example.com/banner.jpg',
        public_url: 'https://studio-x.exorig.dev',
      },
      project: {
        slug: 'aurora-cli',
        title: 'Aurora CLI',
        tagline: 'Cloud workstation toolset',
        tags: ['cli'],
        media: [],
        releases: [],
        posts: [
          {
            post_id: 'p1',
            slug: 'launch-notes',
            title: 'v1.0 Launch Notes',
            body_markdown: 'Shipped fast builds and media galleries.',
            status: 'published',
            tags: ['release'],
            author_label: 'Studio X Team',
            published_at: '2026-12-28T12:00:00Z',
          },
          {
            post_id: 'p2',
            slug: 'secret-draft',
            title: 'Internal Draft Should Stay Hidden',
            body_markdown: 'Never shown publicly.',
            status: 'draft',
            tags: [],
          },
        ],
      },
    };

    const harness = mountComponent(PublicShowcaseApp, {
      handle: 'studio-x',
      initialSlug: 'aurora-cli',
      initialProjectDetail: detail,
    });
    const html = renderToStaticMarkup(harness.render());
    expect(html).toContain('data-testid="public-creator-banner"');
    expect(html).toContain('https://cdn.example.com/banner.jpg');
    expect(html).toContain('data-testid="public-creator-avatar"');
    expect(html).toContain('data-testid="public-updates-section"');
    expect(html).toContain('v1.0 Launch Notes');
    expect(html).toContain('Shipped fast builds and media galleries.');
    expect(html).not.toContain('Internal Draft Should Stay Hidden');
    harness.unmount();
  });
});
