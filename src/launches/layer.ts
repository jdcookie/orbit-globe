import {
  BoundingSphere,
  CallbackPositionProperty,
  CallbackProperty,
  Cartesian3,
  Color,
  Ellipsoid,
  HeadingPitchRange,
  JulianDate,
  Matrix3,
  NearFarScalar,
  PolylineGlowMaterialProperty,
  PropertyBag,
  Quaternion,
  ShadowMode,
  TimeInterval,
  TimeIntervalCollection,
  TranslationRotationScale,
  VerticalOrigin,
  DistanceDisplayCondition,
  LabelStyle,
  Cartesian2,
  ConstantProperty,
  type Entity,
  type Viewer,
} from "cesium";
import type { Launch, LaunchSnapshot } from "../../shared/types";
import { ascentProfile, ascentState, type AscentProfile, type AscentState } from "./trajectory";

/** The rocket model's base sits on a 6 m launch mount; its origin is 36.6 m above its base. */
const MOUNT_HEIGHT = 6;
const ROCKET_HALF = 36.6;
const ROCKET_CENTER_ALT = MOUNT_HEIGHT + ROCKET_HALF;
/** Show rockets on pads for launches this far ahead. */
const UPCOMING_WINDOW_DAYS = 45;

export interface LaunchView {
  launch: Launch;
  kind: "upcoming" | "previous";
  profile: AscentProfile;
  net: JulianDate;
}

export interface Telemetry {
  /** Seconds relative to T-0 (negative before liftoff). */
  tPlus: number;
  state: AscentState;
  phase: "pad" | "ignition" | "ascent" | "orbit";
}

interface Pad {
  id: number;
  position: Cartesian3;
  normal: Cartesian3;
  pin: Entity;
  labelText: ConstantProperty;
  model: Entity;
  /** The launch the pin opens when clicked. */
  next: LaunchView;
}

export class LaunchLayer {
  readonly upcoming: LaunchView[];
  readonly previous: LaunchView[];
  focused: LaunchView | null = null;

  private readonly pads = new Map<number, Pad>();
  private readonly rockets = new Map<string, Entity>();
  private readonly pinToPad = new Map<Entity, Pad>();
  private lastPinUpdate = 0;

  constructor(
    private readonly viewer: Viewer,
    snapshot: LaunchSnapshot,
  ) {
    const toView = (launch: Launch, kind: LaunchView["kind"]): LaunchView => ({
      launch,
      kind,
      profile: ascentProfile(launch),
      net: JulianDate.fromIso8601(launch.net),
    });
    this.upcoming = snapshot.upcoming.map((l) => toView(l, "upcoming"));
    this.previous = snapshot.previous
      .map((l) => toView(l, "previous"))
      .sort((a, b) => JulianDate.compare(b.net, a.net));

    // Stand a rocket on each pad for its upcoming launches. Launches from the same
    // pad are chained, so the next rocket appears once the previous one has flown.
    const horizon = JulianDate.addDays(JulianDate.now(), UPCOMING_WINDOW_DAYS, new JulianDate());
    const byPad = new Map<number, LaunchView[]>();
    for (const v of this.upcoming) {
      if (JulianDate.greaterThan(v.net, horizon)) continue;
      const list = byPad.get(v.launch.pad.id) ?? [];
      list.push(v);
      byPad.set(v.launch.pad.id, list);
    }
    for (const views of byPad.values()) {
      views.sort((a, b) => JulianDate.compare(a.net, b.net));
      let start = JulianDate.fromIso8601("2000-01-01T00:00:00Z");
      for (const v of views) {
        this.ensurePad(v);
        const end = this.flightEnd(v);
        this.ensureRocket(v, start, end);
        start = end;
      }
    }

    viewer.scene.preRender.addEventListener(() => this.updatePins());
  }

  /** The launch view for a picked entity (pin or rocket), if any. */
  viewForEntity(entity: Entity): LaunchView | null {
    const pad = this.pinToPad.get(entity);
    if (pad) return pad.next;
    for (const [id, rocket] of this.rockets) {
      if (rocket === entity) return this.findView(id);
    }
    return null;
  }

  findView(id: string): LaunchView | null {
    return this.upcoming.find((v) => v.launch.id === id) ?? this.previous.find((v) => v.launch.id === id) ?? null;
  }

  telemetry(view: LaunchView, time: JulianDate): Telemetry {
    const tPlus = JulianDate.secondsDifference(time, view.net);
    const state = ascentState(view.profile, view.launch.pad.lat, view.launch.pad.lon, tPlus);
    const phase = tPlus < -3 ? "pad" : tPlus < 0 ? "ignition" : tPlus <= view.profile.burnSeconds ? "ascent" : "orbit";
    return { tPlus, state, phase };
  }

  /**
   * Flies the camera down to the pad and follows the rocket.
   * With `fromSeconds`, also moves the clock to that many seconds before T-0 (replay).
   */
  focus(view: LaunchView, opts: { replayLeadSeconds?: number } = {}) {
    this.focused = view;
    this.ensurePad(view);
    const rocket = this.ensureRocket(view);
    const clock = this.viewer.clock;

    if (opts.replayLeadSeconds !== undefined) {
      clock.currentTime = JulianDate.addSeconds(view.net, -opts.replayLeadSeconds, new JulianDate());
      clock.multiplier = 1;
      clock.shouldAnimate = true;
    }

    this.viewer.trackedEntity = undefined;
    const center = this.rocketCenter(view, clock.currentTime);
    const offset = new HeadingPitchRange((330 * Math.PI) / 180, (-10 * Math.PI) / 180, 300);
    rocket.viewFrom = new ConstantProperty(viewFromOffset(offset));
    this.viewer.camera.flyToBoundingSphere(new BoundingSphere(center, ROCKET_HALF), {
      offset,
      duration: 4.5,
      complete: () => {
        if (this.focused === view) this.viewer.trackedEntity = rocket;
      },
    });
  }

  unfocus() {
    this.focused = null;
    this.viewer.trackedEntity = undefined;
  }

  /** Moves the clock to just before liftoff without moving the camera. */
  jumpToLiftoff(view: LaunchView, leadSeconds = 15) {
    this.ensureRocket(view);
    const clock = this.viewer.clock;
    clock.currentTime = JulianDate.addSeconds(view.net, -leadSeconds, new JulianDate());
    clock.multiplier = 1;
    clock.shouldAnimate = true;
  }

  // -------------------------------------------------------------------------

  private flightEnd(v: LaunchView) {
    return JulianDate.addSeconds(v.net, v.profile.burnSeconds + 30, new JulianDate());
  }

  private ensurePad(view: LaunchView): Pad {
    const { pad: p } = view.launch;
    const existing = this.pads.get(p.id);
    if (existing) {
      // Keep the pin pointing at the soonest upcoming launch.
      if (view.kind === "upcoming" && (existing.next.kind !== "upcoming" || JulianDate.lessThan(view.net, existing.next.net))) {
        existing.next = view;
      }
      return existing;
    }
    const position = Cartesian3.fromDegrees(p.lon, p.lat, 0);
    const normal = Ellipsoid.WGS84.geodeticSurfaceNormal(position, new Cartesian3());
    const entities = this.viewer.entities;

    const model = entities.add({
      name: p.name,
      position,
      model: {
        uri: "/models/pad.glb",
        shadows: ShadowMode.DISABLED,
        distanceDisplayCondition: new DistanceDisplayCondition(0, 60_000),
      },
    });

    const labelText = new ConstantProperty("");
    const pin = entities.add({
      name: p.name,
      position: Cartesian3.fromDegrees(p.lon, p.lat, 0),
      billboard: {
        image: pinImage(),
        verticalOrigin: VerticalOrigin.CENTER,
        scaleByDistance: new NearFarScalar(1e5, 1.1, 2e7, 0.55),
        // Fade out as you get close enough to see the pad model itself.
        translucencyByDistance: new NearFarScalar(1500, 0, 8000, 1),
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
      },
      label: {
        text: labelText,
        font: "500 12px ui-monospace, SFMono-Regular, Menlo, monospace",
        fillColor: Color.fromCssColorString("#ffd8b5"),
        outlineColor: Color.BLACK.withAlpha(0.8),
        outlineWidth: 3,
        style: LabelStyle.FILL_AND_OUTLINE,
        pixelOffset: new Cartesian2(14, 0),
        horizontalOrigin: 1, // LEFT
        verticalOrigin: VerticalOrigin.CENTER,
        distanceDisplayCondition: new DistanceDisplayCondition(8000, 4_000_000),
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
      },
    });

    const pad: Pad = { id: p.id, position, normal, pin, labelText, model, next: view };
    this.pads.set(p.id, pad);
    this.pinToPad.set(pin, pad);
    return pad;
  }

  private ensureRocket(view: LaunchView, start?: JulianDate, end?: JulianDate): Entity {
    const existing = this.rockets.get(view.launch.id);
    if (existing) return existing;

    const availability = new TimeIntervalCollection([
      new TimeInterval({
        start: start ?? JulianDate.addHours(view.net, -6, new JulianDate()),
        stop: end ?? this.flightEnd(view),
      }),
    ]);

    const position = new CallbackPositionProperty(
      (time, result) => this.rocketCenter(view, time!, result),
      false,
    );
    const orientation = new CallbackProperty((time, result) => this.rocketOrientation(view, time!, result), false);

    const flame = new CallbackProperty((time) => {
      const { tPlus, state } = this.telemetry(view, time!);
      let s = 0.001;
      if (tPlus >= -3 && tPlus < 0) s = 0.25 + (0.75 * (tPlus + 3)) / 3;
      else if (tPlus >= 0 && tPlus <= view.profile.burnSeconds) s = 1;
      if (s <= 0.001) return new TranslationRotationScale(Cartesian3.ZERO, Quaternion.IDENTITY, new Cartesian3(s, s, s));
      // Flicker, let the plume balloon as the air thins, and keep it short while
      // the rocket is still close enough that it would poke through the pad.
      const flicker = 0.9 + Math.random() * 0.2;
      const widen = 1 + 2.5 * state.progress;
      const length = Math.min(1, Math.max(0.12, (state.altM + 6) / 70));
      return new TranslationRotationScale(
        Cartesian3.ZERO,
        Quaternion.IDENTITY,
        new Cartesian3(s * widen, s * flicker * length * (1 + state.progress), s * widen),
      );
    }, false);

    const flying = (time: JulianDate) => {
      const t = JulianDate.secondsDifference(time, view.net);
      return t > 0 && t <= view.profile.burnSeconds;
    };

    const rocket = this.viewer.entities.add({
      name: view.launch.name,
      availability,
      position,
      orientation,
      model: {
        uri: "/models/rocket.glb",
        shadows: ShadowMode.DISABLED,
        // Keep it visible as a small shape once it has climbed away from the camera.
        minimumPixelSize: new CallbackProperty((time) => (flying(time!) ? 28 : 0), false),
        nodeTransformations: new PropertyBag({ flame }),
        distanceDisplayCondition: new DistanceDisplayCondition(0, 8_000_000),
      },
    });

    // Exhaust glow and smoke trail, attached just below the engines.
    this.viewer.entities.add({
      availability,
      position: new CallbackPositionProperty((time, result) => this.exhaustPoint(view, time!, result), false),
      billboard: {
        image: glowImage(),
        show: new CallbackProperty((time) => {
          const t = JulianDate.secondsDifference(time!, view.net);
          return t >= -3 && t <= view.profile.burnSeconds;
        }, false),
        scale: new CallbackProperty((time) => 0.6 + Math.random() * 0.15, false),
        scaleByDistance: new NearFarScalar(2e3, 1.6, 2e6, 0.5),
        disableDepthTestDistance: 0,
      },
      path: {
        show: new CallbackProperty((time) => JulianDate.secondsDifference(time!, view.net) > 0, false),
        leadTime: 0,
        trailTime: view.profile.burnSeconds + 30,
        resolution: 2,
        width: 7,
        material: new PolylineGlowMaterialProperty({
          glowPower: 0.3,
          taperPower: 0.6,
          color: Color.fromCssColorString("#ff9a4d").withAlpha(0.85),
        }),
      },
    });

    this.rockets.set(view.launch.id, rocket);
    return rocket;
  }

  private rocketCenter(view: LaunchView, time: JulianDate, result?: Cartesian3): Cartesian3 {
    const { state } = this.telemetry(view, time);
    return Cartesian3.fromDegrees(state.lon, state.lat, state.altM + ROCKET_CENTER_ALT, Ellipsoid.WGS84, result);
  }

  private exhaustPoint(view: LaunchView, time: JulianDate, result?: Cartesian3): Cartesian3 {
    const center = this.rocketCenter(view, time, result);
    const dir = this.direction(view, time);
    // Near the ground, sit at the engine bells so the glow is not buried in the pad.
    const { state } = this.telemetry(view, time);
    const below = state.altM < 60 ? ROCKET_HALF : ROCKET_HALF + 12;
    return Cartesian3.add(center, Cartesian3.multiplyByScalar(dir, -below, dir), center);
  }

  /** Unit vector along the rocket's long axis (local up on the pad, velocity in flight). */
  private direction(view: LaunchView, time: JulianDate): Cartesian3 {
    const t = JulianDate.secondsDifference(time, view.net);
    const here = this.rocketCenter(view, time);
    if (t <= 0.5) return Ellipsoid.WGS84.geodeticSurfaceNormal(here, new Cartesian3());
    const ahead = this.rocketCenter(view, JulianDate.addSeconds(time, 0.5, new JulianDate()));
    const d = Cartesian3.subtract(ahead, here, new Cartesian3());
    if (Cartesian3.magnitudeSquared(d) < 1e-6) return Ellipsoid.WGS84.geodeticSurfaceNormal(here, new Cartesian3());
    return Cartesian3.normalize(d, d);
  }

  private rocketOrientation(view: LaunchView, time: JulianDate, result?: Quaternion): Quaternion {
    const d = this.direction(view, time);
    const here = this.rocketCenter(view, time);
    // Local east as the reference for the model's x axis, made perpendicular to d.
    const east = Cartesian3.normalize(Cartesian3.cross(Cartesian3.UNIT_Z, here, new Cartesian3()), new Cartesian3());
    const x = Cartesian3.subtract(east, Cartesian3.multiplyByScalar(d, Cartesian3.dot(east, d), new Cartesian3()), new Cartesian3());
    Cartesian3.normalize(x, x);
    const y = Cartesian3.cross(d, x, new Cartesian3());
    const m = new Matrix3(x.x, y.x, d.x, x.y, y.y, d.y, x.z, y.z, d.z);
    return Quaternion.fromRotationMatrix(m, result);
  }

  /** Hides pins on the far side of the globe and refreshes their countdown labels. */
  private updatePins() {
    const nowMs = performance.now();
    if (nowMs - this.lastPinUpdate < 250) return;
    this.lastPinUpdate = nowMs;
    const camera = this.viewer.camera.positionWC;
    const time = this.viewer.clock.currentTime;
    for (const pad of this.pads.values()) {
      const toCam = Cartesian3.subtract(camera, pad.position, new Cartesian3());
      const visible = Cartesian3.dot(toCam, pad.normal) > 0;
      pad.pin.show = visible;
      if (!visible) continue;
      const v = pad.next;
      const t = JulianDate.secondsDifference(time, v.net);
      const short = v.launch.rocket.replace(/ Block \d+$/, "");
      pad.labelText.setValue(`${short}  ${formatTMinus(t)}`);
    }
  }
}

// ---------------------------------------------------------------------------

function viewFromOffset(o: HeadingPitchRange): Cartesian3 {
  // East-north-up offset of the camera from the target for a heading/pitch/range view.
  const cp = Math.cos(o.pitch);
  return new Cartesian3(-o.range * Math.sin(o.heading) * cp, -o.range * Math.cos(o.heading) * cp, -o.range * Math.sin(o.pitch));
}

export function formatTMinus(seconds: number): string {
  const sign = seconds < 0 ? "T-" : "T+";
  let s = Math.abs(Math.round(seconds));
  const d = Math.floor(s / 86400);
  s -= d * 86400;
  const h = Math.floor(s / 3600);
  s -= h * 3600;
  const m = Math.floor(s / 60);
  s -= m * 60;
  const hms = `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return d > 0 ? `${sign}${d}d ${hms}` : `${sign}${hms}`;
}

let pinCanvas: HTMLCanvasElement | null = null;
function pinImage(): HTMLCanvasElement {
  if (pinCanvas) return pinCanvas;
  const size = 36;
  const c = document.createElement("canvas");
  c.width = c.height = size;
  const g = c.getContext("2d")!;
  const mid = size / 2;
  const glow = g.createRadialGradient(mid, mid, 0, mid, mid, mid);
  glow.addColorStop(0, "rgba(255,150,70,0.55)");
  glow.addColorStop(1, "rgba(255,150,70,0)");
  g.fillStyle = glow;
  g.fillRect(0, 0, size, size);
  g.translate(mid, mid);
  g.rotate(Math.PI / 4);
  g.fillStyle = "#ff9a4d";
  g.strokeStyle = "#1a0d05";
  g.lineWidth = 2;
  g.fillRect(-5.5, -5.5, 11, 11);
  g.strokeRect(-5.5, -5.5, 11, 11);
  pinCanvas = c;
  return c;
}

let glowCanvas: HTMLCanvasElement | null = null;
function glowImage(): HTMLCanvasElement {
  if (glowCanvas) return glowCanvas;
  const size = 96;
  const c = document.createElement("canvas");
  c.width = c.height = size;
  const g = c.getContext("2d")!;
  const mid = size / 2;
  const grad = g.createRadialGradient(mid, mid, 0, mid, mid, mid);
  grad.addColorStop(0, "rgba(255,250,225,1)");
  grad.addColorStop(0.18, "rgba(255,200,110,0.9)");
  grad.addColorStop(0.45, "rgba(255,120,40,0.35)");
  grad.addColorStop(1, "rgba(255,90,20,0)");
  g.fillStyle = grad;
  g.fillRect(0, 0, size, size);
  glowCanvas = c;
  return c;
}
