import { Camera, Cylinder } from './geometry';

export interface Raster {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

/** A (possibly cropped / downscaled) piece of the photo. Photo pixel X maps to (X - ox) * sx. */
export interface SourceRaster extends Raster {
  ox: number;
  oy: number;
  sx: number;
  sy: number;
}

export interface UnwrapOpts {
  thetaMax: number; // half-angle of the strip to unwrap, radians
  ppr: number; // output pixels per tube radius
  flip: boolean; // rotate the result 180deg
}

/**
 * Flatten the cylinder surface: output x is distance along the tube, output y
 * is arc length around it, both at `ppr` pixels per radius.
 */
export function unwrap(src: SourceRaster, cyl: Cylinder, cam: Camera, o: UnwrapOpts): Raster {
  const W = Math.max(1, Math.round((cyl.aMax - cyl.aMin) * o.ppr));
  const H = Math.max(1, Math.round(2 * o.thetaMax * o.ppr));
  const out = new Uint8ClampedArray(W * H * 4);
  const { c, v, e1, e2 } = cyl;
  const s = src.data;
  const sw = src.width;
  const sh = src.height;
  const ax = new Float64Array(W);
  for (let i = 0; i < W; i++) {
    const a = cyl.aMin + (i + 0.5) / o.ppr;
    ax[i] = o.flip ? cyl.aMin + cyl.aMax - a : a;
  }
  for (let j = 0; j < H; j++) {
    let th = -o.thetaMax + (j + 0.5) / o.ppr;
    if (o.flip) th = -th;
    const ct = Math.cos(th);
    const st = Math.sin(th);
    const bx = c[0] + ct * e1[0] + st * e2[0];
    const by = c[1] + ct * e1[1] + st * e2[1];
    const bz = c[2] + ct * e1[2] + st * e2[2];
    let q = j * W * 4;
    for (let i = 0; i < W; i++, q += 4) {
      const a = ax[i];
      const z = bz + a * v[2];
      if (z <= 1e-6) continue;
      const X = (cam.f * (bx + a * v[0])) / z + cam.cx;
      const Y = (cam.f * (by + a * v[1])) / z + cam.cy;
      const u = (X - src.ox) * src.sx - 0.5;
      const w = (Y - src.oy) * src.sy - 0.5;
      if (u < 0 || w < 0 || u > sw - 1 || w > sh - 1) continue;
      const x0 = Math.min(sw - 2, u | 0);
      const y0 = Math.min(sh - 2, w | 0);
      const fx = u - x0;
      const fy = w - y0;
      const p = (y0 * sw + x0) * 4;
      const p2 = p + sw * 4;
      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;
      out[q] = s[p] * w00 + s[p + 4] * w10 + s[p2] * w01 + s[p2 + 4] * w11;
      out[q + 1] = s[p + 1] * w00 + s[p + 5] * w10 + s[p2 + 1] * w01 + s[p2 + 5] * w11;
      out[q + 2] = s[p + 2] * w00 + s[p + 6] * w10 + s[p2 + 2] * w01 + s[p2 + 6] * w11;
      out[q + 3] = 255;
    }
  }
  return { data: out, width: W, height: H };
}
