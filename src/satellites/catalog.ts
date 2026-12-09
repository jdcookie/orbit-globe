import type { OMMJsonObject } from "satellite.js";
import { SAT_GROUPS, type SatGroupKey } from "../../shared/types";

export type Category = "starlink" | "constellation" | "gnss" | "station" | "other" | "rocketbody" | "debris";

export interface CategoryInfo {
  label: string;
  color: string;
  pixelSize: number;
}

export const CATEGORIES: Record<Category, CategoryInfo> = {
  station: { label: "Space stations", color: "#ffffff", pixelSize: 7 },
  starlink: { label: "Starlink", color: "#6ec8ff", pixelSize: 2 },
  constellation: { label: "Other megaconstellations", color: "#b69cff", pixelSize: 2.5 },
  gnss: { label: "Navigation (GPS, Galileo…)", color: "#6dffa4", pixelSize: 3.5 },
  other: { label: "Other active", color: "#ffd479", pixelSize: 2.5 },
  rocketbody: { label: "Recent rocket stages", color: "#a9b4c2", pixelSize: 3 },
  debris: { label: "Debris clouds", color: "#ff5f56", pixelSize: 2 },
};

export const CATEGORY_ORDER: Category[] = ["station", "starlink", "constellation", "gnss", "other", "rocketbody", "debris"];

const CONSTELLATION = /^(ONEWEB|KUIPER|QIANFAN|HULIANWANG|GUOWANG|IRIDIUM|GLOBALSTAR|ORBCOMM|SPACEMOBILE|BLUEBIRD|LYNK)/;
const GNSS = /^(NAVSTAR|GPS|BEIDOU|QZS|IRNSS|NVS)|GALILEO|GLONASS/;
const STATION = /^(ISS \(ZARYA\)|CSS \(TIANHE\)|TIANGONG)/;

export function classify(name: string, group: SatGroupKey): Category {
  if (group.startsWith("debris")) return "debris";
  const n = name.toUpperCase();
  if (/\bR\/B\b/.test(n)) return "rocketbody";
  if (/\bDEB\b/.test(n)) return "debris";
  if (n.startsWith("STARLINK")) return "starlink";
  if (STATION.test(n)) return "station";
  if (CONSTELLATION.test(n)) return "constellation";
  if (GNSS.test(n)) return "gnss";
  return "other";
}

export interface SatRecord {
  omm: OMMJsonObject;
  category: Category;
  /** Launch part of the international designator: "2026-271" for "2026-271A". */
  designator: string;
}

export async function loadCatalog(): Promise<SatRecord[]> {
  const groups = Object.keys(SAT_GROUPS) as SatGroupKey[];
  const lists = await Promise.all(
    groups.map(async (g) => {
      const res = await fetch(`/data/sats/${g}.json`);
      if (!res.ok) throw new Error(`Failed to load ${g}: HTTP ${res.status}`);
      const omms = (await res.json()) as OMMJsonObject[];
      return omms.map((omm) => ({
        omm,
        category: classify(omm.OBJECT_NAME, g),
        designator: (omm.OBJECT_ID ?? "").slice(0, 8),
      }));
    }),
  );
  // An object can appear in both "active" and a debris group; keep the first.
  const seen = new Set<number>();
  const all: SatRecord[] = [];
  for (const rec of lists.flat()) {
    const id = Number(rec.omm.NORAD_CAT_ID);
    if (seen.has(id)) continue;
    seen.add(id);
    all.push(rec);
  }
  // Points draw in order: put stations last so they sit on top of docked vehicles.
  return all.sort((a, b) => Number(a.category === "station") - Number(b.category === "station"));
}
