/**
 * Turn a picture into a WhatsApp sticker: 512x512 WebP, the picture fitted
 * inside on a transparent background, kept under WhatsApp's 100 KB limit
 * for still stickers.
 */
import sharp from 'sharp';

const MAX_BYTES = 100 * 1024;

// "make this a sticker", "sticker this", "turn am to sticker".
const STICKER_INTENT = /\b(make|turn|convert|change)\b.{0,25}\bstickers?\b|\bsticker\s+(this|it|am|that|me)\b|\binto (a )?sticker\b/i;

export function wantsSticker(text) {
  return STICKER_INTENT.test(String(text ?? ''));
}

/** Image bytes (jpeg/png/webp) -> sticker WebP bytes. Throws on a bad image. */
export async function toSticker(input) {
  const base = sharp(input, { animated: false })
    .rotate()
    .resize(512, 512, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } });
  let out = null;
  for (const quality of [85, 70, 55, 40, 25]) {
    out = await base.clone().webp({ quality, effort: 4 }).toBuffer();
    if (out.length <= MAX_BYTES) break;
  }
  return out;
}
