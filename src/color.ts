import { Raster } from './unwrap';

export type RGB = [number, number, number];

const LIN = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  LIN[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}
const labF = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);

export function rgb2lab(r: number, g: number, b: number): RGB {
  const R = LIN[r];
  const G = LIN[g];
  const B = LIN[b];
  const fx = labF((0.4124 * R + 0.3576 * G + 0.1805 * B) / 0.95047);
  const fy = labF(0.2126 * R + 0.7152 * G + 0.0722 * B);
  const fz = labF((0.0193 * R + 0.1192 * G + 0.9505 * B) / 1.08883);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

export const hex = (c: RGB) =>
  '#' + c.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('');
export const unhex = (h: string): RGB => [
  parseInt(h.slice(1, 3), 16),
  parseInt(h.slice(3, 5), 16),
  parseInt(h.slice(5, 7), 16),
];

/** k-means in Lab over a subsample. Returns cluster colours, most common first. */
export function autoPalette(img: Raster, k: number, lightWeight: number): RGB[] {
  const n = img.width * img.height;
  const stride = Math.max(1, Math.floor(n / 30000));
  const lab: number[] = [];
  const rgb: number[] = [];
  const d = img.data;
  for (let i = 0; i < n; i += stride) {
    if (d[i * 4 + 3] === 0) continue;
    const l = rgb2lab(d[i * 4], d[i * 4 + 1], d[i * 4 + 2]);
    lab.push(l[0] * lightWeight, l[1], l[2]);
    rgb.push(d[i * 4], d[i * 4 + 1], d[i * 4 + 2]);
  }
  const m = lab.length / 3;
  if (m === 0) return [];
  k = Math.min(k, m);
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
  const d2 = (i: number, c: number[]) =>
    (lab[i * 3] - c[0]) ** 2 + (lab[i * 3 + 1] - c[1]) ** 2 + (lab[i * 3 + 2] - c[2]) ** 2;
  // k-means++ seeding
  const cen: number[][] = [];
  const first = Math.floor(rnd() * m);
  cen.push([lab[first * 3], lab[first * 3 + 1], lab[first * 3 + 2]]);
  const best = new Float64Array(m).fill(Infinity);
  while (cen.length < k) {
    let tot = 0;
    for (let i = 0; i < m; i++) {
      best[i] = Math.min(best[i], d2(i, cen[cen.length - 1]));
      tot += best[i];
    }
    let r = rnd() * tot;
    let pick = m - 1;
    for (let i = 0; i < m; i++) {
      r -= best[i];
      if (r <= 0) {
        pick = i;
        break;
      }
    }
    cen.push([lab[pick * 3], lab[pick * 3 + 1], lab[pick * 3 + 2]]);
  }
  const asg = new Int32Array(m);
  let sums: number[][] = [];
  for (let it = 0; it < 20; it++) {
    sums = cen.map(() => [0, 0, 0, 0, 0, 0, 0]);
    for (let i = 0; i < m; i++) {
      let bi = 0;
      let bd = Infinity;
      for (let j = 0; j < cen.length; j++) {
        const dd = d2(i, cen[j]);
        if (dd < bd) {
          bd = dd;
          bi = j;
        }
      }
      asg[i] = bi;
      const s = sums[bi];
      s[0] += lab[i * 3];
      s[1] += lab[i * 3 + 1];
      s[2] += lab[i * 3 + 2];
      s[3] += rgb[i * 3];
      s[4] += rgb[i * 3 + 1];
      s[5] += rgb[i * 3 + 2];
      s[6]++;
    }
    for (let j = 0; j < cen.length; j++) {
      const s = sums[j];
      if (s[6] > 0) cen[j] = [s[0] / s[6], s[1] / s[6], s[2] / s[6]];
    }
  }
  return sums
    .filter((s) => s[6] > 0)
    .sort((a, b) => b[6] - a[6])
    .map((s) => [s[3] / s[6], s[4] / s[6], s[5] / s[6]] as RGB);
}

/**
 * Assign every pixel the `target` of its nearest swatch (Lab distance, with
 * lightness optionally down-weighted). Transparent pixels get target 0.
 */
export function classify(
  img: Raster,
  swatches: { rgb: RGB; target: number }[],
  lightWeight: number,
): Uint8Array {
  const n = img.width * img.height;
  const out = new Uint8Array(n);
  const k = swatches.length;
  if (k === 0) return out;
  const sl = new Float32Array(k * 3);
  swatches.forEach((s, i) => {
    const l = rgb2lab(Math.round(s.rgb[0]), Math.round(s.rgb[1]), Math.round(s.rgb[2]));
    sl[i * 3] = l[0] * lightWeight;
    sl[i * 3 + 1] = l[1];
    sl[i * 3 + 2] = l[2];
  });
  const tg = swatches.map((s) => s.target);
  const d = img.data;
  // Photos have few distinct colours relative to pixel count; cache by 15-bit colour.
  const cache = new Int16Array(32768).fill(-1);
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    if (d[p + 3] === 0) continue;
    const key = ((d[p] >> 3) << 10) | ((d[p + 1] >> 3) << 5) | (d[p + 2] >> 3);
    let t = cache[key];
    if (t < 0) {
      const l = rgb2lab(d[p] | 7, d[p + 1] | 7, d[p + 2] | 7);
      const L = l[0] * lightWeight;
      let bd = Infinity;
      let bi = 0;
      for (let j = 0; j < k; j++) {
        const dd = (L - sl[j * 3]) ** 2 + (l[1] - sl[j * 3 + 1]) ** 2 + (l[2] - sl[j * 3 + 2]) ** 2;
        if (dd < bd) {
          bd = dd;
          bi = j;
        }
      }
      t = cache[key] = tg[bi];
    }
    out[i] = t;
  }
  return out;
}

/**
 * Tube glare and shading run in bands along the tube, i.e. along rows of the
 * flattened strip. The two ends of the strip (beyond the decal) show bare
 * frame paint, so they give the lighting profile across rows: rows where the
 * paint reads brighter than usual carry added specular glare (subtract it),
 * rows where it reads darker are in shade (scale them up).
 */
export function rowNormalize(img: Raster, endFrac = 0.06): Raster {
  const { width: w, height: h, data: d } = img;
  const n = Math.max(2, Math.round(w * endFrac));
  const ref = [new Float32Array(h), new Float32Array(h), new Float32Array(h)];
  const vals: number[] = [];
  for (let y = 0; y < h; y++) {
    for (let ch = 0; ch < 3; ch++) {
      vals.length = 0;
      for (let x = 0; x < w; x++) {
        if (x >= n && x < w - n) continue;
        const p = (y * w + x) * 4;
        if (d[p + 3]) vals.push(d[p + ch]);
      }
      vals.sort((a, b) => a - b);
      ref[ch][y] = vals.length ? vals[vals.length >> 1] : -1;
    }
  }
  const out = new Uint8ClampedArray(d);
  for (let ch = 0; ch < 3; ch++) {
    const valid = Array.from(ref[ch]).filter((v) => v >= 0).sort((a, b) => a - b);
    if (!valid.length) continue;
    const g = valid[valid.length >> 1];
    for (let y = 0; y < h; y++) {
      const r = ref[ch][y];
      if (r < 0) continue;
      const add = r > g ? g - r : 0;
      const gain = r < g ? Math.min(3, (g + 6) / (r + 6)) : 1;
      for (let x = 0, p = y * w * 4 + ch; x < w; x++, p += 4) out[p] = (d[p] + add) * gain;
    }
  }
  return { data: out, width: w, height: h };
}

/** Replace each label with the most common label in its (2r+1)^2 neighbourhood. */
export function majorityFilter(labels: Uint8Array, w: number, h: number, r: number): Uint8Array {
  if (r <= 0) return labels.slice();
  const n = w * h;
  const present = new Set<number>();
  for (let i = 0; i < n; i++) present.add(labels[i]);
  if (present.size < 2) return labels.slice();
  const out = new Uint8Array(n);
  const best = new Uint32Array(n);
  const hs = new Uint16Array(n);
  const col = new Uint32Array(w);
  for (const l of present) {
    for (let y = 0; y < h; y++) {
      const row = y * w;
      let s = 0;
      for (let x = 0; x <= Math.min(r, w - 1); x++) if (labels[row + x] === l) s++;
      for (let x = 0; x < w; x++) {
        hs[row + x] = s;
        const xa = x + r + 1;
        const xr = x - r;
        if (xa < w && labels[row + xa] === l) s++;
        if (xr >= 0 && labels[row + xr] === l) s--;
      }
    }
    col.fill(0);
    for (let y = 0; y <= Math.min(r, h - 1); y++) for (let x = 0; x < w; x++) col[x] += hs[y * w + x];
    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) {
        const score = col[x] * 2 + (labels[row + x] === l ? 1 : 0);
        if (score > best[row + x]) {
          best[row + x] = score;
          out[row + x] = l;
        }
      }
      const ya = y + r + 1;
      const yr = y - r;
      if (ya < h) for (let x = 0; x < w; x++) col[x] += hs[ya * w + x];
      if (yr >= 0) for (let x = 0; x < w; x++) col[x] -= hs[yr * w + x];
    }
  }
  return out;
}
