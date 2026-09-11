import rig from '../../../assets/mascot/rave-orc.svg?raw';
import { PALETTES, poseTransforms, samplePose, type DanceMove } from './moves';

export const SPRITE = { width: 256, height: 288, columns: 8, rows: 6, frames: 48, beats: 8 } as const;

export function frameSvg(move: DanceMove, beat: number, palette = 0): string {
  const colors = PALETTES[palette] ?? PALETTES[0];
  const svg = new DOMParser().parseFromString(rig, 'image/svg+xml').documentElement;
  svg.setAttribute('width', String(SPRITE.width));
  svg.setAttribute('height', String(SPRITE.height));
  for (const [name, transform] of Object.entries(poseTransforms(samplePose(move, beat)))) svg.querySelector(`[data-part="${name}"]`)?.setAttribute('transform', transform);
  return new XMLSerializer().serializeToString(svg)
    .replaceAll('var(--rave-primary, #b3ff68)', colors.primary)
    .replaceAll('var(--rave-secondary, #b8a0ff)', colors.secondary);
}

/** Transparent PNG, row-major. SVG runtime remains the smoother and smaller option. */
export async function spriteSheet(move: DanceMove, palette = 0): Promise<string> {
  const canvas = document.createElement('canvas');
  canvas.width = SPRITE.width * SPRITE.columns;
  canvas.height = SPRITE.height * SPRITE.rows;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Canvas export is unavailable in this browser.');
  for (let frame = 0; frame < SPRITE.frames; frame++) {
    const source = new Blob([frameSvg(move, frame / SPRITE.frames * SPRITE.beats, palette)], { type: 'image/svg+xml' });
    const url = URL.createObjectURL(source);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      context.drawImage(img, (frame % SPRITE.columns) * SPRITE.width, Math.floor(frame / SPRITE.columns) * SPRITE.height);
    } finally { URL.revokeObjectURL(url); }
  }
  return canvas.toDataURL('image/png');
}
export async function downloadSheet(move: DanceMove, palette: number) {
  const link = document.createElement('a');
  link.href = await spriteSheet(move, palette);
  link.download = `ork-rave-${move}.png`;
  link.click();
}
