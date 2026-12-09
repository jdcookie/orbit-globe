import { SAT_GROUPS, type Launch, type LaunchSnapshot, type SatGroupKey } from "../shared/types";

export interface Env {
  DATA: R2Bucket;
  LL2_BASE: string;
  /** "true" only for the local dev server; enables POST /api/refresh. */
  ALLOW_REFRESH?: string;
}

const USER_AGENT = "orbit-globe/0.1";
const LAUNCH_CRON = "*/20 * * * *";

interface Dataset {
  key: string;
  contentType: string;
  /** Browser/edge cache lifetime in seconds. */
  maxAge: number;
  /** Fetches upstream and returns the bytes to store. Throws on bad data. */
  load(env: Env): Promise<ArrayBuffer | string>;
}

// ---------------------------------------------------------------------------
// Datasets
// ---------------------------------------------------------------------------

function satDataset(key: SatGroupKey): Dataset {
  return {
    key: `sats/${key}.json`,
    contentType: "application/json",
    maxAge: 60 * 60,
    async load() {
      const url = `https://celestrak.org/NORAD/elements/gp.php?GROUP=${SAT_GROUPS[key]}&FORMAT=json`;
      const res = await fetch(url, { headers: { "User-Agent": USER_AGENT } });
      if (!res.ok) throw new Error(`CelesTrak ${key}: HTTP ${res.status}`);
      // Stored as-is: no JSON parse here keeps CPU time within the free plan's limit.
      const body = await res.arrayBuffer();
      // CelesTrak answers some errors (e.g. "data not updated since last download")
      // with plain text; never overwrite good data with that.
      const first = new Uint8Array(body, 0, Math.min(body.byteLength, 1))[0];
      if (first !== 0x5b /* [ */) {
        const text = new TextDecoder().decode(body.slice(0, 200));
        throw new Error(`CelesTrak ${key}: unexpected body: ${text}`);
      }
      return body;
    },
  };
}

/**
 * LL2's development server: no rate limit, but its data runs a few days behind.
 * Used only when the production API rate-limits us, which happens from Cloudflare
 * because Workers share outbound IPs and LL2's free tier limits per IP.
 */
const LL2_DEV_BASE = "https://lldev.thespacedevs.com/2.3.0";
/** Keep a production snapshot rather than replace it with dev data while it is younger than this. */
const KEEP_LIVE_SNAPSHOT_MS = 12 * 3600 * 1000;

async function launchSnapshot(base: string, source: LaunchSnapshot["source"]): Promise<LaunchSnapshot> {
  const since = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString();
  const [upcoming, previous] = await Promise.all([
    fetchLaunches(base, `/launches/upcoming/?limit=60&mode=normal&hide_recent_previous=true`),
    fetchLaunches(base, `/launches/previous/?limit=100&mode=normal&net__gte=${since}`),
  ]);
  return { updatedAt: new Date().toISOString(), source, upcoming, previous };
}

const launchesDataset: Dataset = {
  key: "launches.json",
  contentType: "application/json",
  maxAge: 5 * 60,
  async load(env) {
    try {
      return JSON.stringify(await launchSnapshot(env.LL2_BASE, "live"));
    } catch (err) {
      if (!(err instanceof HttpError && err.status === 429)) throw err;
      // Rate-limited. Don't overwrite a reasonably fresh production snapshot with older dev data.
      const existing = await env.DATA.get("launches.json");
      if (existing) {
        const prev = (await existing.json()) as Partial<LaunchSnapshot>;
        const age = Date.now() - Date.parse(prev.updatedAt ?? "");
        if (prev.source === "live" && age < KEEP_LIVE_SNAPSHOT_MS) throw err;
      }
      console.warn("LL2 rate-limited; using the dev mirror");
      return JSON.stringify(await launchSnapshot(LL2_DEV_BASE, "dev-mirror"));
    }
  },
};

const DATASETS: Dataset[] = [
  launchesDataset,
  ...(Object.keys(SAT_GROUPS) as SatGroupKey[]).map(satDataset),
];
const BY_KEY = new Map(DATASETS.map((d) => [d.key, d]));

// ---------------------------------------------------------------------------
// Launch Library 2
// ---------------------------------------------------------------------------

class HttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function fetchLaunches(base: string, path: string): Promise<Launch[]> {
  const res = await fetch(base + path, {
    headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
  });
  if (!res.ok) throw new HttpError(`LL2 ${base}${path}: HTTP ${res.status}`, res.status);
  const json = (await res.json()) as { results: any[] };
  return json.results.map(slimLaunch).filter((l): l is Launch => l !== null);
}

function slimLaunch(r: any): Launch | null {
  const lat = Number(r.pad?.latitude);
  const lon = Number(r.pad?.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  return {
    id: r.id,
    name: r.name,
    net: r.net,
    designator: r.launch_designator ?? null,
    netPrecision: r.net_precision?.name ?? null,
    windowStart: r.window_start ?? null,
    windowEnd: r.window_end ?? null,
    status: { abbrev: r.status?.abbrev ?? "?", name: r.status?.name ?? "Unknown" },
    provider: r.launch_service_provider?.name ?? null,
    rocket: r.rocket?.configuration?.full_name ?? r.rocket?.configuration?.name ?? "Unknown rocket",
    mission: {
      name: r.mission?.name ?? null,
      type: r.mission?.type ?? null,
      description: r.mission?.description ?? null,
      orbit: r.mission?.orbit?.abbrev ?? null,
      orbitName: r.mission?.orbit?.name ?? null,
    },
    pad: {
      id: r.pad.id,
      name: r.pad.name,
      lat,
      lon,
      location: r.pad.location?.name ?? null,
      countryCode: r.pad.country?.alpha_2_code ?? null,
    },
    image: r.image?.thumbnail_url ?? r.image?.image_url ?? null,
    webcastLive: Boolean(r.webcast_live),
    failReason: r.failreason || null,
  };
}

// ---------------------------------------------------------------------------
// Refresh
// ---------------------------------------------------------------------------

// Coalesces concurrent refreshes of the same key within one isolate, so a burst
// of cache misses produces one upstream request.
const inflight = new Map<string, Promise<void>>();

function refresh(ds: Dataset, env: Env): Promise<void> {
  let p = inflight.get(ds.key);
  if (!p) {
    p = (async () => {
      const body = await ds.load(env);
      await env.DATA.put(ds.key, body, {
        httpMetadata: { contentType: ds.contentType },
        customMetadata: { fetchedAt: new Date().toISOString() },
      });
    })().finally(() => inflight.delete(ds.key));
    inflight.set(ds.key, p);
  }
  return p;
}

async function refreshAll(datasets: Dataset[], env: Env) {
  const results = await Promise.allSettled(datasets.map((d) => refresh(d, env)));
  return datasets.map((d, i) => {
    const r = results[i];
    if (r.status === "rejected") console.error(`refresh ${d.key} failed:`, r.reason);
    return { key: d.key, ok: r.status === "fulfilled", error: r.status === "rejected" ? String(r.reason) : undefined };
  });
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

async function serveData(key: string, req: Request, env: Env): Promise<Response> {
  const ds = BY_KEY.get(key);
  if (!ds) return new Response("Not found", { status: 404 });

  let obj = await env.DATA.get(key);
  if (!obj) {
    // First request after deploy (or in local dev): fetch through once.
    try {
      await refresh(ds, env);
    } catch (err) {
      console.error(err);
      return new Response(`Upstream unavailable: ${err}`, { status: 502 });
    }
    obj = await env.DATA.get(key);
    if (!obj) return new Response("Not found", { status: 404 });
  }

  const headers = new Headers({
    "Content-Type": ds.contentType,
    "Cache-Control": `public, max-age=${ds.maxAge}`,
    ETag: obj.httpEtag,
    "X-Fetched-At": obj.customMetadata?.fetchedAt ?? "",
  });
  if (req.headers.get("If-None-Match") === obj.httpEtag) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(obj.body, { headers });
}

export default {
  async fetch(req, env): Promise<Response> {
    const url = new URL(req.url);

    if (url.pathname.startsWith("/data/") && req.method === "GET") {
      return serveData(url.pathname.slice("/data/".length), req, env);
    }

    if (url.pathname === "/api/refresh" && req.method === "POST") {
      // Unauthenticated, so local development only: it triggers upstream fetches
      // that could get us rate-limited or blocked if anyone could call it.
      const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
      if (env.ALLOW_REFRESH !== "true" || !local) return new Response("Forbidden", { status: 403 });
      const only = url.searchParams.get("key");
      const targets = only ? DATASETS.filter((d) => d.key === only) : DATASETS;
      return Response.json(await refreshAll(targets, env));
    }

    return new Response("Not found", { status: 404 });
  },

  async scheduled(event, env, ctx) {
    const targets =
      event.cron === LAUNCH_CRON ? [launchesDataset] : DATASETS.filter((d) => d.key.startsWith("sats/"));
    ctx.waitUntil(refreshAll(targets, env));
  },
} satisfies ExportedHandler<Env>;
