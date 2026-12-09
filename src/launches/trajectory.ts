import type { Launch } from "../../shared/types";

/**
 * Illustrative ascent: Launch Library 2 gives the pad and the target orbit type, not
 * the real trajectory. We estimate an inclination from the orbit type and mission,
 * turn it into a launch azimuth, and fly a smooth gravity-turn-shaped curve to orbit.
 */
export interface AscentProfile {
  inclination: number;
  azimuth: number;
  targetAltKm: number;
  downrangeKm: number;
  burnSeconds: number;
  /** Human-readable note on how the profile was estimated. */
  basis: string;
}

const EARTH_RADIUS_KM = 6371;
const deg = (r: number) => (r * 180) / Math.PI;
const rad = (d: number) => (d * Math.PI) / 180;

const ISS_VEHICLES = /Dragon|Crew-\d|CRS-|Cygnus|Progress|Soyuz MS|Starliner|HTV|Dream Chaser|Axiom|Ax-\d/i;
const CSS_VEHICLES = /Shenzhou|Tianzhou|Mengzhou/i;

function isVandenberg(l: Launch) {
  return l.pad.lon > -121.5 && l.pad.lon < -119.5 && l.pad.lat > 34 && l.pad.lat < 35.5;
}

export function ascentProfile(l: Launch): AscentProfile {
  const lat = l.pad.lat;
  const absLat = Math.abs(lat);
  const orbit = (l.mission.orbit ?? "").toUpperCase();
  const text = `${l.name} ${l.mission.name ?? ""}`;

  let inclination = Math.max(absLat + 5, 28);
  let targetAltKm = 210;
  let downrangeKm = 1900;
  let burnSeconds = 540;
  let basis = "Low Earth orbit (inclination guessed from pad latitude)";
  let south = isVandenberg(l);

  if (ISS_VEHICLES.test(text) || orbit === "ISS") {
    inclination = 51.64;
    basis = "ISS rendezvous, 51.6°";
  } else if (CSS_VEHICLES.test(text)) {
    inclination = 41.5;
    basis = "Tiangong rendezvous, 41.5°";
  } else if (/starlink/i.test(text)) {
    inclination = isVandenberg(l) ? 53 : 43;
    basis = `Starlink shell, ~${inclination}°`;
  } else if (orbit === "SSO") {
    inclination = 97.6;
    targetAltKm = 500;
    burnSeconds = 600;
    basis = "Sun-synchronous, ~97.6°";
  } else if (orbit === "PO") {
    inclination = 89;
    targetAltKm = 450;
    burnSeconds = 600;
    basis = "Polar orbit, ~90°";
  } else if (["GTO", "GEO", "GSO", "DIRECT-GEO", "MEO", "LO", "L1", "L2", "TLI", "HCO", "HEO", "MARS"].includes(orbit)) {
    // High-energy missions start in a parking orbit launched as far east as possible.
    inclination = absLat;
    targetAltKm = 230;
    downrangeKm = 2100;
    basis = `${l.mission.orbitName ?? orbit} via parking orbit, launched due east`;
  } else if (orbit === "SUB") {
    return {
      inclination: 0,
      azimuth: 90,
      targetAltKm: 105,
      downrangeKm: 3,
      burnSeconds: 240,
      basis: "Suborbital hop",
    };
  } else if ((orbit === "N/A" || orbit === "") && (l.pad.countryCode === "CN" && absLat > 35)) {
    inclination = 97.5;
    targetAltKm = 500;
    burnSeconds = 600;
    basis = "Orbit unknown; inland Chinese pads usually fly sun-synchronous";
  } else if ((orbit === "N/A" || orbit === "") && isVandenberg(l)) {
    inclination = 97;
    targetAltKm = 500;
    burnSeconds = 600;
    basis = "Orbit unknown; Vandenberg usually flies polar/retrograde";
  }

  if (inclination >= 80 && absLat < 55) south = true;

  return {
    inclination,
    azimuth: launchAzimuth(lat, inclination, south),
    targetAltKm,
    downrangeKm,
    burnSeconds,
    basis,
  };
}

/**
 * Azimuth (degrees clockwise from north) to reach `inclination` from latitude `lat`,
 * ignoring Earth's rotation. Falls back to due east when the inclination is lower
 * than the pad latitude.
 */
export function launchAzimuth(lat: number, inclination: number, south: boolean): number {
  const s = Math.cos(rad(inclination)) / Math.cos(rad(lat));
  if (Math.abs(s) >= 1) return inclination <= 90 ? 90 : 270;
  let az = deg(Math.asin(s)); // NE for prograde, NW for retrograde
  if (south) az = 180 - az;
  return (az + 360) % 360;
}

export interface AscentState {
  lat: number;
  lon: number;
  altM: number;
  downrangeKm: number;
  /** 0 before T-0, 1 at engine cut-off. */
  progress: number;
}

/** Vehicle state `t` seconds after T-0 (clamped to the pad before liftoff and orbit after burnout). */
export function ascentState(p: AscentProfile, padLat: number, padLon: number, t: number): AscentState {
  const u = Math.min(Math.max(t / p.burnSeconds, 0), 1);
  // Climbs steeply first, then pitches over: altitude rises fast early, downrange late.
  const altKm = p.targetAltKm * (1 - (1 - u) ** 2) * u ** 0.75;
  const downrangeKm = p.downrangeKm * u ** 3;
  const [lat, lon] = destination(padLat, padLon, p.azimuth, downrangeKm);
  return { lat, lon, altM: altKm * 1000, downrangeKm, progress: u };
}

/** Great-circle destination from a start point, bearing and distance. */
function destination(lat: number, lon: number, bearing: number, distKm: number): [number, number] {
  const d = distKm / EARTH_RADIUS_KM;
  const φ1 = rad(lat);
  const λ1 = rad(lon);
  const θ = rad(bearing);
  const φ2 = Math.asin(Math.sin(φ1) * Math.cos(d) + Math.cos(φ1) * Math.sin(d) * Math.cos(θ));
  const λ2 = λ1 + Math.atan2(Math.sin(θ) * Math.sin(d) * Math.cos(φ1), Math.cos(d) - Math.sin(φ1) * Math.sin(φ2));
  return [deg(φ2), ((deg(λ2) + 540) % 360) - 180];
}
