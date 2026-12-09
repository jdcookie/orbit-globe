import "./styles.css";
import {
  BoundingSphere,
  Entity,
  HeadingPitchRange,
  ScreenSpaceEventHandler,
  ScreenSpaceEventType,
  type Cartesian2,
  type Cartesian3,
} from "cesium";
import type { LaunchSnapshot } from "../shared/types";
import { createViewer } from "./globe";
import { loadCatalog } from "./satellites/catalog";
import { SatelliteLayer, type SatPick } from "./satellites/layer";
import { SatelliteModels, satIndexOf } from "./satellites/models";
import { LaunchLayer, type LaunchView } from "./launches/layer";
import { Card, setStatus, setupLaunchList, setupLayerToggles, setupTimebar } from "./ui";

const viewer = createViewer(document.getElementById("globe")!);
setupTimebar(viewer);
const card = new Card();

let sats: SatelliteLayer | null = null;
let models: SatelliteModels | null = null;
let launches: LaunchLayer | null = null;
let list: ReturnType<typeof setupLaunchList> | null = null;
/** Designator of the launch whose objects are highlighted, if any. */
let highlightedLaunch: string | null = null;

function isSatPick(id: unknown): id is SatPick {
  return typeof id === "object" && id !== null && (id as SatPick).kind === "sat";
}

/** Satellite index for a picked object: a point or a 3D model. */
function pickedSat(id: unknown): number | undefined {
  if (isSatPick(id)) return id.index;
  if (id instanceof Entity) return satIndexOf(id);
  return undefined;
}

function launchForDesignator(designator: string): LaunchView | null {
  return launches?.previous.find((v) => v.launch.designator === designator) ?? null;
}

// ---------------------------------------------------------------------------
// Selection
// ---------------------------------------------------------------------------

function highlightLaunch(view: LaunchView | null) {
  const objects = view && sats ? sats.objectsForLaunch(view.launch.designator) : [];
  highlightedLaunch = objects.length ? view!.launch.designator : null;
  sats?.highlight(objects);
  return objects;
}

function showObjectsInOrbit(indices: number[]) {
  if (!sats) return;
  const points = indices.map((i) => sats!.positionAt(i)).filter((p): p is Cartesian3 => !!p);
  if (!points.length) return;
  launches?.unfocus();
  models?.stopFollowing();
  const sphere = BoundingSphere.fromPoints(points);
  viewer.camera.flyToBoundingSphere(sphere, {
    offset: new HeadingPitchRange(0, -Math.PI / 2, Math.max(sphere.radius * 3, 2_500_000)),
    duration: 2.5,
  });
}

function selectLaunch(view: LaunchView, fly = true) {
  if (!launches) return;
  sats?.select(null);
  models?.setSelected(null);
  models?.stopFollowing();
  list?.markActive(view);
  const objects = view.kind === "previous" ? highlightLaunch(view) : highlightLaunch(null);
  card.showLaunch(
    viewer,
    launches,
    view,
    {
      fly: () => launches!.focus(view),
      replay: () => launches!.focus(view, { replayLeadSeconds: 20 }),
      showObjects: () => showObjectsInOrbit(objects),
      selectObject: (i) => selectSat(i),
    },
    objects.map((index) => ({
      index,
      name: sats!.records[index].omm.OBJECT_NAME,
      cosparId: sats!.records[index].omm.OBJECT_ID,
      category: sats!.records[index].category,
    })),
  );
  if (fly) launches.focus(view);
}

function selectSat(index: number) {
  if (!sats) return;
  launches?.unfocus();
  list?.markActive(null);
  const rec = sats.records[index];
  // Keep a launch's objects highlighted while browsing them; clear it otherwise.
  if (highlightedLaunch && rec.designator !== highlightedLaunch) highlightLaunch(null);
  sats.select(index);
  models?.setSelected(index);
  const launch = launchForDesignator(rec.designator);
  card.showSat(
    viewer,
    sats,
    index,
    {
      follow: () => models?.follow(index),
      launch: launch ? () => selectLaunch(launch, false) : undefined,
    },
    launch ? `${launch.launch.rocket} · ${launch.launch.mission.name ?? launch.launch.name}` : undefined,
  );
}

function clearSelection() {
  card.hide();
  sats?.select(null);
  highlightLaunch(null);
  models?.setSelected(null);
  models?.stopFollowing();
  launches?.unfocus();
  list?.markActive(null);
}
card.onClose = clearSelection;
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") clearSelection();
});

// ---------------------------------------------------------------------------
// Picking
// ---------------------------------------------------------------------------

const handler = new ScreenSpaceEventHandler(viewer.scene.canvas);
handler.setInputAction((e: { position: Cartesian2 }) => {
  const picked = viewer.scene.pick(e.position);
  const id = picked?.id;
  const satIndex = pickedSat(id);
  if (satIndex !== undefined) return selectSat(satIndex);
  if (id instanceof Entity && launches) {
    const view = launches.viewForEntity(id);
    if (view) return selectLaunch(view);
  }
}, ScreenSpaceEventType.LEFT_CLICK);

const tooltip = document.getElementById("tooltip")!;
let lastHover = 0;
handler.setInputAction((e: { endPosition: Cartesian2 }) => {
  const now = performance.now();
  if (now - lastHover < 80) return;
  lastHover = now;
  const picked = viewer.scene.pick(e.endPosition);
  const id = picked?.id;
  let text: string | null = null;
  const satIndex = pickedSat(id);
  if (satIndex !== undefined && sats) {
    text = sats.records[satIndex].omm.OBJECT_NAME;
  } else if (id instanceof Entity && launches) {
    const view = launches.viewForEntity(id);
    if (view) text = `${view.launch.rocket} · ${view.launch.mission.name ?? view.launch.name}`;
  }
  tooltip.hidden = !text;
  viewer.scene.canvas.style.cursor = text ? "pointer" : "";
  if (text) {
    tooltip.textContent = text;
    tooltip.style.left = `${e.endPosition.x}px`;
    tooltip.style.top = `${e.endPosition.y}px`;
  }
}, ScreenSpaceEventType.MOUSE_MOVE);

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------

async function loadLaunches(): Promise<LaunchSnapshot> {
  const res = await fetch("/data/launches.json");
  if (!res.ok) throw new Error(`launches: HTTP ${res.status}`);
  return res.json();
}

const [catalogResult, launchResult] = await Promise.allSettled([loadCatalog(), loadLaunches()]);
const status: string[] = [];

if (catalogResult.status === "fulfilled") {
  sats = new SatelliteLayer(viewer, catalogResult.value);
  models = new SatelliteModels(viewer, sats);
  setupLayerToggles(sats);
  status.push(`${catalogResult.value.length.toLocaleString()} objects tracked`);
} else {
  console.error(catalogResult.reason);
  status.push("satellite data unavailable");
}

if (launchResult.status === "fulfilled") {
  launches = new LaunchLayer(viewer, launchResult.value);
  list = setupLaunchList(viewer, launches, (v) => selectLaunch(v));
  status.push(`${launches.upcoming.length} upcoming launches`);
  if (launchResult.value.source === "dev-mirror") status.push("launch times may lag a few days");
} else {
  console.error(launchResult.reason);
  status.push("launch data unavailable");
}

setStatus(status.join(" · "));

// Handy for poking at the scene from the browser console during development.
if (import.meta.env.DEV) Object.assign(window, { orbit: { viewer, sats, models, launches } });
