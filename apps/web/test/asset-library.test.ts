import { afterEach, expect, it, vi } from 'vitest';
import { ExoRigApiClient } from '../src/api/client';
import { upload } from '../src/api/assets';
afterEach(() => vi.unstubAllGlobals());
it('preserves nested paths and keeps control plane credentials off storage requests', async () => {
  const client = new ExoRigApiClient({
    baseUrl: 'https://api.test',
    accessToken: 'token',
    tenantId: 'tenant',
  });
  const file = new File(['shader'], 'pine.wgsl');
  Object.defineProperty(file, 'webkitRelativePath', { value: 'Package/Shaders/pine.wgsl' });
  const steps: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    steps.push(url);
    if (url === 'https://store.test/object') {
      expect(init.method).toBe('PUT');
      expect(init.body).toBe(file);
      expect(init.headers).toEqual({ 'x-amz-checksum-sha256': 'checksum' });
      return new Response('');
    }
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer token');
    const b = JSON.parse(String(init.body));
    expect(b.files[0].path).toBe('Shaders/pine.wgsl');
    if (url.endsWith('/prepare'))
      return Response.json({
        files: [
          {
            sha256: b.files[0].sha256,
            upload_url: 'https://store.test/object',
            headers: { 'x-amz-checksum-sha256': 'checksum' },
          },
        ],
      });
    return Response.json({ id: 'id', version: 1 });
  });
  const r = await upload(client, [file], { name: 'Pine', type: 'shader' });
  expect(r.version).toBe(1);
  expect(steps).toEqual([
    'https://api.test/api/v1/assets/prepare',
    'https://store.test/object',
    'https://api.test/api/v1/assets/publish',
  ]);
});
it('does not publish if storage rejects a file', async () => {
  const asset = vi
    .fn()
    .mockImplementation(async (_, input) => ({
      files: [{ ...input.files[0], upload_url: 'https://store.test/object' }],
    }));
  vi.stubGlobal('fetch', async () => new Response('', { status: 403 }));
  await expect(upload({ asset }, [new File(['data'], 'project.tres')], {})).rejects.toThrow(
    'Upload failed',
  );
  expect(asset).toHaveBeenCalledTimes(1);
});
