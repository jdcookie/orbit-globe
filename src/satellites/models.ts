import {
  BoundingSphere,
  CallbackPositionProperty,
  CallbackProperty,
  Cartesian3,
  ConstantProperty,
  HeadingPitchRange,
  Matrix3,
  Quaternion,
  ShadowMode,
  type Entity,
  type Viewer,
} from "cesium";
import type { SatelliteLayer } from "./layer";
import type { SatRecord } from "./catalog";

/** Show models for satellites this close to the camera… */
const NEAR_RADIUS_M = 1_500_000;
/** …but at most this many at once. */
const MAX_MODELS = 40;
/** Skip the neighbour search when the camera is further out than this. */
const MAX_CAMERA_HEIGHT_M = 8_000_000;

interface ModelSpec {
  uri: string;
  /** Rough size in metres, used to frame the camera when following. */
  size: number;
  tumble?: boolean;
}

const MODELS: Record<string, ModelSpec> = {
  station: { uri: "/models/sats/station.glb", size: 110 },
  stationT: { uri: "/models/sats/station-t.glb", size: 60 },
  flatPanel: { uri: "/models/sats/flat-panel.glb", size: 12 },
  comsat: { uri: "/models/sats/comsat.glb", size: 18 },
  gnss: { uri: "/models/sats/gnss.glb", size: 18 },
  rocketBody: { uri: "/models/sats/rocket-body.glb", size: 14, tumble: true },
  debris: { uri: "/models/sats/debris.glb", size: 2, tumble: true },
};

export function modelFor(rec: SatRecord): ModelSpec {
  const name = rec.omm.OBJECT_NAME.toUpperCase();
  switch (rec.category) {
    case "station":
      return name.startsWith("CSS") || name.startsWith("TIANGONG") ? MODELS.stationT : MODELS.station;
    case "starlink":
      return MODELS.flatPanel;
    case "constellation":
      return /^(KUIPER|QIANFAN|HULIANWANG|GUOWANG)/.test(name) ? MODELS.flatPanel : MODELS.comsat;
    case "gnss":
      return MODELS.gnss;
    case "rocketbody":
      return MODELS.rocketBody;
    case "debris":
      return MODELS.debris;
    default:
      return MODELS.comsat;
  }
}

/**
 * Swaps satellite points for 3D models near the camera (and always for the
 * selected one), oriented with solar wings across track and the bus facing Earth.
 */
export class SatelliteModels {
  private readonly entities = new Map<number, Entity>();
  private lastScan = 0;
  private selected: number | null = null;

  constructor(
    private readonly viewer: Viewer,
    private readonly sats: SatelliteLayer,
  ) {
    viewer.scene.preRender.addEventListener(() => this.scan());
  }

  setSelected(index: number | null) {
    this.selected = index;
    this.lastScan = 0;
  }

  /** Flies the camera to a satellite and keeps following it. */
  follow(index: number) {
    this.setSelected(index);
    const entity = this.ensure(index, true);
    const spec = modelFor(this.sats.records[index]);
    const pos = this.sats.positionAt(index);
    if (!pos) return;
    const range = spec.size * 3.2 + 20;
    const offset = new HeadingPitchRange(Math.PI * 0.8, -0.75, range);
    // Look down on the satellite from above and behind, so its wings face the camera.
    entity.viewFrom = new ConstantProperty(new Cartesian3(-range * 0.45, -range * 0.5, range * 0.75));
    this.viewer.trackedEntity = undefined;
    // Aim where the satellite will be when the flight ends.
    const duration = 2.5;
    const vel = this.sats.velocityAt(index) ?? Cartesian3.ZERO;
    const lead = duration * (this.viewer.clock.shouldAnimate ? this.viewer.clock.multiplier : 0);
    const target = Cartesian3.add(pos, Cartesian3.multiplyByScalar(vel, lead, new Cartesian3()), new Cartesian3());
    this.viewer.camera.flyToBoundingSphere(new BoundingSphere(target, spec.size / 2), {
      offset,
      duration,
      complete: () => {
        if (this.selected === index) this.viewer.trackedEntity = entity;
      },
    });
  }

  stopFollowing() {
    const tracked = this.viewer.trackedEntity;
    if (tracked && [...this.entities.values()].includes(tracked)) this.viewer.trackedEntity = undefined;
  }

  // -------------------------------------------------------------------------

  private scan() {
    const now = performance.now();
    if (now - this.lastScan < 400) return;
    this.lastScan = now;

    const camera = this.viewer.camera;
    const wanted = new Set<number>();
    if (camera.positionCartographic.height < MAX_CAMERA_HEIGHT_M) {
      for (const i of this.sats.nearest(camera.positionWC, NEAR_RADIUS_M, MAX_MODELS)) wanted.add(i);
    }
    if (this.selected !== null) wanted.add(this.selected);

    for (const [i, entity] of this.entities) {
      if (wanted.has(i)) continue;
      if (this.viewer.trackedEntity === entity) continue;
      this.viewer.entities.remove(entity);
      this.entities.delete(i);
      this.sats.setModeled(i, false);
    }
    for (const i of wanted) this.ensure(i, i === this.selected);
  }

  private ensure(index: number, prominent: boolean): Entity {
    const existing = this.entities.get(index);
    if (existing) {
      existing.model!.minimumPixelSize = new ConstantProperty(prominent ? 56 : 22);
      return existing;
    }
    const rec = this.sats.records[index];
    const spec = modelFor(rec);
    const spin = spec.tumble ? randomAxis(index) : null;

    const entity = this.viewer.entities.add({
      name: rec.omm.OBJECT_NAME,
      position: new CallbackPositionProperty((_, result) => this.sats.positionAt(index, result), false),
      orientation: new CallbackProperty((time, result) => {
        const pos = this.sats.positionAt(index);
        if (!pos) return undefined;
        const q = attitude(pos, this.sats.velocityAt(index), result);
        if (spin && time) {
          const angle = ((time.secondsOfDay * spin.rate) % (Math.PI * 2)) as number;
          Quaternion.multiply(q, Quaternion.fromAxisAngle(spin.axis, angle), q);
        }
        return q;
      }, false),
      model: {
        uri: spec.uri,
        minimumPixelSize: prominent ? 56 : 22,
        maximumScale: 20_000,
        shadows: ShadowMode.DISABLED,
      },
    });
    // Picking the model should behave like picking the point.
    (entity as Entity & { satIndex?: number }).satIndex = index;
    this.entities.set(index, entity);
    this.sats.setModeled(index, true);
    return entity;
  }
}

/** Index of the satellite a picked model entity belongs to, if it is one. */
export function satIndexOf(entity: Entity): number | undefined {
  return (entity as Entity & { satIndex?: number }).satIndex;
}

/** Local frame: x along the velocity, z away from Earth, y completing the right-handed set. */
function attitude(pos: Cartesian3, vel: Cartesian3 | undefined, result?: Quaternion): Quaternion {
  const up = Cartesian3.normalize(pos, new Cartesian3());
  let along = vel ? Cartesian3.clone(vel) : Cartesian3.cross(Cartesian3.UNIT_Z, up, new Cartesian3());
  // Remove any radial part so the bus stays level with the horizon.
  along = Cartesian3.subtract(along, Cartesian3.multiplyByScalar(up, Cartesian3.dot(along, up), new Cartesian3()), along);
  if (Cartesian3.magnitudeSquared(along) < 1e-9) along = Cartesian3.cross(Cartesian3.UNIT_Z, up, along);
  Cartesian3.normalize(along, along);
  const side = Cartesian3.cross(up, along, new Cartesian3());
  const m = new Matrix3(along.x, side.x, up.x, along.y, side.y, up.y, along.z, side.z, up.z);
  return Quaternion.fromRotationMatrix(m, result);
}

function randomAxis(seed: number) {
  const r = (n: number) => {
    const x = Math.sin(seed * 12.9898 + n * 78.233) * 43758.5453;
    return x - Math.floor(x);
  };
  const axis = Cartesian3.normalize(new Cartesian3(r(1) - 0.5, r(2) - 0.5, r(3) - 0.5), new Cartesian3());
  return { axis, rate: 0.05 + r(4) * 0.4 };
}
