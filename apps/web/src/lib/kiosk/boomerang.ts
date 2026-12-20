import { drawFrame, type Rotation } from "./frame";

// The last second and a half before a shutter, as one tall JPEG of stacked frames. The server makes
// the back-and-forth GIF from it (apps/api/src/photos/boomerang.ts has the same frame count).
export const LOOP_FRAMES = 12;
export const LOOP_MS = 125;
const LONGEST = 480; // keeps the GIF at a size phones open quickly

export interface Loop { blob: Blob; motion: number } // motion: how different the first and last frames are

export class LoopRing {
  private frames: HTMLCanvasElement[] = [];

  clear() { this.frames = []; }

  add(el: HTMLVideoElement | HTMLImageElement, rotation: Rotation, aspect: number) {
    const c = this.frames.length < LOOP_FRAMES ? document.createElement("canvas") : this.frames.shift()!;
    if (drawFrame(c, el, rotation, aspect, (s) => LONGEST / Math.max(s.width, s.height))) this.frames.push(c);
  }

  /** null when there weren't enough frames (a one-second countdown) or they can't be read. */
  async take(): Promise<Loop | null> {
    const f = this.frames;
    this.frames = [];
    const { width, height } = f[0] ?? {};
    if (f.length < LOOP_FRAMES || f.some((c) => c.width !== width || c.height !== height)) return null;
    try {
      const strip = document.createElement("canvas");
      strip.width = width;
      strip.height = height * LOOP_FRAMES;
      const g = strip.getContext("2d")!;
      f.forEach((c, i) => g.drawImage(c, 0, i * height));
      const motion = difference(f[0], f[LOOP_FRAMES - 1]);
      const blob = await new Promise<Blob | null>((r) => strip.toBlob(r, "image/jpeg", 0.85));
      return blob && { blob, motion };
    } catch { return null; } // a cross-origin live view can't be read: no boomerang, never a lost photo
  }
}

function difference(a: HTMLCanvasElement, b: HTMLCanvasElement) {
  const [x, y] = [a, b].map((c) => {
    const s = document.createElement("canvas");
    s.width = s.height = 24;
    const g = s.getContext("2d")!;
    g.drawImage(c, 0, 0, 24, 24);
    return g.getImageData(0, 0, 24, 24).data;
  });
  return x.reduce((sum, v, i) => sum + Math.abs(v - y[i]), 0);
}
