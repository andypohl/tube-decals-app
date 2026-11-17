import { Loop, pathData } from './trace';

export interface Placement {
  /** crop rectangle in unwrapped pixels */
  x: number;
  y: number;
  w: number;
  h: number;
  /** millimetres per unwrapped pixel, per axis */
  sx: number;
  sy: number;
}

const n = (v: number) => +v.toFixed(3);

function svgOpen(wmm: number, hmm: number): string {
  // viewBox units are millimetres, so path coordinates are real-world mm.
  return `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="${n(wmm)}mm" height="${n(hmm)}mm" viewBox="0 0 ${n(wmm)} ${n(hmm)}">\n`;
}

/** All layers, filled with their colours, in paint order. For print-then-cut. */
export function colourSvg(layers: { name: string; color: string; loops: Loop[] }[], p: Placement, background?: string): string {
  const W = p.w * p.sx;
  const H = p.h * p.sy;
  let s = svgOpen(W, H);
  if (background) s += `  <rect id="background" width="${n(W)}" height="${n(H)}" fill="${background}"/>\n`;
  for (const l of layers) {
    if (!l.loops.length) continue;
    const d = pathData(l.loops, p.sx, p.sy, -p.x * p.sx, -p.y * p.sy);
    s += `  <path id="${l.name.replace(/\s+/g, '-')}" fill="${l.color}" fill-rule="evenodd" d="${d}"/>\n`;
  }
  return s + '</svg>\n';
}

/**
 * One paint stage as a mask sheet: a rectangle of masking material with the
 * artwork as openings. Every stage has the same outer size and registration
 * marks so successive masks can be aligned.
 */
export function stencilSvg(loops: Loop[], p: Placement, marginMm: number, regMarks: boolean, title: string): string {
  const W = p.w * p.sx + 2 * marginMm;
  const H = p.h * p.sy + 2 * marginMm;
  let d = `M0 0H${n(W)}V${n(H)}H0Z`;
  d += pathData(loops, p.sx, p.sy, marginMm - p.x * p.sx, marginMm - p.y * p.sy);
  if (regMarks && marginMm >= 5) {
    const t = Math.min(3, marginMm - 3);
    const o = (marginMm - t) / 2;
    // triangles in opposite corners; asymmetric so a flipped sheet is obvious
    d += `M${n(o)} ${n(o)}h${n(t)}l${n(-t)} ${n(t)}Z`;
    d += `M${n(W - o)} ${n(H - o)}h${n(-t)}v${n(-t)}Z`;
  }
  return (
    svgOpen(W, H) +
    `  <title>${title}</title>\n  <path fill="#7a7f87" fill-rule="evenodd" d="${d}"/>\n</svg>\n`
  );
}

export function download(name: string, content: string | Blob, type = 'image/svg+xml') {
  const blob = typeof content === 'string' ? new Blob([content], { type }) : content;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
