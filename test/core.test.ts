import { describe, expect, it } from 'vitest';
import { cameraFor, makeCylinder, nativePpr, silhouetteMarks, solveCylinder } from '../src/geometry';
import { renderCylinder, TexFn } from '../src/sample';
import { unwrap } from '../src/unwrap';
import { pathData, traceMask } from '../src/trace';
import { majorityFilter } from '../src/color';

describe('cylinder recovery', () => {
  const W = 1200;
  const H = 800;
  const cam = cameraFor(W, H, 26);
  // tilted in depth and rotated in the image, off-centre
  const truth = makeCylinder([0.4, -0.3, 7], [1, 0.2, 0.3], -4, 4);
  const mid = 0.4 * truth.v[0] - 0.3 * truth.v[1] + 7 * truth.v[2];

  it('recovers axis, distance and extent from silhouette marks', () => {
    const cyl = solveCylinder(silhouetteMarks(truth, cam, -4, 4), cam)!;
    expect(cyl).not.toBeNull();
    for (let i = 0; i < 3; i++) {
      expect(cyl.c[i]).toBeCloseTo(truth.c[i], 6);
      expect(cyl.v[i]).toBeCloseTo(truth.v[i], 6);
      expect(cyl.e2[i]).toBeCloseTo(truth.e2[i], 6);
    }
    expect(cyl.aMin).toBeCloseTo(-4, 6);
    expect(cyl.aMax).toBeCloseTo(4, 6);
  });

  it('unwraps a rendered tube back to its flat texture', () => {
    const tex: TexFn = (a, t) => [
      127 + 120 * Math.sin(a * 2.1),
      127 + 120 * Math.sin(t * 3.3 + 1),
      127 + 120 * Math.sin(a * 1.3 + t * 2),
    ];
    const photo = renderCylinder(W, H, cam, truth, tex, false);
    const cyl = solveCylinder(silhouetteMarks(truth, cam, mid - 3, mid + 3), cam)!;
    const ppr = nativePpr(cyl, cam);
    const thetaMax = 1.2;
    const flat = unwrap({ ...photo, ox: 0, oy: 0, sx: 1, sy: 1 }, cyl, cam, { thetaMax, ppr, flip: false });
    let worst = 0;
    for (let j = 2; j < flat.height - 2; j += 7) {
      for (let i = 2; i < flat.width - 2; i += 7) {
        const a = cyl.aMin + (i + 0.5) / ppr;
        const t = -thetaMax + (j + 0.5) / ppr;
        const want = tex(a, t);
        const p = (j * flat.width + i) * 4;
        expect(flat.data[p + 3]).toBe(255);
        for (let ch = 0; ch < 3; ch++) worst = Math.max(worst, Math.abs(flat.data[p + ch] - want[ch]));
      }
    }
    expect(worst).toBeLessThan(12);
  });
});

describe('tracing', () => {
  it('traces a disc with a hole to two smooth opposite-wound loops', () => {
    const w = 200;
    const h = 200;
    const mask = new Uint8Array(w * h);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const r = Math.hypot(x + 0.5 - 100, y + 0.5 - 100);
        if (r < 80 && r > 30) mask[y * w + x] = 1;
      }
    const loops = traceMask(mask, w, h, { sigma: 1, minArea: 4, tolerance: 0.4, cornerAngle: 50 });
    expect(loops.length).toBe(2);
    const areas = loops.map((l) => l.area).sort((a, b) => a - b);
    expect(Math.sign(areas[0])).not.toBe(Math.sign(areas[1]));
    const big = loops.find((l) => Math.abs(l.area) > 10000)!;
    expect(Math.abs(big.area)).toBeGreaterThan(Math.PI * 80 * 80 * 0.98);
    expect(Math.abs(big.area)).toBeLessThan(Math.PI * 80 * 80 * 1.02);
    expect(big.curves.length / 6).toBeLessThan(40);
    for (let i = 0; i < big.curves.length; i += 6) {
      const r = Math.hypot(big.curves[i + 4] - 100, big.curves[i + 5] - 100);
      expect(Math.abs(r - 80)).toBeLessThan(1);
    }
    expect(pathData(loops)).toMatch(/^M[\d. -]+C/);
  });

  it('keeps square corners sharp', () => {
    const w = 120;
    const mask = new Uint8Array(w * w);
    for (let y = 20; y < 100; y++) for (let x = 20; x < 100; x++) mask[y * w + x] = 1;
    const [sq] = traceMask(mask, w, w, { sigma: 0.8, minArea: 4, tolerance: 0.4, cornerAngle: 50 });
    expect(sq.curves.length / 6).toBeLessThanOrEqual(8);
    expect(Math.abs(sq.area)).toBeGreaterThan(6300);
  });
});

describe('majority filter', () => {
  it('removes isolated specks', () => {
    const w = 20;
    const l = new Uint8Array(w * w);
    l[5 * w + 5] = 1;
    for (let y = 10; y < 18; y++) for (let x = 10; x < 18; x++) l[y * w + x] = 2;
    const f = majorityFilter(l, w, w, 1);
    expect(f[5 * w + 5]).toBe(0);
    expect(f[14 * w + 14]).toBe(2);
  });
});

describe('export', () => {
  it('writes SVGs sized in millimetres', async () => {
    const { colourSvg, stencilSvg } = await import('../src/export');
    const w = 100;
    const mask = new Uint8Array(w * w);
    for (let y = 30; y < 70; y++) for (let x = 20; x < 80; x++) mask[y * w + x] = 1;
    const loops = traceMask(mask, w, w, { sigma: 0.8, minArea: 4, tolerance: 0.4, cornerAngle: 50 });
    // box of 60x40 px measured as 30mm x 10mm (independent scale per axis)
    const p = { x: 20, y: 30, w: 60, h: 40, sx: 0.5, sy: 0.25 };
    const svg = colourSvg([{ name: 'layer 1', color: '#ff0000', loops }], p);
    expect(svg).toContain('width="30mm" height="10mm" viewBox="0 0 30 10"');
    const nums = svg.match(/ d="([^"]+)"/)![1].match(/-?\d+(\.\d+)?/g)!.map(Number);
    expect(Math.min(...nums)).toBeGreaterThan(-0.5);
    expect(Math.max(...nums)).toBeLessThan(30.5);
    const st = stencilSvg(loops, p, 10, true, 'Stage 1 of 1');
    expect(st).toContain('width="50mm" height="30mm"');
    expect(st.match(/M/g)!.length).toBe(4); // sheet + artwork + 2 registration marks
  });
});
