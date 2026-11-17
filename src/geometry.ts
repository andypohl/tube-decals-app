// Camera + cylinder geometry.
//
// Model: pinhole camera at the origin looking down +z, image x right / y down.
// The tube is a cylinder of radius 1 (all lengths are in tube radii). The two
// silhouette edges the user marks each back-project to a plane through the
// camera that is tangent to the cylinder; two tangent planes plus the focal
// length pin down the cylinder's axis direction, position and distance.

export type Vec3 = [number, number, number];
export interface Pt {
  x: number;
  y: number;
}
export interface Camera {
  f: number; // focal length in pixels
  cx: number;
  cy: number;
}
export interface Cylinder {
  c: Vec3; // point on the axis closest to the camera
  v: Vec3; // unit axis direction
  e1: Vec3; // unit, from axis toward camera (theta = 0)
  e2: Vec3; // unit, v x e1 (theta = +90deg)
  dist: number; // |c|, in radii
  theta0: number; // silhouette angle: surface is visible for |theta| < theta0
  aMin: number; // axial extent, in radii
  aMax: number;
}

export const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const mul = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
export const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
export const len = (a: Vec3): number => Math.hypot(a[0], a[1], a[2]);
export const unit = (a: Vec3): Vec3 => mul(a, 1 / len(a));

/** Camera intrinsics from a 35mm-equivalent focal length (defined on the 43.27mm diagonal). */
export function cameraFor(imgW: number, imgH: number, focal35: number): Camera {
  return { f: (focal35 / 43.267) * Math.hypot(imgW, imgH), cx: imgW / 2, cy: imgH / 2 };
}

export function ray(p: Pt, cam: Camera): Vec3 {
  return [(p.x - cam.cx) / cam.f, (p.y - cam.cy) / cam.f, 1];
}

export function project(P: Vec3, cam: Camera): Pt {
  return { x: (cam.f * P[0]) / P[2] + cam.cx, y: (cam.f * P[1]) / P[2] + cam.cy };
}

/** Build a cylinder from any axis point + direction. */
export function makeCylinder(axisPoint: Vec3, dir: Vec3, aMin: number, aMax: number): Cylinder {
  const v = unit(dir);
  const c = sub(axisPoint, mul(v, dot(axisPoint, v)));
  const dist = len(c);
  const e1 = mul(c, -1 / dist);
  // e2 = v x e1 keeps the unwrapped image un-mirrored relative to the photo.
  const e2 = cross(v, e1);
  return { c, v, e1, e2, dist, theta0: Math.acos(Math.min(1, 1 / dist)), aMin, aMax };
}

export function surfacePoint(cyl: Cylinder, a: number, theta: number): Vec3 {
  const ct = Math.cos(theta);
  const st = Math.sin(theta);
  return [
    cyl.c[0] + a * cyl.v[0] + ct * cyl.e1[0] + st * cyl.e2[0],
    cyl.c[1] + a * cyl.v[1] + ct * cyl.e1[1] + st * cyl.e2[1],
    cyl.c[2] + a * cyl.v[2] + ct * cyl.e1[2] + st * cyl.e2[2],
  ];
}

/**
 * Recover the cylinder from four image points: a1,a2 on one silhouette edge
 * of the tube and b1,b2 on the other. Returns null for degenerate input.
 */
export function solveCylinder(marks: Pt[], cam: Camera): Cylinder | null {
  const [ra1, ra2, rb1, rb2] = marks.map((m) => ray(m, cam));
  let nA = cross(ra1, ra2);
  let nB = cross(rb1, rb2);
  if (len(nA) < 1e-12 || len(nB) < 1e-12) return null;
  nA = unit(nA);
  nB = unit(nB);
  // Orient both normals toward the inside of the tube.
  const sA = dot(nA, add(rb1, rb2));
  const sB = dot(nB, add(ra1, ra2));
  if (Math.abs(sA) < 1e-9 || Math.abs(sB) < 1e-9) return null;
  if (sA < 0) nA = mul(nA, -1);
  if (sB < 0) nB = mul(nB, -1);
  const k = 1 + dot(nA, nB);
  let v = cross(nA, nB);
  if (k < 1e-10 || len(v) < 1e-12) return null;
  v = unit(v);
  const c = mul(add(nA, nB), 1 / k);
  if (c[2] <= 0 || len(c) < 1.0005) return null;

  // Prefer an axis that reads left-to-right (or bottom-to-top for vertical tubes).
  const p0 = project(c, cam);
  const p1 = project(add(c, mul(v, 0.05)), cam);
  const dx = p1.x - p0.x;
  const dy = p1.y - p0.y;
  if (Math.abs(dx) >= Math.abs(dy) ? dx < 0 : dy > 0) v = mul(v, -1);

  // Axial position where each marked point's ray touches its contour generator.
  const aOf = (g: Vec3, r: Vec3) => {
    const vr = cross(v, r);
    return -dot(cross(g, r), vr) / dot(vr, vr);
  };
  const gA = sub(c, nA);
  const gB = sub(c, nB);
  const aA = [aOf(gA, ra1), aOf(gA, ra2)];
  const aB = [aOf(gB, rb1), aOf(gB, rb2)];
  const aMin = (Math.min(...aA) + Math.min(...aB)) / 2;
  const aMax = (Math.max(...aA) + Math.max(...aB)) / 2;
  if (!(aMax - aMin > 1e-6) || !isFinite(aMin) || !isFinite(aMax)) return null;
  return makeCylinder(c, v, aMin, aMax);
}

/** Image points on the two silhouette edges of a known cylinder (for the sample + tests). */
export function silhouetteMarks(cyl: Cylinder, cam: Camera, a0: number, a1: number): Pt[] {
  // Contour generators sit at theta = +/- theta0.
  return [
    project(surfacePoint(cyl, a0, -cyl.theta0), cam),
    project(surfacePoint(cyl, a1, -cyl.theta0), cam),
    project(surfacePoint(cyl, a0, cyl.theta0), cam),
    project(surfacePoint(cyl, a1, cyl.theta0), cam),
  ];
}

/** Source-image pixels per tube radius at the middle of the visible face. */
export function nativePpr(cyl: Cylinder, cam: Camera): number {
  const a = (cyl.aMin + cyl.aMax) / 2;
  const e = 0.01;
  const p = project(surfacePoint(cyl, a, 0), cam);
  const pa = project(surfacePoint(cyl, a + e, 0), cam);
  const pt = project(surfacePoint(cyl, a, e), cam);
  return Math.max(Math.hypot(pa.x - p.x, pa.y - p.y), Math.hypot(pt.x - p.x, pt.y - p.y)) / e;
}
