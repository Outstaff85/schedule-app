// The scanner's engine (docs/scan-plan.md → S9): the background thread — runs the models and the warp, so the
// camera picture and the frame on the page never wait. A module worker built by Vite (engines.ts starts it
// with new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })); ported from the lab's
// former worker with the same messages: 'load' (now also the surface's base and cache and the ONNX Runtime
// build to load), 'detect' (an S×S bitmap or its RGBA) and 'warp' (with the upright turn); it answers with
// 'status', 'log' and 'reply' (the call's id, or its error). Uses no DOM: it type-checks under the WebWorker
// lib too.
import { S, warpRGBA } from './geometry';
import { cpuSession, detectRGBA, downloadProgress, fetchModel, fetchRuntime, gpuPassed, newGpuPass, openSession, ortVersion, userAgent, errText, type GpuPasses, type Opened, type Want } from './models';
import { loadOrt, type GpuLayout, type Ort, type OrtSession } from './ort';
import type { EngineStatus } from './status';
import type { OrtDir, SurfaceRef } from './surface';
import { uprightRGBA } from './upright';
import type { Quad } from './types';

/** The messages the page sends. */
export type WorkerIn =
  | { type: 'load'; id: number; surface: SurfaceRef; ort: OrtDir; live: string; cap: string | null; want: Want; threads: number; face: boolean; layout: string | null;
      /** each model file's stamp from models.json (models.ts modelStamp): its kept copy is used with no request while it
       *  matches. Unset: they follow in a 'stamps' message (the load is sent before models.json is read, so ONNX
       *  Runtime starts loading at once; only the model files wait for the stamps). */
      stamps?: Record<string, string> | null;
      /** the GPU checks that passed before on this device (models.ts GpuPass, by model): a model whose pass has the
       *  same stamp, ONNX Runtime version and browser skips its check. */
      passes?: GpuPasses | null }
  | { type: 'stamps'; stamps: Record<string, string> | null }
  | { type: 'detect'; id: number; which: 'live' | 'cap'; bitmap?: ImageBitmap; rgba?: ArrayBuffer }
  | { type: 'warp'; id: number; rgba: ArrayBuffer; w: number; h: number; pts: Quad; upright: boolean };

/** The messages the thread sends back. */
export type WorkerOut =
  | { type: 'status'; status: EngineStatus; frac?: number }
  | { type: 'log'; text: string }
  /** Bytes came (ONNX Runtime's .wasm): the thread is no silent one, and there is nothing to show. */
  | { type: 'alive' }
  | { type: 'reply'; id: number; error?: string; [k: string]: unknown };

interface Scope {
  postMessage(m: WorkerOut, transfer?: Transferable[]): void;
  onmessage: ((e: MessageEvent<WorkerIn>) => void) | null;
}
const scope = self as unknown as Scope;

let ort: Ort | null = null, live: OrtSession | null = null, cap: OrtSession | null = null, face: OrtSession | null = null;
// a GPU session whose check was skipped (passed before on this device): its answers are checked (detectRGBA check)
let liveCheck = false, capCheck = false;
const say = (m: WorkerOut, transfer?: Transferable[]) => scope.postMessage(m, transfer || []);
// The S×S canvas a frame's bitmap is drawn on to read its pixels: made once per thread.
let smallCtx: OffscreenCanvasRenderingContext2D | null = null;
const small = (): OffscreenCanvasRenderingContext2D =>
  (smallCtx ||= new OffscreenCanvas(S, S).getContext('2d', { willReadFrequently: true }) as OffscreenCanvasRenderingContext2D);

// The model files' stamps when they follow the load (a 'stamps' message): kept here until the load asks for them.
let stampsGot: Record<string, string> | null | undefined;
let stampsWait: ((v: Record<string, string> | null) => void) | null = null;
const stampsLater = (): Promise<Record<string, string> | null> => (stampsGot !== undefined ? Promise.resolve(stampsGot) : new Promise(r => { stampsWait = r; }));

scope.onmessage = async ({ data: m }) => {
  if (m.type === 'stamps') {
    stampsGot = m.stamps;
    if (stampsWait) { stampsWait(m.stamps); stampsWait = null; }
    return;
  }
  try {
    if (m.type === 'load') {
      const onStatus = (status: EngineStatus, frac?: number) => say({ type: 'status', status, frac }), onLog = (text: string) => say({ type: 'log', text });
      // ONNX Runtime's load at once; beside it the stamps (models.json, read by the page), then the first model's
      // file and the face finder's (0.2 MB) — files only, no session: the sessions still start one after the
      // other, the second model's file is fetched after the first model's session (one heavy model in memory at a time)
      let t0 = performance.now();
      const ortP = loadOrt(m.surface, m.ort, m.threads, m.want !== 'wasm').then(o => {
        onLog('Time: ONNX Runtime (' + m.ort + ') loaded for ' + m.live + ' — ' + Math.round(performance.now() - t0) + ' ms');
        return o;
      });
      ortP.catch(() => {});  // its failure is the load's, below
      // its .wasm too, before the sessions: their 20 s limit counts no download (models.ts fetchRuntime)
      const runtime = fetchRuntime(m.surface, m.ort, m.want !== 'wasm', () => say({ type: 'alive' }), onLog);
      if (m.stamps === undefined) {
        const t1 = performance.now();
        stampsGot = await stampsLater();
        onLog('Time: model stamps from models.json waited for — ' + Math.round(performance.now() - t1) + ' ms');
      } else stampsGot = m.stamps;
      const stamps = stampsGot;
      const stamp = (name: string): string | null => (stamps && stamps[name]) || null;
      const firstBytes = fetchModel(m.surface, m.live, downloadProgress(m.live, onStatus), { stamp: stamp(m.live), said: onLog });
      const faceBytes = m.face ? fetchModel(m.surface, 'yunet.onnx', () => {}, { stamp: stamp('yunet.onnx'), said: onLog }) : null;
      firstBytes.catch(() => {}); if (faceBytes) faceBytes.catch(() => {});  // their failure is the session's, below
      ort = await ortP;
      await runtime;
      // the GPU check skipped for a model whose pass is remembered with the same key; a check that ran and passed
      // now goes back in the reply (the page keeps it)
      const ov = ortVersion(ort, m.ort), ua = userAgent(), passes: GpuPasses = {}, gpu: string[] = [];
      const passed = (name: string) => gpuPassed(m.passes && m.passes[name], stamp(name), ov, ua);
      const noted = (name: string, o: Opened): Opened => {
        if (o.ep === 'webgpu') gpu.push(name);
        const p = newGpuPass(o, stamp(name), ov, ua);
        if (p) passes[name] = p;
        return o;
      };
      const a = noted(m.live, await openSession(ort, m.surface, m.live, m.want, onStatus, onLog, m.layout, { bytes: firstBytes, time: onLog, passed: passed(m.live) }));
      live = a.sess; liveCheck = a.checked === 'skipped';
      const b = m.cap ? noted(m.cap, await openSession(ort, m.surface, m.cap, m.want, onStatus, onLog, m.layout, { stamp: stamp(m.cap), time: onLog, passed: passed(m.cap) })) : a;
      cap = b.sess; capCheck = b.checked === 'skipped';
      if (m.face && faceBytes) {
        onStatus({ key: 'face' }, 1); t0 = performance.now();
        face = await cpuSession(ort, m.surface, 'yunet.onnx', faceBytes);
        onLog('Time: face finder ready — ' + Math.round(performance.now() - t0) + ' ms');
      }
      const layout: GpuLayout | null = a.layout || b.layout;
      say({ type: 'reply', id: m.id, ep: a.ep + (b.ep !== a.ep ? '/' + b.ep : ''), layout, gpu, passes });
    } else if (m.type === 'detect') {
      if (!ort || !live || !cap) throw new Error('the model is not loaded');
      const t = performance.now();
      let rgba: Uint8ClampedArray;
      if (m.bitmap) {  // already S×S: drawn once on this thread's one small canvas (drawn and read at once: never shared)
        const g = small();
        g.clearRect(0, 0, S, S); g.drawImage(m.bitmap, 0, 0); m.bitmap.close(); rgba = g.getImageData(0, 0, S, S).data;
      } else rgba = new Uint8ClampedArray(m.rgba as ArrayBuffer);
      const res = await detectRGBA(ort, m.which === 'cap' ? cap : live, rgba, m.which === 'cap' ? capCheck : liveCheck);
      say({ type: 'reply', id: m.id, res, ms: performance.now() - t });
    } else if (m.type === 'warp') {
      const out = await uprightRGBA(ort, m.upright ? face : null, warpRGBA(new Uint8ClampedArray(m.rgba), m.w, m.h, m.pts));
      say({ type: 'reply', id: m.id, out }, [out.data.buffer as ArrayBuffer]);
    }
  } catch (e) { say({ type: 'reply', id: m.id, error: errText(e) }); }
};
