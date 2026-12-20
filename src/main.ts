import exifr from 'exifr';
import { Camera, Cylinder, Pt, cameraFor, nativePpr, project, solveCylinder, surfacePoint, silhouetteMarks } from './geometry';
import { Raster, SourceRaster, unwrap } from './unwrap';
import { RGB, autoPalette, classify, hex, majorityFilter, rowNormalize } from './color';
import { Loop, pathData, traceMask } from './trace';
import { Placement, colorSvg, download, stencilSvg } from './export';
import { detectTube } from './detect';
import { SAMPLE_FOCAL35, makeSample } from './sample';
import { View } from './view';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const num = (id: string) => parseFloat($<HTMLInputElement>(id).value);
const checked = (id: string) => $<HTMLInputElement>(id).checked;

const MAX_OUT_PX = 6e6;
const MAX_SRC_PX = 16e6;
const PREVIEW_OUT_PX = 2.5e5;
const MAX_LAYERS = 8;

// ---------- state ----------
let photo: ImageBitmap | HTMLCanvasElement | null = null;
let imgW = 0;
let imgH = 0;
let preview: SourceRaster | null = null;
let marks: Pt[] = [];
let cam: Camera = { f: 1, cx: 0, cy: 0 };
let cyl: Cylinder | null = null;

let flat: Raster | null = null; // flattened strip, final resolution
let flatCanvas: HTMLCanvasElement | null = null;
let dragCanvas: HTMLCanvasElement | null = null; // low-res strip shown while dragging handles
let ppr = 1; // flattened pixels per tube radius

interface Swatch {
  rgb: RGB;
  target: number; // 0 = frame/background, 1..8 = layer
}
let swatches: Swatch[] = [];
const layerColor = new Map<number, string>();
let order: number[] = [];

let filtLabels: Uint8Array | null = null;
let labels: Uint8Array | null = null;
let override: Uint8Array | null = null; // brush touch-ups, 255 = untouched
let labelCanvas: HTMLCanvasElement | null = null;
let crop = { x: 0, y: 0, w: 1, h: 1 };
let autoCrop = true;
let stages: { id: number; loops: Loop[]; path: Path2D }[] = [];

type ViewMode = 'flat' | 'sep' | 'vec';
type Tool = 'pan' | 'pick' | 'crop' | 'brush';
let viewMode: ViewMode = 'vec';
let tool: Tool = 'pan';
let painting = false;
let cropDrag: { x0: number; y0: number; x1: number; y1: number } | null = null;

// ---------- helpers ----------
function toCanvas(r: Raster): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = r.width;
  c.height = r.height;
  const ctx = c.getContext('2d')!;
  const id = ctx.createImageData(r.width, r.height);
  id.data.set(r.data);
  ctx.putImageData(id, 0, 0);
  return c;
}

function rot90(r: Raster): Raster {
  const w = r.height;
  const h = r.width;
  const out = new Uint8ClampedArray(w * h * 4);
  const s = new Uint32Array(r.data.buffer, r.data.byteOffset, r.width * r.height);
  const d = new Uint32Array(out.buffer);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) d[y * w + x] = s[(r.height - 1 - x) * r.width + y];
  return { data: out, width: w, height: h };
}

const timers = new Map<string, number>();
function later(key: string, fn: () => void, ms = 140) {
  clearTimeout(timers.get(key));
  timers.set(key, window.setTimeout(fn, ms));
}

const around = () => $<HTMLSelectElement>('orient').value === 'around';
const thetaMax = () => Math.min((num('cover') * Math.PI) / 180, cyl ? cyl.theta0 - 0.02 : 1);
const bgColor = () => {
  const s = swatches.find((s) => s.target === 0);
  return s ? hex(s.rgb) : '#888888';
};
const colorOf = (id: number) => {
  const c = layerColor.get(id);
  if (c) return c;
  const s = swatches.find((s) => s.target === id);
  return s ? hex(s.rgb) : '#000000';
};
function activeLayers(): number[] {
  const present = [...new Set(swatches.map((s) => s.target).filter((t) => t > 0))].sort((a, b) => a - b);
  order = order.filter((id) => present.includes(id)).concat(present.filter((id) => !order.includes(id)));
  return order;
}

// ---------- views ----------
const photoView = new View($<HTMLCanvasElement>('photoCanvas'), drawPhoto);
const outView = new View($<HTMLCanvasElement>('outCanvas'), drawOut);

function drawPhoto() {
  const v = photoView;
  const ctx = v.begin();
  if (!photo) return;
  ctx.imageSmoothingEnabled = v.scale < 3;
  ctx.drawImage(photo, 0, 0);
  const px = 1 / v.scale;
  if (cyl) {
    const tm = thetaMax();
    const P = (a: number, t: number) => project(surfacePoint(cyl!, a, t), cam);
    const ring = (a: number) => {
      ctx.beginPath();
      for (let i = 0; i <= 24; i++) {
        const p = P(a, -tm + (2 * tm * i) / 24);
        i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y);
      }
      ctx.stroke();
    };
    const gen = (t: number) => {
      const p = P(cyl!.aMin, t);
      const q = P(cyl!.aMax, t);
      ctx.beginPath();
      ctx.moveTo(p.x, p.y);
      ctx.lineTo(q.x, q.y);
      ctx.stroke();
    };
    ctx.lineWidth = 1 * px;
    ctx.strokeStyle = 'rgba(255,190,70,0.35)';
    for (let i = 1; i < 8; i++) ring(cyl.aMin + ((cyl.aMax - cyl.aMin) * i) / 8);
    for (let i = 1; i < 6; i++) gen(-tm + (2 * tm * i) / 6);
    ctx.lineWidth = 2 * px;
    ctx.strokeStyle = '#f0a030';
    ring(cyl.aMin);
    ring(cyl.aMax);
    gen(-tm);
    gen(tm);
  }
  // marked tube edges
  ctx.lineWidth = 1.5 * px;
  ctx.strokeStyle = cyl ? '#3fd0ff' : '#ff5a4a';
  for (const [a, b] of [[marks[0], marks[1]], [marks[2], marks[3]]]) {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    ctx.beginPath();
    ctx.moveTo(a.x - dx * 0.15, a.y - dy * 0.15);
    ctx.lineTo(b.x + dx * 0.15, b.y + dy * 0.15);
    ctx.stroke();
  }
  for (const m of marks) {
    ctx.beginPath();
    ctx.arc(m.x, m.y, 7 * px, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(63,208,255,0.25)';
    ctx.fill();
    ctx.lineWidth = 2 * px;
    ctx.strokeStyle = '#fff';
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(m.x, m.y, 1.2 * px, 0, Math.PI * 2);
    ctx.fillStyle = '#fff';
    ctx.fill();
  }
}

function drawOut() {
  const v = outView;
  const ctx = v.begin();
  ctx.imageSmoothingEnabled = v.scale < 3;
  if (dragCanvas) {
    ctx.drawImage(dragCanvas, 0, 0);
    return;
  }
  if (!flat || !flatCanvas) return;
  const showSep = painting || viewMode === 'sep';
  if (viewMode === 'flat' && !painting) ctx.drawImage(flatCanvas, 0, 0);
  else if (showSep && labelCanvas) ctx.drawImage(labelCanvas, 0, 0);
  else {
    ctx.fillStyle = bgColor();
    ctx.fillRect(0, 0, flat.width, flat.height);
    for (const s of stages) {
      ctx.fillStyle = colorOf(s.id);
      ctx.fill(s.path, 'evenodd');
    }
  }
  // decal box
  const px = 1 / v.scale;
  const c = cropDrag
    ? { x: Math.min(cropDrag.x0, cropDrag.x1), y: Math.min(cropDrag.y0, cropDrag.y1), w: Math.abs(cropDrag.x1 - cropDrag.x0), h: Math.abs(cropDrag.y1 - cropDrag.y0) }
    : crop;
  ctx.fillStyle = 'rgba(10,12,16,0.55)';
  ctx.fillRect(0, 0, flat.width, c.y);
  ctx.fillRect(0, c.y + c.h, flat.width, flat.height - c.y - c.h);
  ctx.fillRect(0, c.y, c.x, c.h);
  ctx.fillRect(c.x + c.w, c.y, flat.width - c.x - c.w, c.h);
  ctx.strokeStyle = '#f0a030';
  ctx.lineWidth = 1.5 * px;
  ctx.strokeRect(c.x, c.y, c.w, c.h);
  if (!cropDrag) {
    const p = placement();
    ctx.font = `${12 * px}px system-ui, sans-serif`;
    ctx.fillStyle = '#f0a030';
    ctx.textBaseline = 'bottom';
    ctx.fillText(`${(c.w * p.sx).toFixed(1)} × ${(c.h * p.sy).toFixed(1)} mm`, c.x, c.y - 4 * px);
  }
}

// ---------- pipeline ----------
function updateCylinder() {
  if (!photo) return;
  cam = cameraFor(imgW, imgH, num('focal') || 26);
  cyl = solveCylinder(marks, cam);
  const w = $('warn');
  w.hidden = !!cyl;
  if (!cyl) w.textContent = 'These edges don’t describe a tube — keep the two lines apart and roughly parallel.';
}

function orient(r: Raster): Raster {
  return around() ? rot90(r) : r;
}

function outPpr(srcScale: number, maxPx: number): number {
  const c = cyl!;
  const area = Math.max(1e-6, (c.aMax - c.aMin) * 2 * thetaMax());
  return Math.max(2, Math.min(nativePpr(c, cam) * srcScale, Math.sqrt(maxPx / area)));
}

function unwrapDrag() {
  if (!cyl || !preview) return;
  const r = orient(
    unwrap(preview, cyl, cam, { thetaMax: thetaMax(), ppr: outPpr(preview.sx, PREVIEW_OUT_PX), flip: checked('flip') }),
  );
  dragCanvas = toCanvas(r);
  outView.setContent(r.width, r.height, true);
}

/** Cut the part of the photo that the tube region covers, at full resolution. */
function cropSource(): SourceRaster {
  const c = cyl!;
  const tm = thetaMax();
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i <= 40; i++) {
    const f = i / 40;
    for (const [a, t] of [
      [c.aMin + (c.aMax - c.aMin) * f, -tm], [c.aMin + (c.aMax - c.aMin) * f, tm],
      [c.aMin, -tm + 2 * tm * f], [c.aMax, -tm + 2 * tm * f],
    ]) {
      const p = project(surfacePoint(c, a, t), cam);
      x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y);
    }
  }
  x0 = Math.max(0, Math.floor(x0 - 3)); y0 = Math.max(0, Math.floor(y0 - 3));
  x1 = Math.min(imgW, Math.ceil(x1 + 3)); y1 = Math.min(imgH, Math.ceil(y1 + 3));
  const bw = Math.max(2, x1 - x0);
  const bh = Math.max(2, y1 - y0);
  const s = Math.min(1, Math.sqrt(MAX_SRC_PX / (bw * bh)));
  const cw = Math.max(2, Math.round(bw * s));
  const ch = Math.max(2, Math.round(bh * s));
  const cv = document.createElement('canvas');
  cv.width = cw;
  cv.height = ch;
  const ctx = cv.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(photo!, x0, y0, bw, bh, 0, 0, cw, ch);
  const id = ctx.getImageData(0, 0, cw, ch);
  return { data: id.data, width: cw, height: ch, ox: x0, oy: y0, sx: cw / bw, sy: ch / bh };
}

function unwrapFinal() {
  dragCanvas = null;
  if (!cyl || !photo) {
    outView.requestDraw();
    return;
  }
  const src = cropSource();
  ppr = outPpr(src.sx, MAX_OUT_PX);
  let r = unwrap(src, cyl, cam, { thetaMax: thetaMax(), ppr, flip: checked('flip') });
  if (checked('glare')) r = rowNormalize(r);
  r = orient(r);
  const changed = !flat || flat.width !== r.width || flat.height !== r.height;
  flat = r;
  flatCanvas = toCanvas(r);
  if (changed) {
    override = null;
    crop = { x: 0, y: 0, w: r.width, h: r.height };
    autoCrop = true;
  }
  outView.setContent(r.width, r.height, changed);
  if (!swatches.length) autoSwatches();
  classifyStage();
}

const lightWeight = () => 1 - (num('shade') / 100) * 0.92;

function autoSwatches() {
  if (!flat) return;
  const n = Math.max(2, Math.min(MAX_LAYERS, Math.round(num('ncol')) || 3));
  swatches = autoPalette(flat, n, lightWeight()).map((rgb, i) => ({ rgb, target: i }));
  layerColor.clear();
  order = [];
  renderSwatches();
}

function classifyStage() {
  if (!flat) return;
  const raw = classify(flat, swatches, lightWeight());
  filtLabels = majorityFilter(raw, flat.width, flat.height, Math.round(num('desp')));
  composeStage();
}

function composeStage() {
  if (!flat || !filtLabels) return;
  const { width: w, height: h } = flat;
  const l = filtLabels.slice();
  if (override) for (let i = 0; i < l.length; i++) if (override[i] !== 255) l[i] = override[i];
  if (autoCrop) {
    let x0 = w, y0 = h, x1 = -1, y1 = -1;
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++)
        if (l[y * w + x]) {
          if (x < x0) x0 = x;
          if (x > x1) x1 = x;
          if (y < y0) y0 = y;
          if (y > y1) y1 = y;
        }
    if (x1 >= x0) {
      // keep off the strip edges: 1px so outlines close inside the box
      x0 = Math.max(0, x0 - 2); y0 = Math.max(0, y0 - 2);
      x1 = Math.min(w - 1, x1 + 2); y1 = Math.min(h - 1, y1 + 2);
      crop = { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
    } else crop = { x: 0, y: 0, w, h };
  }
  for (let y = 0; y < h; y++) {
    const inY = y >= crop.y && y < crop.y + crop.h;
    for (let x = 0; x < w; x++) if (!inY || x < crop.x || x >= crop.x + crop.w) l[y * w + x] = 0;
  }
  labels = l;
  renderLabelCanvas();
  traceStage();
}

function renderLabelCanvas() {
  if (!flat || !labels) return;
  const { width: w, height: h } = flat;
  const lut = new Uint32Array(256);
  const pack = (hx: string) =>
    (255 << 24) | (parseInt(hx.slice(5, 7), 16) << 16) | (parseInt(hx.slice(3, 5), 16) << 8) | parseInt(hx.slice(1, 3), 16);
  lut[0] = pack(bgColor());
  for (let id = 1; id <= MAX_LAYERS; id++) lut[id] = pack(colorOf(id));
  const data = new Uint8ClampedArray(w * h * 4);
  const d32 = new Uint32Array(data.buffer);
  for (let i = 0; i < labels.length; i++) d32[i] = lut[labels[i]];
  labelCanvas = toCanvas({ data, width: w, height: h });
}

function traceStage() {
  if (!flat || !labels) return;
  const { width: w, height: h } = flat;
  const ids = activeLayers();
  const overlap = checked('overlap');
  const opts = { sigma: num('sigma'), minArea: num('minArea'), tolerance: num('tol'), cornerAngle: num('corner') };
  const t0 = performance.now();
  stages = ids.map((id, idx) => {
    const inc = new Uint8Array(MAX_LAYERS + 1);
    inc[id] = 1;
    if (overlap) for (const later of ids.slice(idx + 1)) inc[later] = 1;
    const mask = new Uint8Array(w * h);
    for (let i = 0; i < mask.length; i++) mask[i] = inc[labels![i]];
    const loops = traceMask(mask, w, h, opts);
    return { id, loops, path: new Path2D(pathData(loops)) };
  });
  const nodes = stages.reduce((n, s) => n + s.loops.reduce((m, l) => m + l.curves.length / 6, 0), 0);
  $('status').textContent = `${w}×${h} px · ${(1 / placement().sx).toFixed(1)} px/mm · ${nodes} nodes · ${Math.round(performance.now() - t0)} ms`;
  renderLayers();
  updateSize();
  outView.requestDraw();
}

// ---------- size ----------
function placement(): Placement {
  const diam = num('diam') || 28.6;
  const mm = diam / 2 / ppr;
  let mw = num('mw');
  let mh = num('mh');
  if ($<HTMLSelectElement>('mhMode').value === 'chord') {
    const arc = (c: number) => (c > 0 && c < diam ? diam * Math.asin(c / diam) : c);
    if (around()) mw = arc(mw);
    else mh = arc(mh);
  }
  return { ...crop, sx: mw > 0 ? mw / crop.w : mm, sy: mh > 0 ? mh / crop.h : mm };
}

function updateSize() {
  $('aroundLbl').textContent = around() ? 'Width' : 'Height';
  if (!flat) return void ($('sizeOut').textContent = '');
  const mm = (num('diam') || 28.6) / 2 / ppr;
  const p = placement();
  const ew = crop.w * mm, eh = crop.h * mm;
  const W = crop.w * p.sx, H = crop.h * p.sy;
  const pct = (a: number, b: number) => `${a >= b ? '+' : ''}${((a / b - 1) * 100).toFixed(1)}%`;
  let s = `From photo + tube ⌀: ${ew.toFixed(1)} × ${eh.toFixed(1)} mm<br>Export size: <b>${W.toFixed(1)} × ${H.toFixed(1)} mm</b>`;
  const notes: string[] = [];
  if (Math.abs(W / ew - 1) > 0.001) notes.push(`width ${pct(W, ew)}`);
  if (Math.abs(H / eh - 1) > 0.001) notes.push(`height ${pct(H, eh)}`);
  if (notes.length) {
    s += `<br>Your measurement vs. photo estimate: ${notes.join(', ')}`;
    if (Math.abs(W / ew - 1) > 0.06 || Math.abs(H / eh - 1) > 0.06)
      s += '<br>⚠ More than 6% apart — check the tube edges, tube diameter and lens value.';
  }
  $('sizeOut').innerHTML = s;
  outView.requestDraw();
}

// ---------- sidebar lists ----------
function renderSwatches() {
  const box = $('swatches');
  box.innerHTML = '';
  swatches.forEach((s, i) => {
    const row = document.createElement('div');
    row.className = 'sw';
    const chip = document.createElement('div');
    chip.className = 'chip';
    chip.style.background = hex(s.rgb);
    const sel = document.createElement('select');
    sel.add(new Option('Frame / background', '0'));
    for (let id = 1; id <= MAX_LAYERS; id++) sel.add(new Option(`Layer ${id}`, String(id)));
    sel.value = String(s.target);
    sel.onchange = () => {
      s.target = +sel.value;
      classifyStage();
    };
    const x = document.createElement('button');
    x.className = 'x';
    x.textContent = '×';
    x.title = 'Remove color';
    x.onclick = () => {
      swatches.splice(i, 1);
      renderSwatches();
      classifyStage();
    };
    row.append(chip, sel, x);
    box.append(row);
  });
}

function renderLayers() {
  const box = $('layers');
  box.innerHTML = '';
  const ids = activeLayers();
  if (!ids.length) box.innerHTML = '<p class="note">No layers yet — mark at least one color as a layer.</p>';
  ids.forEach((id, idx) => {
    const row = document.createElement('div');
    row.className = 'ly';
    const col = document.createElement('input');
    col.type = 'color';
    col.value = colorOf(id);
    col.title = 'Output color';
    col.oninput = () => {
      layerColor.set(id, col.value);
      renderLabelCanvas();
      outView.requestDraw();
    };
    const nm = document.createElement('span');
    nm.className = 'nm';
    nm.textContent = `Stage ${idx + 1} · Layer ${id}`;
    const mv = (d: number, label: string) => {
      const b = document.createElement('button');
      b.className = 'btn small';
      b.textContent = label;
      b.disabled = idx + d < 0 || idx + d >= ids.length;
      b.onclick = () => {
        [order[idx], order[idx + d]] = [order[idx + d], order[idx]];
        traceStage();
      };
      return b;
    };
    const dl = document.createElement('button');
    dl.className = 'btn small';
    dl.textContent = 'Stencil';
    dl.title = 'Download this stage as a stencil SVG';
    dl.onclick = () => exportStencil(idx);
    row.append(col, nm, mv(-1, '↑'), mv(1, '↓'), dl);
    box.append(row);
  });
  const bl = $<HTMLSelectElement>('brushLayer');
  const prev = bl.value;
  bl.innerHTML = '';
  bl.add(new Option('Erase to frame', '0'));
  for (const id of ids) bl.add(new Option(`Paint layer ${id}`, String(id)));
  bl.add(new Option('Undo touch-up', '255'));
  if ([...bl.options].some((o) => o.value === prev)) bl.value = prev;
}

// ---------- export ----------
function exportStencil(idx: number) {
  const s = stages[idx];
  if (!s) return;
  const svg = stencilSvg(s.loops, placement(), num('margin') || 0, checked('reg'), `Stage ${idx + 1} of ${stages.length}`);
  download(`stencil-${idx + 1}-of-${stages.length}.svg`, svg);
}

$('dlStencils').onclick = () => stages.forEach((_, i) => setTimeout(() => exportStencil(i), i * 350));
$('dlColor').onclick = () => {
  if (!stages.length) return;
  const layers = stages.map((s) => ({ name: `layer ${s.id}`, color: colorOf(s.id), loops: s.loops }));
  download('decal-color.svg', colorSvg(layers, placement(), checked('withBg') ? bgColor() : undefined));
};
$('dlPng').onclick = () => {
  if (!flatCanvas) return;
  const p = placement();
  const c = document.createElement('canvas');
  c.width = crop.w;
  c.height = crop.h;
  c.getContext('2d')!.drawImage(flatCanvas, -crop.x, -crop.y);
  c.toBlob((b) => b && download(`decal-flat-${(crop.w * p.sx).toFixed(0)}x${(crop.h * p.sy).toFixed(0)}mm.png`, b));
};

// ---------- loading ----------
function defaultMarks(): Pt[] {
  return [
    { x: imgW * 0.2, y: imgH * 0.4 }, { x: imgW * 0.8, y: imgH * 0.4 },
    { x: imgW * 0.2, y: imgH * 0.6 }, { x: imgW * 0.8, y: imgH * 0.6 },
  ];
}

function runDetect(fallback?: Pt[]) {
  const found = preview ? detectTube(preview) : null;
  marks = found ?? fallback ?? (marks.length === 4 ? marks : defaultMarks());
  $('focalNote').dataset.detect = found ? 'ok' : 'manual';
  updateCylinder();
  const w = $('warn');
  if (!found) {
    w.hidden = false;
    w.textContent = 'Couldn’t find the tube automatically — drag the four handles onto its two edges.';
  }
  photoView.requestDraw();
  unwrapFinal();
}

function setPhoto(src: ImageBitmap | HTMLCanvasElement, focal35: number | null, note: string, fallback?: Pt[]) {
  photo = src;
  imgW = src.width;
  imgH = src.height;
  const s = Math.min(1, 1600 / Math.max(imgW, imgH));
  const pc = document.createElement('canvas');
  pc.width = Math.round(imgW * s);
  pc.height = Math.round(imgH * s);
  const ctx = pc.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(src, 0, 0, pc.width, pc.height);
  const id = ctx.getImageData(0, 0, pc.width, pc.height);
  preview = { data: id.data, width: pc.width, height: pc.height, ox: 0, oy: 0, sx: pc.width / imgW, sy: pc.height / imgH };
  if (focal35) $<HTMLInputElement>('focal').value = String(Math.round(focal35));
  $('focalNote').textContent = note;
  $('drop').hidden = true;
  swatches = [];
  flat = null;
  marks = [];
  photoView.setContent(imgW, imgH, true);
  runDetect(fallback);
}

async function loadFile(file: File) {
  let focal: number | null = null;
  try {
    const ex = await exifr.parse(file);
    const f = ex?.FocalLengthIn35mmFormat ?? ex?.FocalLengthIn35mmFilm;
    if (typeof f === 'number' && f > 5) focal = f;
  } catch {
    /* no EXIF */
  }
  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(file);
  } catch {
    $('warn').hidden = false;
    $('warn').textContent = 'That file could not be read as an image.';
    return;
  }
  setPhoto(
    bmp,
    focal,
    focal
      ? `Read from the photo: ${Math.round(focal)} mm. Only valid if the photo is uncropped.`
      : 'No lens data in this photo — enter it if you know it. A phone main camera is about 24–28 mm.',
  );
}

$<HTMLInputElement>('file').onchange = (e) => {
  const f = (e.target as HTMLInputElement).files?.[0];
  if (f) loadFile(f);
};
$('sample').onclick = () => {
  const s = makeSample();
  const truth = silhouetteMarks(s.cyl, s.cam, s.cyl.aMin, s.cyl.aMax);
  setPhoto(s.image, SAMPLE_FOCAL35, 'Synthetic sample rendered with a 26 mm lens.', truth);
};
for (const pane of [$('photoPane'), $('outPane')]) {
  pane.addEventListener('dragover', (e) => {
    e.preventDefault();
    pane.classList.add('drag');
  });
  pane.addEventListener('dragleave', () => pane.classList.remove('drag'));
  pane.addEventListener('drop', (e) => {
    e.preventDefault();
    pane.classList.remove('drag');
    const f = e.dataTransfer?.files?.[0];
    if (f) loadFile(f);
  });
}

// ---------- photo pane interaction ----------
{
  const cv = photoView.canvas;
  let drag: { handle: number } | { pan: true; x: number; y: number } | null = null;
  let raf = 0;
  cv.addEventListener('pointerdown', (e) => {
    if (!photo) return;
    cv.setPointerCapture(e.pointerId);
    const p = photoView.toContent(e);
    const reach = 14 / photoView.scale;
    let best = -1;
    let bd = reach;
    marks.forEach((m, i) => {
      const d = Math.hypot(m.x - p.x, m.y - p.y);
      if (d < bd) {
        bd = d;
        best = i;
      }
    });
    drag = best >= 0 ? { handle: best } : { pan: true, x: e.clientX, y: e.clientY };
  });
  cv.addEventListener('pointermove', (e) => {
    if (!drag) return;
    if ('pan' in drag) {
      photoView.panBy(e.clientX - drag.x, e.clientY - drag.y);
      drag.x = e.clientX;
      drag.y = e.clientY;
      return;
    }
    marks[drag.handle] = photoView.toContent(e);
    updateCylinder();
    photoView.requestDraw();
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(unwrapDrag);
  });
  const up = () => {
    if (drag && 'handle' in drag) {
      cancelAnimationFrame(raf);
      unwrapFinal();
    }
    drag = null;
  };
  cv.addEventListener('pointerup', up);
  cv.addEventListener('pointercancel', up);
}

// ---------- result pane interaction ----------
{
  const cv = outView.canvas;
  let pan: { x: number; y: number } | null = null;
  let last: Pt | null = null;
  const stamp = (p: Pt) => {
    if (!flat || !labels || !labelCanvas) return;
    const { width: w, height: h } = flat;
    if (!override) override = new Uint8Array(w * h).fill(255);
    const val = +$<HTMLSelectElement>('brushLayer').value;
    const r = num('brushSize') / 2;
    const ctx = labelCanvas.getContext('2d')!;
    // interpolate so fast strokes stay continuous
    const from = last ?? p;
    const steps = Math.max(1, Math.ceil(Math.hypot(p.x - from.x, p.y - from.y) / Math.max(1, r / 2)));
    for (let s = 1; s <= steps; s++) {
      const cx = from.x + ((p.x - from.x) * s) / steps;
      const cy = from.y + ((p.y - from.y) * s) / steps;
      for (let y = Math.max(0, Math.floor(cy - r)); y <= Math.min(h - 1, Math.ceil(cy + r)); y++)
        for (let x = Math.max(0, Math.floor(cx - r)); x <= Math.min(w - 1, Math.ceil(cx + r)); x++)
          if ((x + 0.5 - cx) ** 2 + (y + 0.5 - cy) ** 2 <= r * r) override[y * w + x] = val;
      ctx.fillStyle = val === 255 ? 'rgba(255,255,255,0.35)' : val === 0 ? bgColor() : colorOf(val);
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.fill();
    }
    last = p;
    outView.requestDraw();
  };
  cv.addEventListener('pointerdown', (e) => {
    cv.setPointerCapture(e.pointerId);
    const p = outView.toContent(e);
    if (!flat || dragCanvas || tool === 'pan' || e.button === 1) {
      pan = { x: e.clientX, y: e.clientY };
    } else if (tool === 'pick') {
      const x = Math.round(p.x - 0.5);
      const y = Math.round(p.y - 0.5);
      let r = 0, g = 0, b = 0, n = 0;
      for (let j = -1; j <= 1; j++)
        for (let i = -1; i <= 1; i++) {
          const xx = x + i, yy = y + j;
          if (xx < 0 || yy < 0 || xx >= flat.width || yy >= flat.height) continue;
          const q = (yy * flat.width + xx) * 4;
          r += flat.data[q]; g += flat.data[q + 1]; b += flat.data[q + 2]; n++;
        }
      if (!n) return;
      const used = new Set(swatches.map((s) => s.target));
      let target = MAX_LAYERS;
      for (let id = 1; id <= MAX_LAYERS; id++)
        if (!used.has(id)) {
          target = id;
          break;
        }
      swatches.push({ rgb: [r / n, g / n, b / n], target });
      renderSwatches();
      classifyStage();
    } else if (tool === 'crop') {
      cropDrag = { x0: p.x, y0: p.y, x1: p.x, y1: p.y };
    } else if (tool === 'brush') {
      painting = true;
      last = null;
      stamp(p);
    }
  });
  cv.addEventListener('pointermove', (e) => {
    if (pan) {
      outView.panBy(e.clientX - pan.x, e.clientY - pan.y);
      pan = { x: e.clientX, y: e.clientY };
    } else if (cropDrag) {
      const p = outView.toContent(e);
      cropDrag.x1 = p.x;
      cropDrag.y1 = p.y;
      outView.requestDraw();
    } else if (painting) stamp(outView.toContent(e));
  });
  const up = () => {
    pan = null;
    if (cropDrag && flat) {
      const x0 = Math.max(0, Math.round(Math.min(cropDrag.x0, cropDrag.x1)));
      const y0 = Math.max(0, Math.round(Math.min(cropDrag.y0, cropDrag.y1)));
      const x1 = Math.min(flat.width, Math.round(Math.max(cropDrag.x0, cropDrag.x1)));
      const y1 = Math.min(flat.height, Math.round(Math.max(cropDrag.y0, cropDrag.y1)));
      cropDrag = null;
      if (x1 - x0 > 4 && y1 - y0 > 4) {
        crop = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
        autoCrop = false;
        composeStage();
      } else outView.requestDraw();
    }
    if (painting) {
      painting = false;
      composeStage();
    }
  };
  cv.addEventListener('pointerup', up);
  cv.addEventListener('pointercancel', up);
}

// ---------- controls ----------
function seg(id: string, attr: string, set: (v: string) => void) {
  const box = $(id);
  box.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest('button');
    if (!b) return;
    box.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
    set(b.dataset[attr]!);
  });
}
seg('viewSeg', 'view', (v) => {
  viewMode = v as ViewMode;
  outView.requestDraw();
});
seg('toolSeg', 'tool', (v) => {
  tool = v as Tool;
  $('brushOpts').hidden = tool !== 'brush';
  outView.canvas.style.cursor = tool === 'pan' ? 'grab' : 'crosshair';
});
$('fitView').onclick = () => outView.fit();
$('clearBrush').onclick = () => {
  override = null;
  composeStage();
};

function bindOut(id: string, outId: string, fmt: (v: number) => string, onChange: () => void) {
  const el = $<HTMLInputElement>(id);
  const show = () => ($(outId).textContent = fmt(+el.value));
  el.addEventListener('input', () => {
    show();
    onChange();
  });
  show();
}
bindOut('cover', 'coverOut', (v) => `±${v}°`, () => {
  photoView.requestDraw();
  later('unwrap', unwrapFinal);
});
bindOut('shade', 'shadeOut', (v) => `${v}%`, () => later('cls', classifyStage));
bindOut('desp', 'despOut', (v) => `${v} px`, () => later('cls', classifyStage));
bindOut('sigma', 'sigmaOut', (v) => `${v.toFixed(1)} px`, () => later('trace', traceStage));
bindOut('minArea', 'minAreaOut', (v) => `${v} px²`, () => later('trace', traceStage));
bindOut('tol', 'tolOut', (v) => `${v.toFixed(2)} px`, () => later('trace', traceStage));
bindOut('corner', 'cornerOut', (v) => `${v}°`, () => later('trace', traceStage));

$('focal').addEventListener('input', () => {
  updateCylinder();
  photoView.requestDraw();
  later('unwrap', unwrapFinal, 300);
});
$('detect').onclick = () => runDetect();
$('orient').addEventListener('change', unwrapFinal);
$('flip').addEventListener('change', unwrapFinal);
$('glare').addEventListener('change', unwrapFinal);
$('overlap').addEventListener('change', traceStage);
$('auto').onclick = () => {
  autoSwatches();
  classifyStage();
};
for (const id of ['diam', 'mw', 'mh', 'mhMode']) {
  $(id).addEventListener('input', () => {
    updateSize();
    if (flat) later('status', traceStage, 400);
  });
}
$('fitCrop').onclick = () => {
  autoCrop = true;
  composeStage();
};
$('resetCrop').onclick = () => {
  if (!flat) return;
  autoCrop = false;
  crop = { x: 0, y: 0, w: flat.width, h: flat.height };
  composeStage();
};
updateSize();

// Theme: "auto" follows the system setting; an explicit choice is remembered.
const themeSel = $<HTMLSelectElement>('theme');
const storedTheme = (() => {
  try {
    return localStorage.getItem('theme');
  } catch {
    return null;
  }
})();
themeSel.value = storedTheme === 'light' || storedTheme === 'dark' ? storedTheme : 'auto';
themeSel.addEventListener('change', () => {
  const t = themeSel.value;
  if (t === 'auto') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = t;
  try {
    if (t === 'auto') localStorage.removeItem('theme');
    else localStorage.setItem('theme', t);
  } catch {
    // storage unavailable: the choice just won't persist
  }
});
