import { bindings, defineConfig, triggers } from "cf/config";
import * as entrypoint from "./worker/index.ts" with { type: "cf-worker" };

export const LAUNCH_CRON = "*/20 * * * *";
export const SATELLITE_CRON = "7 */3 * * *";

export default defineConfig((ctx) => ({
  worker: {
    name: "orbit-globe",
    compatibilityDate: "2026-12-01",
    entrypoint,
    assets: {
      notFoundHandling: "single-page-application",
      runWorkerFirst: ["/data/*", "/api/*"],
    },
    triggers: [
      // Launches every 20 min (LL2 free tier: 15 req/hour; each run uses 2).
      triggers.scheduled({ schedule: LAUNCH_CRON }),
      // Satellites every 3 h (CelesTrak blocks re-downloads of unchanged data).
      triggers.scheduled({ schedule: SATELLITE_CRON }),
    ],
    env: {
      DATA: bindings.r2({ name: "orbit-globe-data" }),
      LL2_BASE: bindings.text("https://ll.thespacedevs.com/2.3.0"),
      // POST /api/refresh forces a re-fetch. Opt-in: only the local dev server
      // (`vite`, mode "development") enables it; every other mode, deploys
      // included, leaves it off. The Worker also rejects non-localhost hosts.
      ALLOW_REFRESH: bindings.text(ctx.mode === "development" ? "true" : "false"),
    },
    observability: { enabled: true },
  },
}));
