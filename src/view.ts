import { Pt } from './geometry';

/** A canvas with wheel-zoom / pan over a piece of content measured in its own pixels. */
export class View {
  scale = 1;
  tx = 0;
  ty = 0;
  private cw = 1;
  private ch = 1;
  private ctx: CanvasRenderingContext2D;
  private queued = false;

  constructor(public canvas: HTMLCanvasElement, private draw: () => void) {
    this.ctx = canvas.getContext('2d')!;
    new ResizeObserver(() => this.resize()).observe(canvas);
    canvas.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const r = canvas.getBoundingClientRect();
        const mx = e.clientX - r.left;
        const my = e.clientY - r.top;
        const f = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0018));
        const ns = Math.min(64, Math.max(0.01, this.scale * f));
        this.tx = mx - ((mx - this.tx) * ns) / this.scale;
        this.ty = my - ((my - this.ty) * ns) / this.scale;
        this.scale = ns;
        this.requestDraw();
      },
      { passive: false },
    );
  }

  private resize() {
    const r = this.canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const first = this.canvas.width <= 300 && this.canvas.height <= 150;
    this.canvas.width = Math.max(1, Math.round(r.width * dpr));
    this.canvas.height = Math.max(1, Math.round(r.height * dpr));
    if (first) this.fit();
    this.drawNow();
  }

  setContent(w: number, h: number, refit: boolean) {
    this.cw = w;
    this.ch = h;
    if (refit) this.fit();
    else this.requestDraw();
  }

  fit() {
    const r = this.canvas.getBoundingClientRect();
    if (!r.width || !r.height) return;
    // leave room for the toolbar and the size label
    const padTop = 46;
    this.scale = Math.min((r.width * 0.94) / this.cw, ((r.height - padTop) * 0.9) / this.ch);
    this.tx = (r.width - this.cw * this.scale) / 2;
    this.ty = padTop + (r.height - padTop - this.ch * this.scale) / 2;
    this.requestDraw();
  }

  panBy(dx: number, dy: number) {
    this.tx += dx;
    this.ty += dy;
    this.requestDraw();
  }

  toContent(e: { clientX: number; clientY: number }): Pt {
    const r = this.canvas.getBoundingClientRect();
    return { x: (e.clientX - r.left - this.tx) / this.scale, y: (e.clientY - r.top - this.ty) / this.scale };
  }

  /** Clear and return a context whose units are content pixels. */
  begin(): CanvasRenderingContext2D {
    const dpr = window.devicePixelRatio || 1;
    const c = this.ctx;
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.clearRect(0, 0, this.canvas.width, this.canvas.height);
    c.setTransform(dpr * this.scale, 0, 0, dpr * this.scale, dpr * this.tx, dpr * this.ty);
    return c;
  }

  private drawNow() {
    this.queued = false;
    this.draw();
  }

  requestDraw() {
    if (this.queued) return;
    this.queued = true;
    requestAnimationFrame(() => this.drawNow());
  }
}
