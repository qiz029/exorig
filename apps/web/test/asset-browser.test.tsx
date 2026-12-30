import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { Item } from '../src/api/assets';
import { AssetLibrary } from '../src/components/AssetLibrary';
import { AssetStatus, AssetTile } from '../src/components/assets/AssetBrowser';
import { AssetDetails } from '../src/components/assets/AssetDetails';
import { assetCategory, playable } from '../src/components/assets/AssetMedia';
import { I18nProvider } from '../src/i18n/I18nContext';

const sample: Item = {
  id: 'battle',
  name: 'Combat sounds: contacts, skills, steps, blocks and spell impacts',
  type: 'sound-bank',
  engines: ['Godot 4.8'],
  collection: 'mythics-audio',
  tags: ['mythics', 'sfx', 'foley'],
  status: 'ready',
  qa: 'pass',
  version: 1,
  bytes: Math.round(100.1 * 1024 ** 2),
  downloads: 0,
  preview: 'steps.wav',
};
const render = (node: React.ReactNode) =>
  renderToStaticMarkup(<I18nProvider initialLocale="zh">{node}</I18nProvider>);

describe('Shared asset browser', () => {
  it.each([true, false])('keeps the state badge independent of a long title (list=%s)', (list) => {
    const html = render(
      <AssetTile
        item={sample}
        client={{ asset: vi.fn() }}
        list={list}
        onOpen={vi.fn()}
        busy={false}
      />,
    );
    const title = html.match(/<strong[^>]*>.*?<\/strong>/)?.[0];
    expect(title).toContain(sample.name);
    expect(title).toContain('line-clamp-2');
    expect(title).not.toContain('可用');
    expect(html).toContain('data-cover="audio"');
    expect(html).toContain('data-asset-status="ready"');
    expect(html).toContain('100.1 MiB');
    expect(html).not.toContain('<audio');
    if (!list) {
      expect(html.indexOf('data-asset-status')).toBeLessThan(html.indexOf('<strong'));
      expect(html).toContain('Godot 4.8');
      expect(html).toContain('mythics-audio');
    }
  });

  it.each([
    ['ready', '可用'],
    ['draft', '待审核'],
    ['deprecated', '已弃用'],
  ])('keeps %s on one line even when space is tight', (status, label) => {
    const badge = render(<AssetStatus status={status} />);
    expect(badge).toContain(label);
    expect(badge).toContain('whitespace-nowrap');
    expect(badge).toContain('shrink-0');
  });

  it('uses the declared type ahead of file extensions, and keeps custom bundles usable', () => {
    expect(assetCategory({ type: 'sound-bank', formats: ['png', 'glb'] }).kind).toBe('audio');
    expect(assetCategory({ type: '角色动作', formats: ['fbx'] }).kind).toBe('animation');
    expect(assetCategory({ type: 'terrain', formats: ['png'] }).kind).toBe('scene');
    expect(assetCategory({ type: 'custom', formats: ['GLB', 'jpeg'] }).kind).toBe('model');
    expect(assetCategory({ type: 'custom', formats: ['gdshader'] }).kind).toBe('shader');
    expect(assetCategory({ type: 'custom', formats: ['uasset', 'uexp'] }).kind).toBe('package');
    expect(playable('Foley/Step-02.WAV')).toBe(true);
    expect(playable('Characters/Player.glb')).toBe(true);
    expect(playable('Characters/Player.glb.exe')).toBe(false);
  });

  it('starts with workspace scope, the two layouts and no open editor', () => {
    const html = render(<AssetLibrary client={{ asset: vi.fn() }} />);
    expect(html).toContain('此工作空间的所有项目共用一个素材库');
    expect(html).toContain('aria-label="网格视图" aria-pressed="true"');
    expect(html).toContain('aria-label="列表视图" aria-pressed="false"');
    expect(html).toContain('aria-label="搜索素材"');
    expect(html).not.toContain('<dialog');
    expect(html).not.toContain('type="file"');
  });

  it('supports file lookup and pins downloads to the displayed revision, keeping history read-only', () => {
    const html = render(
      <AssetDetails
        client={{ asset: vi.fn() }}
        detail={{
          ...sample,
          latest: 2,
          description: '',
          license: 'unknown',
          properties: {},
          provenance: {},
          files: Array.from({ length: 12 }, (_, i) => ({
            path: 'sounds/' + i + '.wav',
            size: 100,
            role: 'file',
            sha256: 'a'.repeat(64),
          })),
        }}
        busy={false}
        perform={vi.fn()}
        onStatus={vi.fn()}
        onUpload={vi.fn()}
        onVersion={vi.fn()}
      />,
    );
    expect(html).toContain('exorig://assets/battle@1');
    expect(html).toContain('aria-label="查找文件"');
    expect(html).toContain('下载整包');
    expect(html).toContain('下载 sounds/11.wav');
    expect(html).not.toContain('上传新版本');
    expect(html).not.toContain('更改状态');
  });
});
