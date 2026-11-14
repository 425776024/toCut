import type { Project } from '../core/types';
import { layerGeometry } from './plan.mjs';

/** Avoid a GPU graph only for unscaled, opaque video cuts with no compositing. */
export function canUseCanvasExport(project: Project): boolean {
  if (project.timeline.transitions?.length) return false;
  const items = project.timeline.tracks
    .filter((track) => track.visible && track.type !== 'audio')
    .flatMap((track) => track.items.filter((item) => item.enabled && item.clip.type !== 'audio'));
  if (!items.length) return false;
  const { width, height } = project.canvas;
  for (const { clip } of items) {
    const asset = project.assets.find((candidate) => candidate.id === clip.assetId);
    if (
      clip.type !== 'video' ||
      !asset ||
      asset.width !== width ||
      asset.height !== height ||
      clip.effects?.length ||
      Object.keys(clip.automation || {}).length ||
      (clip.visual.blendMode && clip.visual.blendMode !== 'normal')
    )
      return false;
    const geometry = layerGeometry(project, clip.visual, width, height, width, height);
    if (
      geometry.opacity !== 1 ||
      geometry.matrix.some(
        (value: number, i: number) => value !== [width, 0, 0, height, 0, 0][i]
      ) ||
      geometry.crop.some((value: number, i: number) => value !== [0, 0, 1, 1][i])
    )
      return false;
  }
  const ordered = [...items].sort((a, b) => a.placement.begin - b.placement.begin);
  return ordered.every((item, i) => !i || item.placement.begin >= ordered[i - 1].placement.end);
}

/** Yield to cancellation/messages without adding a nested timer delay on supported browsers. */
export function yieldToBrowser(): Promise<void> {
  const scheduler = (
    globalThis as typeof globalThis & {
      scheduler?: { yield?: () => Promise<void> };
    }
  ).scheduler;
  return scheduler?.yield ? scheduler.yield() : new Promise((resolve) => setTimeout(resolve, 0));
}
