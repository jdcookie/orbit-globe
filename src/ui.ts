import { JulianDate, type Viewer } from "cesium";
import { CATEGORIES, CATEGORY_ORDER, type Category } from "./satellites/catalog";
import type { SatDetails, SatelliteLayer } from "./satellites/layer";
import { formatTMinus, type LaunchLayer, type LaunchView } from "./launches/layer";

const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector<T>(sel)!;

const esc = (s: string | null | undefined) =>
  (s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const fmtUtc = (d: Date) => d.toISOString().replace("T", " ").slice(0, 19) + " UTC";
const fmtNum = (n: number, digits = 0) => n.toLocaleString("en-US", { maximumFractionDigits: digits, minimumFractionDigits: digits });

// ---------------------------------------------------------------------------
// Time bar
// ---------------------------------------------------------------------------

const SPEEDS: { label: string; value: number }[] = [
  { label: "❚❚", value: 0 },
  { label: "1×", value: 1 },
  { label: "10×", value: 10 },
  { label: "60×", value: 60 },
  { label: "10m/s", value: 600 },
  { label: "1h/s", value: 3600 },
];

export function setupTimebar(viewer: Viewer) {
  const clock = viewer.clock;
  const speeds = $("#speeds");
  const buttons = SPEEDS.map((s) => {
    const b = document.createElement("button");
    b.textContent = s.label;
    b.title = s.value === 0 ? "Pause" : `${s.value}× real time`;
    b.onclick = () => {
      if (s.value === 0) clock.shouldAnimate = false;
      else {
        clock.multiplier = s.value;
        clock.shouldAnimate = true;
      }
      render();
    };
    speeds.append(b);
    return b;
  });

  const liveBtn = $<HTMLButtonElement>("#live-btn");
  liveBtn.onclick = () => {
    clock.currentTime = JulianDate.now();
    clock.multiplier = 1;
    clock.shouldAnimate = true;
    render();
  };

  const timeEl = $("#sim-time");
  const dot = $("#live-dot");
  function render() {
    const sim = JulianDate.toDate(clock.currentTime);
    const live = clock.shouldAnimate && clock.multiplier === 1 && Math.abs(sim.getTime() - Date.now()) < 3000;
    timeEl.textContent = fmtUtc(sim);
    dot.classList.toggle("live", live);
    liveBtn.disabled = live;
    SPEEDS.forEach((s, i) => {
      const on = s.value === 0 ? !clock.shouldAnimate : clock.shouldAnimate && clock.multiplier === s.value;
      buttons[i].setAttribute("aria-pressed", String(on));
    });
  }
  setInterval(render, 250);
  render();
}

// ---------------------------------------------------------------------------
// Layer toggles
// ---------------------------------------------------------------------------

export function setupLayerToggles(sats: SatelliteLayer) {
  const list = $("#layer-list");
  list.innerHTML = "";
  for (const cat of CATEGORY_ORDER) {
    const info = CATEGORIES[cat];
    const li = document.createElement("li");
    li.innerHTML = `<label style="--swatch:${info.color}">
      <input type="checkbox" ${sats.isCategoryVisible(cat) ? "checked" : ""} />
      <span class="name">${esc(info.label)}</span>
      <span class="count">${fmtNum(sats.counts.get(cat) ?? 0)}</span>
    </label>`;
    li.querySelector("input")!.onchange = (e) => sats.setCategoryVisible(cat, (e.target as HTMLInputElement).checked);
    list.append(li);
  }
}

// ---------------------------------------------------------------------------
// Launch list
// ---------------------------------------------------------------------------

export function setupLaunchList(viewer: Viewer, launches: LaunchLayer, onSelect: (v: LaunchView) => void) {
  const list = $("#launch-list");
  const tabs = [...document.querySelectorAll<HTMLButtonElement>(".tabs button")];
  let tab: "upcoming" | "previous" = "upcoming";
  const whenEls = new Map<string, HTMLElement>();

  function render() {
    list.innerHTML = "";
    whenEls.clear();
    const views = tab === "upcoming" ? launches.upcoming : launches.previous;
    for (const v of views) {
      const l = v.launch;
      const li = document.createElement("li");
      li.className = "launch-item";
      li.dataset.id = l.id;
      const status = l.status.abbrev.toLowerCase();
      li.innerHTML = `
        <span class="rocket">${esc(l.rocket)}</span>
        <span class="when"></span>
        <span class="mission"><span class="status ${esc(status)}">${esc(l.status.abbrev)}</span>${esc(l.mission.name ?? l.name)}</span>
        <span class="where">${esc(l.pad.location ?? l.pad.name)}</span>`;
      li.onclick = () => onSelect(v);
      whenEls.set(l.id, li.querySelector(".when")!);
      list.append(li);
    }
    markActive(launches.focused);
    tick();
  }

  function tick() {
    const now = viewer.clock.currentTime;
    const views = tab === "upcoming" ? launches.upcoming : launches.previous;
    for (const v of views) {
      const el = whenEls.get(v.launch.id);
      if (!el) continue;
      const t = JulianDate.secondsDifference(now, v.net);
      el.textContent = tab === "upcoming" || Math.abs(t) < 3600 ? formatTMinus(t) : timeAgo(t);
    }
  }

  tabs.forEach((b) => {
    b.onclick = () => {
      tab = b.dataset.tab as typeof tab;
      tabs.forEach((x) => x.setAttribute("aria-selected", String(x === b)));
      render();
    };
  });

  setInterval(tick, 250);
  render();

  function markActive(v: LaunchView | null) {
    list.querySelectorAll(".launch-item").forEach((el) => {
      el.classList.toggle("active", (el as HTMLElement).dataset.id === v?.launch.id);
    });
  }
  return { markActive };
}

function timeAgo(seconds: number) {
  const h = seconds / 3600;
  if (h < 48) return `${Math.round(h)}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

// ---------------------------------------------------------------------------
// Info card
// ---------------------------------------------------------------------------

export class Card {
  private readonly el = $("#card");
  private timer: number | undefined;
  onClose: () => void = () => {};

  hide() {
    this.el.hidden = true;
    clearInterval(this.timer);
  }

  showLaunch(
    viewer: Viewer,
    launches: LaunchLayer,
    view: LaunchView,
    actions: { fly: () => void; replay: () => void; showObjects: () => void; selectObject: (index: number) => void },
    objects: { index: number; name: string; cosparId: string; category: Category }[] = [],
  ) {
    const l = view.launch;
    const net = new Date(l.net);
    const isUpcoming = view.kind === "upcoming";
    const heroUrl = l.image?.startsWith("https://") ? l.image : null;
    this.el.innerHTML = `
      <button class="close" aria-label="Close">×</button>
      ${heroUrl ? `<div class="hero"></div>` : ""}
      <div class="body" ${heroUrl ? "" : 'style="padding-top:18px"'}>
        <div class="kicker"><span class="status ${esc(l.status.abbrev.toLowerCase())}">${esc(l.status.abbrev)}</span>${esc(l.provider)}</div>
        <h2>${esc(l.mission.name ?? l.name)}</h2>
        <div>${esc(l.rocket)}</div>
        <div class="countdown" data-f="t"></div>
        <dl>
          <dt>NET</dt><dd>${esc(fmtUtc(net))}${l.netPrecision && !["Second", "Minute"].includes(l.netPrecision) ? ` (±${esc(l.netPrecision.toLowerCase())})` : ""}</dd>
          <dt>Pad</dt><dd>${esc(l.pad.name)}</dd>
          <dt>Site</dt><dd>${esc(l.pad.location)}</dd>
          <dt>Target orbit</dt><dd>${esc(l.mission.orbitName ?? "Unknown")}</dd>
          <dt>Phase</dt><dd data-f="phase"></dd>
          <dt>Altitude</dt><dd data-f="alt"></dd>
          <dt>Downrange</dt><dd data-f="range"></dd>
        </dl>
        ${l.mission.description ? `<p>${esc(l.mission.description)}</p>` : ""}
        ${l.failReason ? `<p style="color:var(--bad)">${esc(l.failReason)}</p>` : ""}
        <div class="actions">
          <button class="btn" data-a="fly">Fly to pad</button>
          <button class="btn primary" data-a="replay">${isUpcoming ? "Preview liftoff" : "Replay launch"}</button>
        </div>
        <div class="note">Ascent path is illustrative: ${esc(view.profile.basis)}, heading ${Math.round(view.profile.azimuth)}°.</div>
        ${objectsSection(view, objects)}
      </div>`;
    this.wire({ fly: actions.fly, replay: actions.replay, objects: actions.showObjects });
    this.el.querySelectorAll<HTMLElement>("[data-sat]").forEach((el) => {
      el.onclick = () => actions.selectObject(Number(el.dataset.sat));
    });
    const hero = this.el.querySelector<HTMLElement>(".hero");
    if (hero && heroUrl) hero.style.backgroundImage = `url(${JSON.stringify(heroUrl)})`;

    const f = (k: string) => this.el.querySelector<HTMLElement>(`[data-f="${k}"]`)!;
    const update = () => {
      const tm = launches.telemetry(view, viewer.clock.currentTime);
      f("t").textContent = formatTMinus(tm.tPlus);
      f("phase").textContent = { pad: "On the pad", ignition: "Ignition", ascent: "Powered ascent", orbit: "In orbit" }[tm.phase];
      const flying = tm.phase === "ascent" || tm.phase === "orbit";
      f("alt").textContent = flying ? `${fmtNum(tm.state.altM / 1000, 1)} km` : "—";
      f("range").textContent = flying ? `${fmtNum(tm.state.downrangeKm, 0)} km` : "—";
    };
    update();
    this.start(update);
  }

  showSat(
    viewer: Viewer,
    sats: SatelliteLayer,
    index: number,
    actions: { follow: () => void; launch?: () => void },
    launchLabel?: string,
  ) {
    const details = () => sats.details(index, JulianDate.toDate(viewer.clock.currentTime));
    const d0 = details();
    if (!d0) return this.hide();
    const info = CATEGORIES[d0.category];
    this.el.innerHTML = `
      <button class="close" aria-label="Close">×</button>
      <div class="body" style="padding-top:18px">
        <div class="kicker" style="color:${info.color}">${esc(info.label)}</div>
        <h2>${esc(d0.name)}</h2>
        <dl>
          <dt>NORAD ID</dt><dd>${d0.noradId}</dd>
          <dt>COSPAR ID</dt><dd>${esc(d0.cosparId)}</dd>
          <dt>Altitude</dt><dd data-f="alt"></dd>
          <dt>Speed</dt><dd data-f="speed"></dd>
          <dt>Inclination</dt><dd>${fmtNum(d0.inclination, 2)}°</dd>
          <dt>Period</dt><dd>${fmtNum(d0.periodMin, 1)} min</dd>
        </dl>
        ${launchLabel ? `<button class="from-launch" data-a="launch"><span>Launched on</span>${esc(launchLabel)} →</button>` : ""}
        <div class="actions"><button class="btn primary" data-a="follow">Follow up close</button></div>
      </div>`;
    this.wire({ follow: actions.follow, launch: actions.launch ?? (() => {}) });
    const update = () => {
      const d: SatDetails | null = details();
      if (!d) return;
      this.el.querySelector('[data-f="alt"]')!.textContent = `${fmtNum(d.altitudeKm, 0)} km`;
      this.el.querySelector('[data-f="speed"]')!.textContent = `${fmtNum(d.speedKms, 2)} km/s`;
    };
    update();
    this.start(update);
  }

  private wire(actions: Record<string, () => void>) {
    this.el.querySelector<HTMLButtonElement>(".close")!.onclick = () => {
      this.hide();
      this.onClose();
    };
    this.el.querySelectorAll<HTMLButtonElement>("[data-a]").forEach((b) => {
      b.onclick = () => actions[b.dataset.a!]?.();
    });
  }

  private start(update: () => void) {
    clearInterval(this.timer);
    this.el.hidden = false;
    this.timer = window.setInterval(update, 250);
  }
}

function objectsSection(view: LaunchView, objects: { index: number; name: string; cosparId: string; category: Category }[]) {
  if (view.kind !== "previous") return "";
  if (!objects.length) {
    const why = view.launch.designator
      ? `Nothing from ${esc(view.launch.designator)} in the catalogue yet.`
      : "No international designator, so nothing reached a tracked orbit.";
    return `<div class="objects"><div class="panel-title">In orbit now</div><p class="note">${why}</p></div>`;
  }
  const rows = objects
    .map((o) => {
      const c = CATEGORIES[o.category];
      return `<li data-sat="${o.index}"><span class="dot" style="background:${c.color}"></span><span class="obj-name">${esc(o.name)}</span><span class="obj-id">${esc(o.cosparId)}</span></li>`;
    })
    .join("");
  return `<div class="objects">
      <div class="objects-head"><div class="panel-title">In orbit now · ${objects.length}</div><button class="link" data-a="objects">Show on globe</button></div>
      <ul>${rows}</ul>
    </div>`;
}

export function setStatus(text: string) {
  $("#status").textContent = text;
}

export function categoryLabel(c: Category) {
  return CATEGORIES[c].label;
}
