// Bitmap mask -> smooth closed Bezier outlines.
// Pipeline: gaussian blur -> marching squares (sub-pixel) -> corner detection
// -> Schneider least-squares cubic fitting between corners.

export interface Loop {
  x0: number;
  y0: number;
  /** 6 numbers per cubic segment: c1x c1y c2x c2y x y */
  curves: number[];
  /** signed area of the traced polygon, px^2 (holes have the opposite sign to outlines) */
  area: number;
}

export interface TraceOpts {
  sigma: number; // edge smoothing, px
  minArea: number; // drop outlines/holes smaller than this, px^2
  tolerance: number; // max curve-fit error, px
  cornerAngle: number; // degrees; sharper turns than this stay sharp
}

function gaussBlur(src: Float32Array, w: number, h: number, sigma: number): Float32Array {
  if (sigma < 0.05) return src;
  const r = Math.max(1, Math.ceil(sigma * 3));
  const k = new Float32Array(2 * r + 1);
  let sum = 0;
  for (let i = -r; i <= r; i++) sum += k[i + r] = Math.exp((-i * i) / (2 * sigma * sigma));
  for (let i = 0; i < k.length; i++) k[i] /= sum;
  const tmp = new Float32Array(w * h);
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let s = 0;
      const lo = Math.max(-r, -x);
      const hi = Math.min(r, w - 1 - x);
      for (let i = lo; i <= hi; i++) s += src[row + x + i] * k[i + r];
      tmp[row + x] = s;
    }
  }
  for (let y = 0; y < h; y++) {
    const lo = Math.max(-r, -y);
    const hi = Math.min(r, h - 1 - y);
    for (let x = 0; x < w; x++) {
      let s = 0;
      for (let i = lo; i <= hi; i++) s += tmp[(y + i) * w + x] * k[i + r];
      out[y * w + x] = s;
    }
  }
  return out;
}

/** Closed iso-contours at 0.5 as point lists in pixel coordinates (pixel centers at +0.5). */
export function contours(mask: Uint8Array, w: number, h: number, sigma: number): { xs: number[]; ys: number[] }[] {
  const pad = 2;
  const gw = w + 2 * pad;
  const gh = h + 2 * pad;
  let g: Float32Array = new Float32Array(gw * gh);
  for (let y = 0; y < h; y++) {
    const o = (y + pad) * gw + pad;
    const m = y * w;
    for (let x = 0; x < w; x++) g[o + x] = mask[m + x];
  }
  g = gaussBlur(g, gw, gh, sigma);
  // keep the outermost ring empty so every contour closes
  for (let x = 0; x < gw; x++) g[x] = g[(gh - 1) * gw + x] = 0;
  for (let y = 0; y < gh; y++) g[y * gw] = g[y * gw + gw - 1] = 0;

  const iso = 0.5;
  const NV = gw * gh;
  const next = new Int32Array(2 * NV).fill(-1);
  for (let y = 0; y < gh - 1; y++) {
    for (let x = 0; x < gw - 1; x++) {
      const i = y * gw + x;
      const tl = g[i] >= iso ? 8 : 0;
      const tr = g[i + 1] >= iso ? 4 : 0;
      const br = g[i + gw + 1] >= iso ? 2 : 0;
      const bl = g[i + gw] >= iso ? 1 : 0;
      const idx = tl | tr | br | bl;
      if (idx === 0 || idx === 15) continue;
      const T = i;
      const B = i + gw;
      const L = NV + i;
      const R = NV + i + 1;
      // Directed so the inside is always on the same side.
      switch (idx) {
        case 1: next[L] = B; break;
        case 2: next[B] = R; break;
        case 3: next[L] = R; break;
        case 4: next[R] = T; break;
        case 6: next[B] = T; break;
        case 7: next[L] = T; break;
        case 8: next[T] = L; break;
        case 9: next[T] = B; break;
        case 11: next[T] = R; break;
        case 12: next[R] = L; break;
        case 13: next[R] = B; break;
        case 14: next[B] = L; break;
        case 5:
        case 10: {
          const mid = (g[i] + g[i + 1] + g[i + gw] + g[i + gw + 1]) / 4 >= iso;
          if (idx === 5) {
            if (mid) { next[L] = T; next[R] = B; } else { next[R] = T; next[L] = B; }
          } else {
            if (mid) { next[T] = R; next[B] = L; } else { next[T] = L; next[B] = R; }
          }
        }
      }
    }
  }
  const loops: { xs: number[]; ys: number[] }[] = [];
  for (let s = 0; s < 2 * NV; s++) {
    if (next[s] < 0) continue;
    const xs: number[] = [];
    const ys: number[] = [];
    let e = s;
    while (e >= 0 && next[e] >= 0) {
      if (e < NV) {
        const v0 = g[e];
        const t = (iso - v0) / (g[e + 1] - v0);
        xs.push((e % gw) + t - pad + 0.5);
        ys.push(((e / gw) | 0) - pad + 0.5);
      } else {
        const q = e - NV;
        const v0 = g[q];
        const t = (iso - v0) / (g[q + gw] - v0);
        xs.push((q % gw) - pad + 0.5);
        ys.push(((q / gw) | 0) + t - pad + 0.5);
      }
      const nx = next[e];
      next[e] = -1;
      e = nx;
    }
    if (xs.length >= 3) loops.push({ xs, ys });
  }
  return loops;
}

function polyArea(xs: number[], ys: number[]): number {
  let a = 0;
  for (let i = 0, n = xs.length; i < n; i++) {
    const j = (i + 1) % n;
    a += xs[i] * ys[j] - xs[j] * ys[i];
  }
  return a / 2;
}

// ---- Schneider curve fitting (Graphics Gems I) ----

type V2 = [number, number];
const norm2 = (x: number, y: number): V2 => {
  const l = Math.hypot(x, y) || 1;
  return [x / l, y / l];
};

function bez(b: number[], t: number, o: number): number {
  const m = 1 - t;
  return m * m * m * b[o] + 3 * m * m * t * b[o + 2] + 3 * m * t * t * b[o + 4] + t * t * t * b[o + 6];
}

function fitCubic(
  xs: number[], ys: number[], first: number, last: number,
  t1: V2, t2: V2, errSq: number, out: number[], depth: number,
) {
  const n = last - first + 1;
  if (n === 2) {
    const d = Math.hypot(xs[last] - xs[first], ys[last] - ys[first]) / 3;
    out.push(xs[first] + t1[0] * d, ys[first] + t1[1] * d, xs[last] + t2[0] * d, ys[last] + t2[1] * d, xs[last], ys[last]);
    return;
  }
  let u = new Float64Array(n);
  for (let i = 1; i < n; i++)
    u[i] = u[i - 1] + Math.hypot(xs[first + i] - xs[first + i - 1], ys[first + i] - ys[first + i - 1]);
  const total = u[n - 1] || 1;
  for (let i = 1; i < n; i++) u[i] /= total;

  let b = generate(xs, ys, first, last, u, t1, t2);
  let [maxErr, split] = maxError(xs, ys, first, last, b, u);
  if (maxErr < errSq) return void out.push(b[2], b[3], b[4], b[5], b[6], b[7]);
  if (maxErr < errSq * 16) {
    for (let it = 0; it < 4; it++) {
      const up = new Float64Array(n);
      for (let i = 0; i < n; i++) up[i] = newton(b, xs[first + i], ys[first + i], u[i]);
      b = generate(xs, ys, first, last, up, t1, t2);
      [maxErr, split] = maxError(xs, ys, first, last, b, up);
      if (maxErr < errSq) return void out.push(b[2], b[3], b[4], b[5], b[6], b[7]);
      u = up;
    }
  }
  if (depth > 40) return void out.push(b[2], b[3], b[4], b[5], b[6], b[7]);
  const lo = Math.max(first, split - 1);
  const hi = Math.min(last, split + 1);
  const tc = norm2(xs[lo] - xs[hi], ys[lo] - ys[hi]);
  fitCubic(xs, ys, first, split, t1, tc, errSq, out, depth + 1);
  fitCubic(xs, ys, split, last, [-tc[0], -tc[1]], t2, errSq, out, depth + 1);
}

function generate(xs: number[], ys: number[], first: number, last: number, u: Float64Array, t1: V2, t2: V2): number[] {
  const n = last - first + 1;
  const x0 = xs[first], y0 = ys[first], x3 = xs[last], y3 = ys[last];
  let c00 = 0, c01 = 0, c11 = 0, X0 = 0, X1 = 0;
  for (let i = 0; i < n; i++) {
    const t = u[i];
    const m = 1 - t;
    const b0 = m * m * m, b1 = 3 * m * m * t, b2 = 3 * m * t * t, b3 = t * t * t;
    const a1x = t1[0] * b1, a1y = t1[1] * b1, a2x = t2[0] * b2, a2y = t2[1] * b2;
    c00 += a1x * a1x + a1y * a1y;
    c01 += a1x * a2x + a1y * a2y;
    c11 += a2x * a2x + a2y * a2y;
    const tx = xs[first + i] - (x0 * (b0 + b1) + x3 * (b2 + b3));
    const ty = ys[first + i] - (y0 * (b0 + b1) + y3 * (b2 + b3));
    X0 += a1x * tx + a1y * ty;
    X1 += a2x * tx + a2y * ty;
  }
  const det = c00 * c11 - c01 * c01;
  let al = Math.abs(det) < 1e-12 ? 0 : (X0 * c11 - X1 * c01) / det;
  let ar = Math.abs(det) < 1e-12 ? 0 : (c00 * X1 - c01 * X0) / det;
  const seg = Math.hypot(x3 - x0, y3 - y0);
  const eps = 1e-6 * seg;
  if (al < eps || ar < eps || al > seg * 4 || ar > seg * 4) al = ar = seg / 3;
  return [x0, y0, x0 + t1[0] * al, y0 + t1[1] * al, x3 + t2[0] * ar, y3 + t2[1] * ar, x3, y3];
}

function maxError(xs: number[], ys: number[], first: number, last: number, b: number[], u: Float64Array): [number, number] {
  let max = 0;
  let split = (first + last) >> 1;
  for (let i = first + 1; i < last; i++) {
    const t = u[i - first];
    const dx = bez(b, t, 0) - xs[i];
    const dy = bez(b, t, 1) - ys[i];
    const d = dx * dx + dy * dy;
    if (d >= max) {
      max = d;
      split = i;
    }
  }
  return [max, split];
}

function newton(b: number[], px: number, py: number, t: number): number {
  const m = 1 - t;
  const qx = bez(b, t, 0) - px;
  const qy = bez(b, t, 1) - py;
  const d1 = (o: number) => 3 * (m * m * (b[o + 2] - b[o]) + 2 * m * t * (b[o + 4] - b[o + 2]) + t * t * (b[o + 6] - b[o + 4]));
  const d2 = (o: number) => 6 * (m * (b[o + 4] - 2 * b[o + 2] + b[o]) + t * (b[o + 6] - 2 * b[o + 4] + b[o + 2]));
  const q1x = d1(0), q1y = d1(1);
  const den = q1x * q1x + q1y * q1y + qx * d2(0) + qy * d2(1);
  if (Math.abs(den) < 1e-12) return t;
  return Math.min(1, Math.max(0, t - (qx * q1x + qy * q1y) / den));
}

/** Fit a closed point loop with cubics, keeping sharp corners sharp. */
export function fitLoop(xs: number[], ys: number[], tolerance: number, cornerAngle: number): Loop {
  const n = xs.length;
  const area = polyArea(xs, ys);
  const K = 4;
  if (n < 2 * K + 4) {
    const curves: number[] = [];
    for (let i = 1; i <= n; i++) {
      const a = i - 1, b = i % n;
      curves.push(
        xs[a] + (xs[b] - xs[a]) / 3, ys[a] + (ys[b] - ys[a]) / 3,
        xs[a] + ((xs[b] - xs[a]) * 2) / 3, ys[a] + ((ys[b] - ys[a]) * 2) / 3, xs[b], ys[b],
      );
    }
    return { x0: xs[0], y0: ys[0], curves, area };
  }
  // turning angle at each point, measured K samples either side
  const turn = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const p = (i - K + n) % n;
    const q = (i + K) % n;
    const ax = xs[i] - xs[p], ay = ys[i] - ys[p], bx = xs[q] - xs[i], by = ys[q] - ys[i];
    turn[i] = Math.abs(Math.atan2(ax * by - ay * bx, ax * bx + ay * by));
  }
  const thr = (cornerAngle * Math.PI) / 180;
  const corners: number[] = [];
  for (let i = 0; i < n; i++) {
    if (turn[i] < thr) continue;
    let isMax = true;
    for (let d = 1; d <= K && isMax; d++) {
      if (turn[(i + d) % n] > turn[i] || turn[(i - d + n) % n] >= turn[i]) isMax = false;
    }
    if (isMax) corners.push(i);
  }
  const isCorner = corners.length > 0;
  const splits = isCorner ? corners : [0, n >> 1];
  // unroll so each run is a contiguous index range
  const s0 = splits[0];
  const ux: number[] = new Array(n + 1);
  const uy: number[] = new Array(n + 1);
  for (let i = 0; i <= n; i++) {
    ux[i] = xs[(s0 + i) % n];
    uy[i] = ys[(s0 + i) % n];
  }
  const cuts = splits.map((s) => s - s0);
  cuts.push(n);
  const curves: number[] = [];
  const errSq = tolerance * tolerance;
  const at = (i: number): [number, number] => {
    const j = ((i % n) + n) % n;
    return [ux[j], uy[j]];
  };
  for (let c = 0; c + 1 < cuts.length; c++) {
    const a = cuts[c];
    const b = cuts[c + 1];
    if (b - a < 1) continue;
    let t1: V2, t2: V2;
    if (isCorner) {
      const m = Math.min(K, b - a);
      t1 = norm2(ux[a + m] - ux[a], uy[a + m] - uy[a]);
      t2 = norm2(ux[b - m] - ux[b], uy[b - m] - uy[b]);
    } else {
      // smooth split: shared centerd tangent keeps the join continuous
      const [ax1, ay1] = at(a + 2), [ax0, ay0] = at(a - 2);
      const [bx1, by1] = at(b + 2), [bx0, by0] = at(b - 2);
      t1 = norm2(ax1 - ax0, ay1 - ay0);
      t2 = norm2(bx0 - bx1, by0 - by1);
    }
    fitCubic(ux, uy, a, b, t1, t2, errSq, curves, 0);
  }
  return { x0: ux[0], y0: uy[0], curves, area };
}

export function traceMask(mask: Uint8Array, w: number, h: number, o: TraceOpts): Loop[] {
  const out: Loop[] = [];
  for (const c of contours(mask, w, h, o.sigma)) {
    if (Math.abs(polyArea(c.xs, c.ys)) < Math.max(o.minArea, 0.5)) continue;
    out.push(fitLoop(c.xs, c.ys, o.tolerance, o.cornerAngle));
  }
  return out;
}

/** SVG path data for loops, mapping pixel (x, y) -> (x * sx + ox, y * sy + oy). */
export function pathData(loops: Loop[], sx = 1, sy = 1, ox = 0, oy = 0, digits = 3): string {
  const f = (v: number) => {
    const s = v.toFixed(digits);
    return s.includes('.') ? s.replace(/\.?0+$/, '') : s;
  };
  const parts: string[] = [];
  for (const l of loops) {
    parts.push(`M${f(l.x0 * sx + ox)} ${f(l.y0 * sy + oy)}`);
    const c = l.curves;
    for (let i = 0; i < c.length; i += 6) {
      parts.push(
        `C${f(c[i] * sx + ox)} ${f(c[i + 1] * sy + oy)} ${f(c[i + 2] * sx + ox)} ${f(c[i + 3] * sy + oy)} ${f(c[i + 4] * sx + ox)} ${f(c[i + 5] * sy + oy)}`,
      );
    }
    parts.push('Z');
  }
  return parts.join('');
}
