// QR code -> PNG inside the Worker (no canvas, no wasm).
// The QR matrix comes from the pure-JS core of the `qrcode` package; the PNG is
// written by hand and compressed with the platform's CompressionStream.
// @ts-expect-error - no types for the core module
import QRCore from "qrcode/lib/core/qrcode";

type RGB = [number, number, number];

function hexToRgb(hex: string | undefined, fallback: RGB): RGB {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex ?? "");
  if (!m) return fallback;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

async function zlib(data: Uint8Array): Promise<Uint8Array> {
  // "deflate" = zlib format (RFC 1950), which is what PNG's IDAT expects
  const stream = new Blob([data]).stream().pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export type QrOptions = { size?: number; margin?: number; fg?: string; bg?: string };

/** Returns a PNG of `text` as a QR code (~`size` px square). */
export async function qrPng(text: string, opts: QrOptions = {}): Promise<Uint8Array> {
  const qr = QRCore.create(text, { errorCorrectionLevel: "M" });
  const n: number = qr.modules.size;
  const mods: Uint8Array = qr.modules.data;
  const margin = Math.max(0, Math.min(opts.margin ?? 4, 10));
  const cells = n + margin * 2;
  const scale = Math.max(2, Math.min(Math.round((opts.size ?? 512) / cells), 40));
  const px = cells * scale;
  const fg = hexToRgb(opts.fg, [17, 17, 17]);
  const bg = hexToRgb(opts.bg, [255, 255, 255]);

  // raw scanlines: 1 filter byte (0 = none) + RGB per pixel
  const stride = 1 + px * 3;
  const raw = new Uint8Array(stride * px);
  for (let y = 0; y < px; y++) {
    const row = y * stride;
    const my = Math.floor(y / scale) - margin;
    for (let x = 0; x < px; x++) {
      const mx = Math.floor(x / scale) - margin;
      const dark = my >= 0 && my < n && mx >= 0 && mx < n && mods[my * n + mx] === 1;
      const c = dark ? fg : bg;
      const o = row + 1 + x * 3;
      raw[o] = c[0]; raw[o + 1] = c[1]; raw[o + 2] = c[2];
    }
  }

  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, px);
  dv.setUint32(4, px);
  ihdr.set([8, 2, 0, 0, 0], 8); // 8-bit, truecolor RGB
  const parts = [
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", await zlib(raw)),
    chunk("IEND", new Uint8Array(0)),
  ];
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}
