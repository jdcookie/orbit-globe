/** Slimmed-down Launch Library 2 launch, as stored by the Worker in R2. */
export interface Launch {
  id: string;
  name: string;
  /** ISO time of T-0 ("no earlier than"). */
  net: string;
  /** International designator ("2026-271"), assigned once a launch reaches orbit. */
  designator: string | null;
  /** How precise `net` is: "Second", "Minute", "Hour", "Day", "Month", ... */
  netPrecision: string | null;
  windowStart: string | null;
  windowEnd: string | null;
  status: { abbrev: string; name: string };
  provider: string | null;
  rocket: string;
  mission: {
    name: string | null;
    type: string | null;
    description: string | null;
    orbit: string | null;
    orbitName: string | null;
  };
  pad: {
    id: number;
    name: string;
    lat: number;
    lon: number;
    location: string | null;
    countryCode: string | null;
  };
  image: string | null;
  webcastLive: boolean;
  failReason: string | null;
}

export interface LaunchSnapshot {
  updatedAt: string;
  /** "live" = Launch Library 2 production API; "dev-mirror" = its dev server, a few days behind. */
  source?: "live" | "dev-mirror";
  upcoming: Launch[];
  previous: Launch[];
}

/** Satellite groups the Worker mirrors from CelesTrak, keyed by R2 object name. */
export const SAT_GROUPS = {
  active: "active",
  "debris-fengyun-1c": "fengyun-1c-debris",
  "debris-cosmos-2251": "cosmos-2251-debris",
  "debris-iridium-33": "iridium-33-debris",
  /** Everything catalogued from launches in the last 30 days, rocket bodies included. */
  recent: "last-30-days",
} as const;

export type SatGroupKey = keyof typeof SAT_GROUPS;
