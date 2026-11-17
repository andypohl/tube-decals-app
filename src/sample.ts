// Synthetic "photo" of a tube with a decal, used as the built-in demo and by the tests.
import { Camera, Cylinder, cameraFor, makeCylinder, dot } from './geometry';
import { Raster } from './unwrap';

export type TexFn = (a: number, theta: number) => [number, number, number];

/** Ray-trace a cylinder (radius 1) with a surface texture and simple glossy shading. */
export function renderCylinder(w: number, h: number, cam: Camera, cyl: Cylinder, tex: TexFn, shade = true): Raster {
  const data = new Uint8ClampedArray(w * h * 4);
  const { c, v, e1, e2 } = cyl;
  const cc = dot(c, c) - 1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = (y * w + x) * 4;
      const d: [number, number, number] = [(x + 0.5 - cam.cx) / cam.f, (y + 0.5 - cam.cy) / cam.f, 1];
      const dv = dot(d, v);
      const dp: [number, number, number] = [d[0] - dv * v[0], d[1] - dv * v[1], d[2] - dv * v[2]];
      const A = dot(dp, dp);
      const B = dot(dp, c);
      const disc = B * B - A * cc;
      data[p + 3] = 255;
      if (disc < 0) {
        const g = 150 + 50 * (y / h);
        data[p] = g;
        data[p + 1] = g * 0.98;
        data[p + 2] = g * 0.94;
        continue;
      }
      const t = (B - Math.sqrt(disc)) / A;
      const rel: [number, number, number] = [t * d[0] - c[0], t * d[1] - c[1], t * d[2] - c[2]];
      const a = dot(rel, v);
      const th = Math.atan2(dot(rel, e2), dot(rel, e1));
      const col = tex(a, th);
      let k = 1;
      let spec = 0;
      if (shade) {
        k = 0.62 + 0.38 * Math.cos(th + 0.5);
        spec = 100 * Math.exp(-((th + 0.55) ** 2) / 0.006);
      }
      data[p] = col[0] * k + spec;
      data[p + 1] = col[1] * k + spec;
      data[p + 2] = col[2] * k + spec;
    }
  }
  return { data, width: w, height: h };
}

export const SAMPLE_FOCAL35 = 26;
export const SAMPLE_LEN = 9.4; // decal length in radii
const SAMPLE_THETA = 1.15;

/** `mid` is the axial coordinate of the decal's centre. */
export function sampleScene(w: number, h: number): { cam: Camera; cyl: Cylinder; mid: number } {
  const cam = cameraFor(w, h, SAMPLE_FOCAL35);
  const centre: [number, number, number] = [0.2, 0.15, 8.5];
  let cyl = makeCylinder(centre, [1, -0.13, 0.22], 0, 1);
  const mid = dot(centre, cyl.v);
  cyl = { ...cyl, aMin: mid - SAMPLE_LEN / 2 - 0.5, aMax: mid + SAMPLE_LEN / 2 + 0.5 };
  return { cam, cyl, mid };
}

/** Browser only: draws a decal texture with canvas text and renders the scene. */
export function makeSample(): { image: HTMLCanvasElement; cam: Camera; cyl: Cylinder } {
  const W = 1600;
  const H = 1067;
  const tw = 1410;
  const th = 345;
  const tc = document.createElement('canvas');
  tc.width = tw;
  tc.height = th;
  const g = tc.getContext('2d')!;
  const frame = '#1f4e8c';
  g.fillStyle = frame;
  g.fillRect(0, 0, tw, th);
  g.fillStyle = '#c8202a';
  g.beginPath();
  g.moveTo(40, 250);
  g.lineTo(1370, 250);
  g.lineTo(1330, 290);
  g.lineTo(80, 290);
  g.closePath();
  g.fill();
  g.font = 'italic 900 190px "Arial Black", Impact, sans-serif';
  g.textBaseline = 'middle';
  g.textAlign = 'center';
  g.lineJoin = 'round';
  g.strokeStyle = '#c8202a';
  g.lineWidth = 22;
  g.strokeText('VELOCE', tw / 2, 130);
  g.fillStyle = '#f3e9c6';
  g.fillText('VELOCE', tw / 2, 130);
  const td = g.getImageData(0, 0, tw, th).data;
  const { cam, cyl, mid } = sampleScene(W, H);
  const tex: TexFn = (a, t) => {
    const u = Math.floor(((a - mid + SAMPLE_LEN / 2) / SAMPLE_LEN) * tw);
    const vv = Math.floor(((t + SAMPLE_THETA) / (2 * SAMPLE_THETA)) * th);
    if (u < 0 || vv < 0 || u >= tw || vv >= th) return [0x1f, 0x4e, 0x8c];
    const p = (vv * tw + u) * 4;
    return [td[p], td[p + 1], td[p + 2]];
  };
  const r = renderCylinder(W, H, cam, cyl, tex);
  const image = document.createElement('canvas');
  image.width = W;
  image.height = H;
  const ctx = image.getContext('2d')!;
  const id = ctx.createImageData(W, H);
  id.data.set(r.data);
  ctx.putImageData(id, 0, 0);
  return { image, cam, cyl };
}
