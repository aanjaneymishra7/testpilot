/**
 * Pixel comparison of two PNG screenshots (SCOPE-3 step 3). Images may come from hostile pages, so dimensions are read
 * from the PNG header and refused BEFORE decoding (no decompression bombs), and only PNGs within the capture limits are
 * decoded. Anti-aliasing differences are ignored; small noise below the tolerance doesn't count as a change.
 */
import { PNG } from 'pngjs';
import pixelmatch from 'pixelmatch';

export const DIFF_LIMITS = { maxWidth: 1920, maxHeight: 8000, maxBytes: 30 * 1024 * 1024 };
export interface DiffResult { status: 'unchanged' | 'changed' | 'size-changed'; ratio: number; pixels: number; diffPng?: Buffer; width: number; height: number; }

/** Width/height from the IHDR chunk, or throws if this isn't a PNG we accept. */
export function pngSize(buf: Buffer): { width: number; height: number } {
  if (buf.length < 33 || buf.length > DIFF_LIMITS.maxBytes || buf.readUInt32BE(0) !== 0x89504e47 || buf.toString('latin1', 12, 16) !== 'IHDR') throw new Error('not a PNG');
  const width = buf.readUInt32BE(16), height = buf.readUInt32BE(20);
  if (!width || !height || width > DIFF_LIMITS.maxWidth || height > DIFF_LIMITS.maxHeight) throw new Error(`PNG too large (${width}x${height})`);
  return { width, height };
}

export function diffPng(baseline: Buffer, current: Buffer, tolerance = 0.001): DiffResult {
  const a = pngSize(baseline), b = pngSize(current);
  const A = PNG.sync.read(baseline), B = PNG.sync.read(current);
  const width = Math.min(a.width, b.width), height = Math.min(a.height, b.height);
  const crop = (p: PNG) => {
    if (p.width === width && p.height === height) return p.data;
    const out = Buffer.alloc(width * height * 4);
    for (let y = 0; y < height; y++) p.data.copy(out, y * width * 4, y * p.width * 4, y * p.width * 4 + width * 4);
    return out;
  };
  const out = new PNG({ width, height });
  const pixels = pixelmatch(crop(A), crop(B), out.data, width, height, { threshold: 0.1, includeAA: false, alpha: 0.3, diffColor: [255, 0, 0] });
  const ratio = pixels / (width * height);
  const sizeChanged = a.width !== b.width || a.height !== b.height;
  const status = sizeChanged ? 'size-changed' : ratio > tolerance ? 'changed' : 'unchanged';
  return { status, ratio, pixels, width, height, diffPng: status === 'unchanged' ? undefined : PNG.sync.write(out) };
}
