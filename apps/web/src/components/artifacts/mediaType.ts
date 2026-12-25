import type { WorkerArtifact } from '../../types/exorig';

export type ArtifactMediaKind = 'image' | 'video' | 'model3d' | 'report' | 'other';

function lowerExt(filename: string): string {
  const idx = filename.lastIndexOf('.');
  if (idx < 0) return '';
  return filename.slice(idx).toLowerCase();
}

export function classifyArtifact(
  art: Pick<WorkerArtifact, 'filename' | 'content_type'>,
): ArtifactMediaKind {
  const ext = lowerExt(art.filename || '');
  const ct = (art.content_type || '').toLowerCase();

  if (ext === '.glb' || ext === '.gltf' || ct.startsWith('model/gltf')) {
    return 'model3d';
  }
  if (ext === '.mp4' || ext === '.webm' || ext === '.mov' || ct.startsWith('video/')) {
    return 'video';
  }
  if (
    ext === '.png' ||
    ext === '.jpg' ||
    ext === '.jpeg' ||
    ext === '.webp' ||
    ext === '.gif' ||
    ext === '.svg' ||
    ct.startsWith('image/')
  ) {
    return 'image';
  }
  if (ext === '.json' || ct.includes('application/json')) {
    return 'report';
  }
  return 'other';
}

export function artifactExtensionBadge(filename: string): string {
  const ext = lowerExt(filename).replace(/^\./, '');
  return ext ? ext.toUpperCase() : 'FILE';
}
