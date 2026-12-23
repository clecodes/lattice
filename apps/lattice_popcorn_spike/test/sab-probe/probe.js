// Throwaway SharedArrayBuffer probe for the Tauri macOS webview (Popcorn 1.0 re-probe, 2026-10-28).
const collector = new URL(location.href).searchParams.get("collector");
const workerProbe = () => new Promise(resolve => {
  try {
    const url = URL.createObjectURL(new Blob(["let m; try { m = new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true }); } catch (e) { m = String(e); } postMessage({ sab: typeof SharedArrayBuffer, coi: self.crossOriginIsolated === true, atomicsWait: typeof Atomics === 'object' && typeof Atomics.wait, sharedWasmMemory: typeof m === 'string' ? m : (m.buffer.constructor.name) })"], { type: "text/javascript" }));
    const w = new Worker(url); w.onmessage = e => { resolve(e.data); w.terminate(); }; w.onerror = e => resolve({ error: String(e.message) });
    setTimeout(() => resolve({ error: "probe_timeout" }), 3000);
  } catch (error) { resolve({ error: String(error?.message ?? error) }); }
});
const moduleWorkerProbe = () => new Promise(resolve => {
  try { const w = new Worker(new URL("./outer-worker.js", import.meta.url), { type: "module" });
    w.onmessage = e => { resolve(e.data); w.terminate(); }; w.onerror = e => resolve({ error: String(e.message ?? e) });
    setTimeout(() => resolve({ error: "module_worker_timeout" }), 8000);
  } catch (error) { resolve({ spawnError: String(error) }); }
});
let sharedWasmMemory;
try { sharedWasmMemory = new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true }).buffer.constructor.name; } catch (e) { sharedWasmMemory = String(e); }
const report = { userAgent: navigator.userAgent, crossOriginIsolated: globalThis.crossOriginIsolated === true,
  sharedArrayBuffer: typeof SharedArrayBuffer, atomics: typeof Atomics, sharedWasmMemory, worker: await workerProbe(), moduleWorker: await moduleWorkerProbe() };
document.querySelector("#out").textContent = JSON.stringify(report, null, 2);
if (collector) await fetch(`${collector}/result`, { method: "POST", body: JSON.stringify(report) }).catch(() => {});
