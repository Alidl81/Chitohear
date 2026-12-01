import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const here = path.dirname(fileURLToPath(import.meta.url));
const output = path.resolve(here, '../public/icons');
mkdirSync(output, { recursive: true });

const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  crcTable[n] = c >>> 0;
}

function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const name = Buffer.from(type, 'ascii');
  const result = Buffer.alloc(12 + data.length);
  result.writeUInt32BE(data.length, 0);
  name.copy(result, 4);
  data.copy(result, 8);
  result.writeUInt32BE(crc32(Buffer.concat([name, data])), 8 + data.length);
  return result;
}

function color(hex) {
  return [
    parseInt(hex.slice(1, 3), 16),
    parseInt(hex.slice(3, 5), 16),
    parseInt(hex.slice(5, 7), 16),
    255
  ];
}

function renderIcon(size) {
  const scale = 3;
  const width = size * scale;
  const high = new Uint8Array(width * width * 4);
  const background = color('#0a1123');
  for (let i = 0; i < width * width; i += 1) high.set(background, i * 4);

  function pixel(x, y, rgba) {
    if (x < 0 || y < 0 || x >= width || y >= width) return;
    high.set(rgba, (y * width + x) * 4);
  }

  function circle(cx, cy, radius, fill, stroke = 0, strokeColor = fill) {
    const outer = radius + stroke / 2;
    const inner = Math.max(0, radius - stroke / 2);
    const x0 = Math.max(0, Math.floor(cx - outer));
    const x1 = Math.min(width - 1, Math.ceil(cx + outer));
    const y0 = Math.max(0, Math.floor(cy - outer));
    const y1 = Math.min(width - 1, Math.ceil(cy + outer));
    for (let y = y0; y <= y1; y += 1) {
      for (let x = x0; x <= x1; x += 1) {
        const distance = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
        if (distance <= outer) pixel(x, y, distance >= inner ? strokeColor : fill);
      }
    }
  }

  function line(x1, y1, x2, y2, thickness, fill) {
    const minX = Math.max(0, Math.floor(Math.min(x1, x2) - thickness));
    const maxX = Math.min(width - 1, Math.ceil(Math.max(x1, x2) + thickness));
    const minY = Math.max(0, Math.floor(Math.min(y1, y2) - thickness));
    const maxY = Math.min(width - 1, Math.ceil(Math.max(y1, y2) + thickness));
    const dx = x2 - x1;
    const dy = y2 - y1;
    const lengthSquared = dx * dx + dy * dy;
    for (let y = minY; y <= maxY; y += 1) {
      for (let x = minX; x <= maxX; x += 1) {
        const t = Math.max(0, Math.min(1, ((x + 0.5 - x1) * dx + (y + 0.5 - y1) * dy) / lengthSquared));
        const px = x1 + t * dx;
        const py = y1 + t * dy;
        if (Math.hypot(x + 0.5 - px, y + 0.5 - py) <= thickness / 2) pixel(x, y, fill);
      }
    }
  }

  const c = width * 0.49;
  const cy = width * 0.53;
  const disc = width * 0.345;
  circle(c, cy, disc, color('#ff8847'), width * 0.014, color('#ffd08a'));
  circle(c, cy, disc * 0.89, color('#141e33'));
  for (const factor of [0.78, 0.63, 0.48]) {
    circle(c, cy, disc * factor, color('#141e33'), width * 0.006, color('#52617b'));
  }
  circle(c, cy, width * 0.125, color('#f45b43'));
  circle(c, cy, width * 0.078, color('#ffbd52'));
  circle(c, cy, width * 0.017, color('#0d172b'));

  const pivotX = width * 0.75;
  const pivotY = width * 0.17;
  circle(pivotX, pivotY, width * 0.043, color('#e5eaf2'), width * 0.009, color('#68768f'));
  line(pivotX, pivotY, width * 0.645, width * 0.425, width * 0.022, color('#d9e1ee'));
  circle(width * 0.645, width * 0.425, width * 0.025, color('#ffbd52'));

  const finalPixels = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const sums = [0, 0, 0, 0];
      for (let sy = 0; sy < scale; sy += 1) {
        for (let sx = 0; sx < scale; sx += 1) {
          const offset = (((y * scale + sy) * width) + (x * scale + sx)) * 4;
          for (let channel = 0; channel < 4; channel += 1) sums[channel] += high[offset + channel];
        }
      }
      const target = (y * size + x) * 4;
      for (let channel = 0; channel < 4; channel += 1) finalPixels[target + channel] = Math.round(sums[channel] / (scale * scale));
    }
  }

  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y += 1) {
    raw[y * (stride + 1)] = 0;
    finalPixels.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 6;
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ]);
  return png;
}

const icon192 = renderIcon(192);
const icon512 = renderIcon(512);
writeFileSync(path.join(output, 'icon-192.png'), icon192);
writeFileSync(path.join(output, 'icon-512.png'), icon512);
writeFileSync(path.join(output, 'icon-maskable-512.png'), icon512);
writeFileSync(path.join(output, 'apple-touch-icon.png'), renderIcon(180));
process.stdout.write('Generated Chitohear PWA icons.\n');
