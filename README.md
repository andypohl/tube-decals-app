# Tube Decals

Turn a photo of a decal or painted logo on a bike tube into a flat, true-to-size
vector — for print-then-cut reproduction or multi-stage paint stencils on a Cricut.

Everything runs in the browser; photos never leave your machine.

```
npm install
npm run dev      # open the printed URL
npm test
```

## Workflow

1. **Photo** – open or drop a photo (uncropped, tube reasonably square-on, decal
   facing the camera). The lens focal length is read from EXIF.
2. **Find the decal** – the tube's two edges are detected automatically; drag the
   four handles if the outline is off. Choose whether the decal reads along or
   around the tube.
3. **Measurements** – enter the tube diameter, and optionally the real width and
   height of the boxed decal measured on the tube surface with a tape measure.
4. **Colors / Clean up** – colors are separated automatically; assign swatches
   to layers, pick extra colors, despeckle, or touch up with the brush.
5. **Export** – a color SVG (print then cut), one stencil SVG per paint stage
   (same sheet size and registration marks on each), or the flattened photo.

SVGs are written in millimeters. Check the size after importing into Design Space.

## How the unwrapping works

The two marked silhouette edges each define a plane through the camera that is
tangent to the tube. With the focal length, those two planes fix the tube's axis
direction, position and distance (in tube radii) — see `src/geometry.ts`. Each
output pixel is a point (distance along tube, arc length around tube) on that
cylinder, projected back into the photo and sampled (`src/unwrap.ts`). That undoes
both the curvature foreshortening and perspective/tilt, and the result is metric
once the tube diameter is known.

Only the part of the tube facing the camera can be recovered (about ±75° of wrap).

## Testing and deployment

GitHub Actions (`.github/workflows/ci.yml`) runs the tests and a build on every
pull request and push, then deploys to Cloudflare Workers:

| Event | Deploys to |
| --- | --- |
| Pull request | A [Worker Preview](https://developers.cloudflare.com/workers/previews/), `pr-<number>-tube-decals.<subdomain>.workers.dev`, posted as a comment on the PR and deleted when the PR closes |
| Push to `main` | The staging Worker, `tube-decals-staging.<subdomain>.workers.dev` |
| GitHub Release published | Production, https://tube-decals.bikes.pizza |

Everything is configured in `wrangler.jsonc`: production at the top level,
Previews in its `previews` block, and staging as the `staging` environment. The
workflow needs two repository secrets, `CLOUDFLARE_API_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID`. Pull requests from forks are tested but not deployed.

Previews and staging are deployed only when a change alters the app itself. The
workflow builds the base commit as well and compares the two builds
(`.github/scripts/app-changed.sh`): if the output is byte-for-byte identical, as
it is for documentation, tests, CI or comment-only changes, the tests still run
but nothing is deployed. A staging deploy is therefore the sign that `main` has
something new worth releasing.

To deploy by hand: `npm run deploy:staging` or `npm run deploy`.
