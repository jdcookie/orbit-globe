/// <reference lib="webworker" />
// Propagates every satellite with SGP4 off the main thread and returns
// Earth-fixed (ECEF) positions in metres, ready for Cesium.
import { eciToEcf, gstime, json2satrec, propagate, type OMMJsonObject, type SatRec } from "satellite.js";

export type PropagatorRequest =
  | { type: "init"; omms: OMMJsonObject[] }
  | { type: "propagate"; requestId: number; time: number };

export type PropagatorResponse =
  | { type: "ready"; count: number; failed: number }
  | { type: "positions"; requestId: number; time: number; positions: Float64Array };

let satrecs: (SatRec | null)[] = [];

self.onmessage = (e: MessageEvent<PropagatorRequest>) => {
  const msg = e.data;
  if (msg.type === "init") {
    let failed = 0;
    satrecs = msg.omms.map((omm) => {
      try {
        return json2satrec(omm);
      } catch {
        failed++;
        return null;
      }
    });
    post({ type: "ready", count: satrecs.length, failed });
    return;
  }

  if (msg.type === "propagate") {
    const date = new Date(msg.time);
    const gmst = gstime(date);
    const out = new Float64Array(satrecs.length * 3);
    for (let i = 0; i < satrecs.length; i++) {
      const rec = satrecs[i];
      const pv = rec ? propagate(rec, date) : null;
      const p = pv?.position;
      if (!p || !Number.isFinite(p.x)) {
        out[i * 3] = out[i * 3 + 1] = out[i * 3 + 2] = NaN;
        continue;
      }
      const ecf = eciToEcf(p, gmst);
      out[i * 3] = ecf.x * 1000;
      out[i * 3 + 1] = ecf.y * 1000;
      out[i * 3 + 2] = ecf.z * 1000;
    }
    post({ type: "positions", requestId: msg.requestId, time: msg.time, positions: out }, [out.buffer]);
  }
};

function post(msg: PropagatorResponse, transfer: Transferable[] = []) {
  (self as unknown as DedicatedWorkerGlobalScope).postMessage(msg, transfer);
}
