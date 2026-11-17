// Automatic tube finding: the tube's two silhouette edges are the dominant
// pair of long, near-parallel edges in the photo. Coarse search with a
// gradient-directed Hough transform, then sub-pixel refinement of each line.
import { Pt } from './geometry';
import { SourceRaster } from './unwrap';

interface Line {
  th: number; // normal angle
  rho: number;
  votes: number;
}

function clip(l: Line, w: number, h: number): [number, number] | null {
  const nx = Math.cos(l.th), ny = Math.sin(l.th);
  const px = l.rho * nx, py = l.rho * ny;
  const dx = -ny, dy = nx;
  let t0 = -Infinity, t1 = Infinity;
  for (const [p, d, max] of [[px, dx, w - 1], [py, dy, h - 1]] as const) {
    if (Math.abs(d) < 1e-9) {
      if (p < 0 || p > max) return null;
      continue;
    }
    const a = -p / d, b = (max - p) / d;
    t0 = Math.max(t0, Math.min(a, b));
    t1 = Math.min(t1, Math.max(a, b));
  }
  return t1 > t0 ? [t0, t1] : null;
}

export function detectTube(src: SourceRaster): Pt[] | null {
  const W = src.width, H = src.height;
  const gray = new Float32Array(W * H);
  for (let i = 0, p = 0; i < W * H; i++, p += 4)
    gray[i] = 0.299 * src.data[p] + 0.587 * src.data[p + 1] + 0.114 * src.data[p + 2];

  // block-average down to ~400px for the coarse search
  const k = Math.max(1, Math.ceil(Math.max(W, H) / 400));
  const w = Math.floor(W / k), h = Math.floor(H / k);
  if (w < 16 || h < 16) return null;
  const sm = new Float32Array(w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let s = 0;
      for (let j = 0; j < k; j++) for (let i = 0; i < k; i++) s += gray[(y * k + j) * W + x * k + i];
      sm[y * w + x] = s / (k * k);
    }

  const mag = new Float32Array(w * h);
  const ang = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++)
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const gx = sm[i - w + 1] + 2 * sm[i + 1] + sm[i + w + 1] - sm[i - w - 1] - 2 * sm[i - 1] - sm[i + w - 1];
      const gy = sm[i + w - 1] + 2 * sm[i + w] + sm[i + w + 1] - sm[i - w - 1] - 2 * sm[i - w] - sm[i - w + 1];
      mag[i] = Math.hypot(gx, gy);
      let a = Math.atan2(gy, gx);
      if (a < 0) a += Math.PI;
      if (a >= Math.PI) a -= Math.PI;
      ang[i] = a;
    }
  const sorted = Float32Array.from(mag).sort();
  const thr = Math.max(20, sorted[Math.floor(sorted.length * 0.85)]);

  const NT = 180;
  const diag = Math.ceil(Math.hypot(w, h));
  const NR = 2 * diag + 1;
  const acc = new Float32Array(NT * NR);
  const cosT = new Float32Array(NT), sinT = new Float32Array(NT);
  for (let t = 0; t < NT; t++) {
    cosT[t] = Math.cos((t * Math.PI) / NT);
    sinT[t] = Math.sin((t * Math.PI) / NT);
  }
  for (let y = 1; y < h - 1; y++)
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      if (mag[i] < thr) continue;
      const tb = Math.round((ang[i] * NT) / Math.PI);
      for (let o = -2; o <= 2; o++) {
        const t = (((tb + o) % NT) + NT) % NT;
        const r = Math.round(x * cosT[t] + y * sinT[t]) + diag;
        acc[t * NR + r] += Math.min(mag[i], thr * 4);
      }
    }

  // strongest peaks with non-max suppression
  const peaks: Line[] = [];
  for (let n = 0; n < 24; n++) {
    let bi = 0;
    for (let i = 1; i < acc.length; i++) if (acc[i] > acc[bi]) bi = i;
    if (acc[bi] <= 0) break;
    const t = Math.floor(bi / NR), r = bi % NR;
    peaks.push({ th: (t * Math.PI) / NT, rho: r - diag, votes: acc[bi] });
    for (let dt = -5; dt <= 5; dt++) {
      const tt = (((t + dt) % NT) + NT) % NT;
      // crossing the 0/180 wrap negates rho
      const rc = tt === t + dt ? r : 2 * diag - r;
      for (let dr = -5; dr <= 5; dr++) {
        const rr = rc + dr;
        if (rr >= 0 && rr < NR) acc[tt * NR + rr] = 0;
      }
    }
  }
  if (peaks.length < 2) return null;

  const mid = (l: Line): [number, number] | null => {
    const c = clip(l, w, h);
    if (!c) return null;
    const t = (c[0] + c[1]) / 2;
    return [l.rho * Math.cos(l.th) - t * Math.sin(l.th), l.rho * Math.sin(l.th) + t * Math.cos(l.th)];
  };
  // Glare bands make extra edges parallel to the tube *inside* it, so within
  // the family of lines parallel to a strong seed take the outermost pair.
  let pair: [Line, Line] | null = null;
  const minSep = 0.04 * Math.min(w, h), maxSep = 0.8 * Math.min(w, h);
  for (let s = 0; s < Math.min(5, peaks.length) && !pair; s++) {
    const seed = peaks[s];
    const nx = Math.cos(seed.th), ny = Math.sin(seed.th);
    const fam: { l: Line; off: number }[] = [];
    for (const l of peaks) {
      if (l.votes < 0.3 * seed.votes) continue;
      if (Math.abs(Math.sin(l.th - seed.th)) > Math.sin((8 * Math.PI) / 180)) continue;
      const m = mid(l);
      if (!m) continue;
      fam.push({ l, off: m[0] * nx + m[1] * ny });
    }
    if (fam.length < 2) continue;
    fam.sort((a, b) => a.off - b.off);
    const sep = fam[fam.length - 1].off - fam[0].off;
    if (sep >= minSep && sep <= maxSep) pair = [fam[0].l, fam[fam.length - 1].l];
  }
  if (!pair) return null;

  // extent of real edge support along each line
  const support = (l: Line): [number, number] | null => {
    const nx = Math.cos(l.th), ny = Math.sin(l.th);
    const ts: number[] = [];
    for (let y = 1; y < h - 1; y++)
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        if (mag[i] < thr) continue;
        if (Math.abs(x * nx + y * ny - l.rho) > 1.5) continue;
        if (Math.abs(Math.sin(ang[i] - l.th)) > 0.2) continue;
        ts.push(-x * ny + y * nx);
      }
    if (ts.length < 10) return clip(l, w, h);
    ts.sort((a, b) => a - b);
    return [ts[Math.floor(ts.length * 0.04)], ts[Math.floor(ts.length * 0.96)]];
  };

  const bil = (x: number, y: number) => {
    x = Math.min(W - 1.001, Math.max(0, x));
    y = Math.min(H - 1.001, Math.max(0, y));
    const x0 = x | 0, y0 = y | 0, fx = x - x0, fy = y - y0, i = y0 * W + x0;
    return gray[i] * (1 - fx) * (1 - fy) + gray[i + 1] * fx * (1 - fy) + gray[i + W] * (1 - fx) * fy + gray[i + W + 1] * fx * fy;
  };

  // refine at preview resolution: walk the line, snap to the strongest edge across it
  const refine = (l: Line, ext: [number, number]): [Pt, Pt] => {
    const nx = Math.cos(l.th), ny = Math.sin(l.th);
    const toBig = (v: number) => v * k + (k - 1) / 2;
    const P = (t: number, o: number): [number, number] => [
      toBig(l.rho * nx - t * ny) + o * nx,
      toBig(l.rho * ny + t * nx) + o * ny,
    ];
    const N = 80, reach = 2.5 * k;
    let pts: [number, number][] = [];
    for (let s = 0; s <= N; s++) {
      const t = ext[0] + ((ext[1] - ext[0]) * s) / N;
      let best = 0, bo = 0;
      for (let o = -reach; o <= reach; o += 0.5) {
        const a = P(t, o - 1.5), b = P(t, o + 1.5);
        const g = Math.abs(bil(b[0], b[1]) - bil(a[0], a[1]));
        if (g > best) {
          best = g;
          bo = o;
        }
      }
      if (best > 6) pts.push(P(t, bo));
    }
    const ends = (): [Pt, Pt] => {
      const a = P(ext[0], 0), b = P(ext[1], 0);
      return [{ x: a[0], y: a[1] }, { x: b[0], y: b[1] }];
    };
    if (pts.length < 8) return ends();
    let fit: { mx: number; my: number; dx: number; dy: number } | null = null;
    for (let pass = 0; pass < 3; pass++) {
      let mx = 0, my = 0;
      for (const p of pts) { mx += p[0]; my += p[1]; }
      mx /= pts.length; my /= pts.length;
      let sxx = 0, sxy = 0, syy = 0;
      for (const p of pts) {
        sxx += (p[0] - mx) ** 2; sxy += (p[0] - mx) * (p[1] - my); syy += (p[1] - my) ** 2;
      }
      const a = 0.5 * Math.atan2(2 * sxy, sxx - syy);
      fit = { mx, my, dx: Math.cos(a), dy: Math.sin(a) };
      const f = fit;
      const res = (p: [number, number]) => Math.abs(-(p[0] - f.mx) * f.dy + (p[1] - f.my) * f.dx);
      const keep = pts.filter((p) => res(p) < (pass === 0 ? 3 : 1.2));
      if (keep.length < 8 || keep.length === pts.length) break;
      pts = keep;
    }
    if (!fit) return ends();
    const [e0, e1] = ends();
    const proj = (e: Pt): Pt => {
      const t = (e.x - fit!.mx) * fit!.dx + (e.y - fit!.my) * fit!.dy;
      return { x: fit!.mx + t * fit!.dx, y: fit!.my + t * fit!.dy };
    };
    return [proj(e0), proj(e1)];
  };

  // common extent, expressed along the first line's direction
  const [la, lb] = pair;
  const ea = support(la), eb0 = support(lb);
  if (!ea || !eb0) return null;
  // lb's t axis may run the opposite way if its theta is across the wrap
  const same = Math.cos(la.th - lb.th) > 0;
  const eb: [number, number] = same ? eb0 : [-eb0[1], -eb0[0]];
  let lo = Math.max(ea[0], eb[0]), hi = Math.min(ea[1], eb[1]);
  if (hi - lo < 0.25 * Math.max(ea[1] - ea[0], eb[1] - eb[0])) {
    lo = Math.min(ea[0], eb[0]);
    hi = Math.max(ea[1], eb[1]);
  }
  const inset = (hi - lo) * 0.02;
  lo += inset;
  hi -= inset;
  const A = refine(la, [lo, hi]);
  const B = refine(lb, same ? [lo, hi] : [-hi, -lo]);
  const out = [A[0], A[1], B[0], B[1]].map((p) => ({
    x: (p.x + 0.5) / src.sx + src.ox,
    y: (p.y + 0.5) / src.sy + src.oy,
  }));
  return out.every((p) => isFinite(p.x) && isFinite(p.y)) ? out : null;
}
