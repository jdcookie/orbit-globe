import {
  Cartesian2,
  Cartesian3,
  Color,
  JulianDate,
  LabelCollection,
  LabelStyle,
  Material,
  NearFarScalar,
  PointPrimitiveCollection,
  PolylineCollection,
  type Label,
  type PointPrimitive,
  type Polyline,
  type Viewer,
} from "cesium";
import { eciToEcf, eciToGeodetic, gstime, json2satrec, propagate, type SatRec } from "satellite.js";
import { CATEGORIES, type Category, type SatRecord } from "./catalog";
import type { PropagatorRequest, PropagatorResponse } from "./propagator.worker";

interface Snapshot {
  time: number;
  positions: Float64Array;
}

export interface SatPick {
  kind: "sat";
  index: number;
}

export interface SatDetails {
  name: string;
  noradId: number;
  cosparId: string;
  category: Category;
  altitudeKm: number;
  speedKms: number;
  inclination: number;
  periodMin: number;
}

const HIGHLIGHT = Color.fromCssColorString("#ff9a4d");

/**
 * Draws every satellite as a point. Positions come from a Web Worker running SGP4;
 * the main thread interpolates between the two most recent snapshots each frame.
 */
export class SatelliteLayer {
  readonly counts = new Map<Category, number>();
  private readonly points: PointPrimitiveCollection;
  private readonly prims: PointPrimitive[] = [];
  private readonly worker: Worker;
  private readonly hidden = new Set<Category>();
  /** Satellites currently drawn as 3D models; their points are hidden. */
  private readonly modeled = new Set<number>();
  private readonly byDesignator = new Map<string, number[]>();
  private prev: Snapshot | null = null;
  private next: Snapshot | null = null;
  private lerp = 1;
  private nextRequestId = 0;
  /** Id of the request in flight, or null. */
  private awaiting: number | null = null;
  private pendingSince = 0;
  private latencyMs = 150;
  private ready = false;
  private selected: number | null = null;
  private selectedSatrec: SatRec | null = null;
  private orbitLines: PolylineCollection;
  private orbitLine: Polyline | null = null;
  private orbitComputedAt = 0;
  private highlighted = new Set<number>();
  private readonly labels: LabelCollection;
  private readonly labelFor = new Map<number, Label>();
  private readonly scratch = new Cartesian3();

  constructor(
    private readonly viewer: Viewer,
    readonly records: SatRecord[],
  ) {
    this.points = viewer.scene.primitives.add(new PointPrimitiveCollection({ blendOption: 2 /* translucent */ }));
    this.orbitLines = viewer.scene.primitives.add(new PolylineCollection());
    this.labels = viewer.scene.primitives.add(new LabelCollection());

    records.forEach((rec, index) => {
      this.counts.set(rec.category, (this.counts.get(rec.category) ?? 0) + 1);
      this.prims.push(
        this.points.add({
          show: false,
          position: Cartesian3.ZERO,
          scaleByDistance: new NearFarScalar(2e6, 1.6, 6e7, 0.7),
          id: { kind: "sat", index } satisfies SatPick,
        }),
      );
      this.restyle(index);
      if (rec.designator) {
        const list = this.byDesignator.get(rec.designator) ?? [];
        list.push(index);
        this.byDesignator.set(rec.designator, list);
      }
    });

    this.worker = new Worker(new URL("./propagator.worker.ts", import.meta.url), { type: "module" });
    this.worker.onmessage = (e: MessageEvent<PropagatorResponse>) => this.onWorkerMessage(e.data);
    this.send({ type: "init", omms: records.map((r) => r.omm) });

    viewer.scene.preRender.addEventListener(() => this.update());
  }

  setCategoryVisible(category: Category, visible: boolean) {
    if (visible) this.hidden.delete(category);
    else this.hidden.add(category);
  }

  isCategoryVisible(category: Category) {
    return !this.hidden.has(category);
  }

  isVisible(index: number) {
    return !this.hidden.has(this.records[index].category) || this.highlighted.has(index) || index === this.selected;
  }

  /** Objects catalogued from one launch, e.g. "2026-276", in designator order. */
  objectsForLaunch(designator: string | null): number[] {
    if (!designator) return [];
    const list = this.byDesignator.get(designator) ?? [];
    return [...list].sort((a, b) => this.records[a].omm.OBJECT_ID.localeCompare(this.records[b].omm.OBJECT_ID));
  }

  select(index: number | null) {
    const previous = this.selected;
    this.selected = index;
    if (previous !== null) this.restyle(previous);
    this.selectedSatrec = null;
    if (this.orbitLine) {
      this.orbitLines.remove(this.orbitLine);
      this.orbitLine = null;
    }
    if (index === null) return;
    this.restyle(index);
    this.selectedSatrec = json2satrec(this.records[index].omm);
    this.orbitComputedAt = 0;
  }

  /** Paints a set of objects (one launch's payloads) in the launch colour, with name labels. */
  highlight(indices: number[]) {
    const previous = this.highlighted;
    this.highlighted = new Set(indices);
    for (const i of previous) this.restyle(i);
    this.labels.removeAll();
    this.labelFor.clear();
    for (const i of indices) {
      this.restyle(i);
      this.labelFor.set(
        i,
        this.labels.add({
          position: Cartesian3.ZERO,
          text: this.records[i].omm.OBJECT_NAME,
          font: "500 11px ui-monospace, SFMono-Regular, Menlo, monospace",
          fillColor: Color.fromCssColorString("#ffd8b5"),
          outlineColor: Color.BLACK.withAlpha(0.85),
          outlineWidth: 3,
          style: LabelStyle.FILL_AND_OUTLINE,
          pixelOffset: new Cartesian2(10, 0),
          horizontalOrigin: 1, // LEFT
          translucencyByDistance: new NearFarScalar(5e6, 1, 3e7, 0),
          show: false,
        }),
      );
    }
  }

  setModeled(index: number, modeled: boolean) {
    if (modeled) this.modeled.add(index);
    else this.modeled.delete(index);
  }

  details(index: number, time: Date): SatDetails | null {
    const rec = this.records[index];
    const satrec = index === this.selected && this.selectedSatrec ? this.selectedSatrec : json2satrec(rec.omm);
    const pv = propagate(satrec, time);
    if (!pv) return null;
    const geo = eciToGeodetic(pv.position, gstime(time));
    const v = pv.velocity;
    return {
      name: rec.omm.OBJECT_NAME,
      noradId: Number(rec.omm.NORAD_CAT_ID),
      cosparId: rec.omm.OBJECT_ID,
      category: rec.category,
      altitudeKm: geo.height,
      speedKms: Math.hypot(v.x, v.y, v.z),
      inclination: Number(rec.omm.INCLINATION),
      periodMin: 1440 / Number(rec.omm.MEAN_MOTION),
    };
  }

  /** Interpolated Earth-fixed position for this frame, or undefined if unknown. */
  positionAt(index: number, result = new Cartesian3()): Cartesian3 | undefined {
    if (!this.next) return undefined;
    const pa = this.prev!.positions;
    const pb = this.next.positions;
    const k = index * 3;
    if (Number.isNaN(pb[k])) return undefined;
    if (Number.isNaN(pa[k])) return Cartesian3.fromElements(pb[k], pb[k + 1], pb[k + 2], result);
    const f = this.lerp;
    return Cartesian3.fromElements(
      pa[k] + (pb[k] - pa[k]) * f,
      pa[k + 1] + (pb[k + 1] - pa[k + 1]) * f,
      pa[k + 2] + (pb[k + 2] - pa[k + 2]) * f,
      result,
    );
  }

  /** Earth-fixed velocity in m/s between the two snapshots, or undefined. */
  velocityAt(index: number, result = new Cartesian3()): Cartesian3 | undefined {
    if (!this.next || !this.prev || this.next.time === this.prev.time) return undefined;
    const pa = this.prev.positions;
    const pb = this.next.positions;
    const k = index * 3;
    if (Number.isNaN(pa[k]) || Number.isNaN(pb[k])) return undefined;
    const dt = (this.next.time - this.prev.time) / 1000;
    return Cartesian3.fromElements((pb[k] - pa[k]) / dt, (pb[k + 1] - pa[k + 1]) / dt, (pb[k + 2] - pa[k + 2]) / dt, result);
  }

  /** Up to `max` visible satellites within `radius` metres of `point`, nearest first. */
  nearest(point: Cartesian3, radius: number, max: number): number[] {
    if (!this.next) return [];
    const pb = this.next.positions;
    const r2 = radius * radius;
    const hits: [number, number][] = [];
    for (let i = 0; i < this.records.length; i++) {
      const k = i * 3;
      const dx = pb[k] - point.x;
      const dy = pb[k + 1] - point.y;
      const dz = pb[k + 2] - point.z;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 < r2 && this.isVisible(i)) hits.push([d2, i]);
    }
    hits.sort((a, b) => a[0] - b[0]);
    return hits.slice(0, max).map((h) => h[1]);
  }

  // -------------------------------------------------------------------------

  private restyle(index: number) {
    const p = this.prims[index];
    const rec = this.records[index];
    const info = CATEGORIES[rec.category];
    const lit = this.highlighted.has(index);
    const color = lit ? HIGHLIGHT : Color.fromCssColorString(info.color);
    p.color = color.withAlpha(rec.category === "station" || lit ? 1 : 0.85);
    p.pixelSize = index === this.selected ? Math.max(8, info.pixelSize * 3) : lit ? 6 : info.pixelSize;
    p.outlineColor = Color.WHITE;
    p.outlineWidth = index === this.selected ? 2 : 0;
  }

  private send(msg: PropagatorRequest, transfer: Transferable[] = []) {
    this.worker.postMessage(msg, transfer);
  }

  private simTimeMs(): number {
    return JulianDate.toDate(this.viewer.clock.currentTime).getTime();
  }

  /** Sim-time gap between snapshots: ~1 s at normal speed, wider when fast-forwarding. */
  private stepMs(): number {
    const mult = this.viewer.clock.shouldAnimate ? Math.abs(this.viewer.clock.multiplier) : 0;
    return Math.max(1000, mult * Math.max(this.latencyMs, 50) * 2);
  }

  private request(time: number) {
    this.awaiting = ++this.nextRequestId;
    this.pendingSince = performance.now();
    this.send({ type: "propagate", requestId: this.awaiting, time });
  }

  private onWorkerMessage(msg: PropagatorResponse) {
    if (msg.type === "ready") {
      this.ready = true;
      console.info(`propagator ready: ${msg.count} satellites (${msg.failed} failed to parse)`);
      this.request(this.simTimeMs());
      return;
    }
    if (msg.requestId !== this.awaiting) return; // superseded by a time jump
    this.awaiting = null;
    this.latencyMs = this.latencyMs * 0.7 + (performance.now() - this.pendingSince) * 0.3;
    this.prev = this.next ?? { time: msg.time, positions: msg.positions };
    this.next = { time: msg.time, positions: msg.positions };
  }

  private update() {
    if (!this.ready) return;
    const now = this.simTimeMs();
    const step = this.stepMs();
    // Clock jumped (replay, "back to live"): drop the old snapshots and start over.
    if (this.next && (now < this.prev!.time - 2000 || now > this.next.time + step * 4)) {
      this.prev = this.next = null;
      this.request(now); // also makes any in-flight answer stale
      return;
    }
    if (!this.next) return;
    if (this.awaiting === null && this.next.time - now < step) {
      this.request(Math.max(this.next.time, now) + step);
    }

    const span = this.next.time - this.prev!.time;
    this.lerp = span > 0 ? Math.min(Math.max((now - this.prev!.time) / span, 0), 1) : 1;
    const s = this.scratch;
    for (let i = 0; i < this.prims.length; i++) {
      const prim = this.prims[i];
      const pos = this.modeled.has(i) || !this.isVisible(i) ? undefined : this.positionAt(i, s);
      if (!pos) {
        if (prim.show) prim.show = false;
        continue;
      }
      prim.position = pos;
      if (!prim.show) prim.show = true;
    }

    for (const [i, label] of this.labelFor) {
      const pos = this.modeled.has(i) ? undefined : this.positionAt(i, s);
      label.show = pos !== undefined;
      if (pos) label.position = pos;
    }

    this.updateOrbitLine(now);
  }

  /** Draws one full orbit of the selected satellite, frozen in the current Earth-fixed frame. */
  private updateOrbitLine(now: number) {
    if (this.selected === null || !this.selectedSatrec) return;
    if (Math.abs(now - this.orbitComputedAt) < 5000 && this.orbitLine) return;
    this.orbitComputedAt = now;
    const satrec = this.selectedSatrec;
    const periodMs = (1440 / Number(this.records[this.selected].omm.MEAN_MOTION)) * 60_000;
    const gmst = gstime(new Date(now));
    const positions: Cartesian3[] = [];
    const samples = 240;
    for (let i = 0; i <= samples; i++) {
      const pv = propagate(satrec, new Date(now + (periodMs * i) / samples));
      if (!pv) continue;
      const ecf = eciToEcf(pv.position, gmst);
      positions.push(new Cartesian3(ecf.x * 1000, ecf.y * 1000, ecf.z * 1000));
    }
    if (!this.orbitLine) {
      const color = Color.fromCssColorString(CATEGORIES[this.records[this.selected].category].color);
      this.orbitLine = this.orbitLines.add({
        positions,
        width: 1.5,
        material: Material.fromType("Color", { color: color.withAlpha(0.8) }),
      });
    } else {
      this.orbitLine.positions = positions;
    }
  }
}
