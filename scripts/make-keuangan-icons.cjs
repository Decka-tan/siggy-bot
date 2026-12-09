// Generates the /invoice/keuangan home-screen icons (aurora card on matte black).
// Run once: node scripts/make-keuangan-icons.cjs  (needs the `canvas` dependency).
const { createCanvas } = require('canvas');
const fs = require('fs');
const path = require('path');

function icon(size, { maskable = false } = {}) {
  const c = createCanvas(size, size);
  const g = c.getContext('2d');
  g.fillStyle = '#09090B';
  g.fillRect(0, 0, size, size);
  // Card inset: smaller for maskable so the safe zone (80%) keeps it whole.
  const pad = size * (maskable ? 0.2 : 0.14);
  const w = size - pad * 2;
  const h = w * 0.66;
  const x = pad;
  const y = (size - h) / 2;
  const r = w * 0.14;
  g.save();
  g.beginPath();
  g.roundRect(x, y, w, h, r);
  g.clip();
  const blobs = [
    [0.15, 0.2, '#7DF9FF'], [0.85, 0.15, '#B9A6FF'], [0.2, 0.95, '#E8FF5A'], [0.9, 0.9, '#7DF9C6'], [0.55, 0.5, '#FF9ECF'],
  ];
  g.fillStyle = '#B9A6FF';
  g.fillRect(x, y, w, h);
  for (const [bx, by, col] of blobs) {
    const gr = g.createRadialGradient(x + bx * w, y + by * h, 0, x + bx * w, y + by * h, w * 0.7);
    gr.addColorStop(0, col);
    gr.addColorStop(1, col + '00');
    g.fillStyle = gr;
    g.fillRect(x, y, w, h);
  }
  g.restore();
  // "Rp" mark
  g.fillStyle = '#09090B';
  g.font = `700 ${Math.round(h * 0.42)}px sans-serif`;
  g.textBaseline = 'alphabetic';
  g.fillText('Rp', x + w * 0.1, y + h * 0.82);
  return c.toBuffer('image/png');
}

const out = path.join(__dirname, '..', 'public', 'keuangan');
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, 'apple-touch-icon.png'), icon(180));
fs.writeFileSync(path.join(out, 'icon-192.png'), icon(192));
fs.writeFileSync(path.join(out, 'icon-512.png'), icon(512));
fs.writeFileSync(path.join(out, 'icon-maskable-512.png'), icon(512, { maskable: true }));
console.log('icons written to', out);
