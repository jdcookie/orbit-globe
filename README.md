# Orbit Globe

A 3D globe of everything in Earth orbit, plus every rocket launch. Upcoming
launches stand on their pads with a countdown; zoom all the way down to see the
rocket and tower, then watch (or replay) the ascent to orbit.

- ~20,000 tracked objects from [CelesTrak](https://celestrak.org) (active satellites + major debris clouds), propagated live with SGP4 in a Web Worker
- Upcoming and last-30-day launches from [Launch Library 2](https://thespacedevs.com/llapi), each recent launch matched to the objects it put in orbit via its international designator
- Low-poly 3D models for satellites near the camera (stations, broadband, comsats, navigation, rocket stages, debris) and a follow-cam
- [CesiumJS](https://cesium.com/platform/cesiumjs/) globe with Esri World Imagery (day) and NASA Black Marble (night), no Cesium ion account needed
- One Cloudflare Worker: cron jobs mirror the APIs into R2, `/data/*` serves the snapshots, static assets serve the app

## Run locally

Needs Node 24 (`nvm use`).

```bash
npm install
npm run dev
```

Open http://localhost:5173. On the first request the Worker fetches each dataset
upstream and stores it in local R2 (under `~/.config/cloudflare/state`). After
that, data comes from the local copy. To force a re-fetch in dev:

```bash
curl -X POST "http://localhost:5173/api/refresh?key=launches.json"
```

(Leave satellites alone for a couple of hours between re-fetches: CelesTrak blocks
clients that re-download unchanged data.)

## Using it

- **Launch list**: click a launch to fly down to its pad. *Preview liftoff* / *Replay launch* jumps the clock to T-20 s and follows the rocket.
- **Time bar**: pause, or run at 10×–3600×; *Back to live* returns to now.
- **Satellites**: click one for details and its orbit; *Follow up close* flies to it and rides along with its 3D model. Satellites within ~1,500 km of the camera switch from dots to models.
- **Recent launches** list what they put in orbit (*In orbit now*); *Show on globe* highlights them, and a satellite's card links back to its launch.
- **Esc** clears the selection and releases the camera.

## Layout

```
cloudflare.config.ts         Worker config: R2 binding, crons, assets routing
worker/index.ts              cron ingest (CelesTrak, LL2) → R2; GET /data/*
shared/types.ts              Launch snapshot shape, CelesTrak groups
src/globe.ts                 Cesium viewer, imagery, camera limits
src/satellites/              catalogue, SGP4 worker, point layer
src/launches/trajectory.ts   orbit-type → inclination → azimuth → ascent curve
src/launches/layer.ts        pads, rockets, flame, trail, camera follow
src/ui.ts                    launch list, info card, time bar, layer toggles
src/satellites/models.ts     3D models near the camera, attitude, follow-cam
scripts/build-models.mjs     generates public/models/*.glb (rocket, pad, satellites)
```

## Deploy

```bash
npx cf auth login
npx cf r2 buckets create --name orbit-globe-data   # once
npm run deploy
```

Crons: launches every 20 min (LL2 free tier is 15 req/hour, each run uses 2),
satellites every 3 h. The satellite job stores CelesTrak's response without
parsing it, which keeps it inside the free plan's CPU limit.

## Caveats

- **Ascent paths are illustrative.** LL2 gives the pad and orbit type, not the
  trajectory. Inclination is estimated (ISS → 51.6°, SSO → 97.6°, GTO → due east…),
  converted to a launch azimuth, and flown along a smooth curve. The info card says
  how each one was estimated.
- **Imagery licensing.** Esri World Imagery is fine for development and
  non-commercial use with attribution; check Esri's terms (or swap the tile URL in
  `src/globe.ts`) before a public launch.
- Pad coordinates come from LL2 and can be off by tens of metres.

## License

Code is [MIT](LICENSE). Data and imagery keep their own terms: CelesTrak,
Launch Library 2 (The Space Devs), Esri World Imagery, and NASA Black Marble.
