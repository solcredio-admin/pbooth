import sharp from "sharp";

// The kiosk uploads one JPEG: this many live-view frames stacked top to bottom (apps/web/src/lib/kiosk/boomerang.ts).
const FRAMES = 12;
const DELAY_MS = 80;
const MAX_FRAME_DIM = 640;

/** The stacked frames as a GIF that plays forward, then back, forever. null when it isn't such a picture. */
export async function boomerang(strip: Buffer) {
  const meta = await sharp(strip).metadata();
  if (!meta.width || !meta.height || meta.width > MAX_FRAME_DIM || meta.height > MAX_FRAME_DIM * FRAMES) return null;
  const { data, info } = await sharp(strip).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width, channels } = info, height = info.height / FRAMES;
  if (!Number.isInteger(height)) return null;
  const size = width * height * channels;
  const frame = (i: number) => data.subarray(i * size, (i + 1) * size);
  const order = [...Array(FRAMES).keys()];
  const play = [...order, ...order.slice(1, -1).reverse()];
  const gif = await sharp(Buffer.concat(play.map(frame)), { raw: { width, height: height * play.length, channels, pageHeight: height } })
    .gif({ loop: 0, delay: play.map(() => DELAY_MS), effort: 4 }).toBuffer();
  const still = await sharp(frame(FRAMES >> 1), { raw: { width, height, channels } }).jpeg({ quality: 78, mozjpeg: true }).toBuffer();
  return { gif, still, width, height };
}

/** The file people get: the GIF for a boomerang, the photo itself for everything else. */
export const fileOf = (p: { kind: string; index: number; key: string; previewKey?: string | null }) =>
  p.kind === "BOOMERANG" ? { key: p.previewKey ?? p.key, name: "boomerang", ext: "gif" }
    : { key: p.key, name: p.kind === "DESIGN" ? "design" : `photo-${p.index}`, ext: "jpg" };
