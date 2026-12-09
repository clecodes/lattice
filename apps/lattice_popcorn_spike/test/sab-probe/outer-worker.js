// Module worker from a same-origin URL, like Popcorn's worker.mjs. Mirrors PROXY_TO_PTHREAD:
// make shared memory here, then post it to a nested worker and use Atomics across them.
const r = { coi: self.crossOriginIsolated === true, sabGlobal: typeof SharedArrayBuffer };
try {
  const mem = new WebAssembly.Memory({ initial: 1, maximum: 4, shared: true });
  r.memBuffer = mem.buffer.constructor.name;
  const Ctor = mem.buffer.constructor;
  globalThis.SharedArrayBuffer ??= Ctor;
  r.shimmedGlobal = typeof SharedArrayBuffer;
  r.instanceofAfterShim = mem.buffer instanceof SharedArrayBuffer;
  try { r.newSabViaShim = new SharedArrayBuffer(8).byteLength; } catch (e) { r.newSabViaShim = String(e); }
  try { mem.grow(1); r.growOk = mem.buffer.byteLength; } catch (e) { r.growOk = String(e); }
  try { r.textDecodeSabView = new TextDecoder().decode(new Uint8Array(mem.buffer, 0, 4)); } catch (e) { r.textDecodeSabView = String(e); }
  const view = new Int32Array(mem.buffer);
  r.nested = await new Promise(resolve => {
    try {
      const w = new Worker(new URL("./inner-worker.js", import.meta.url), { type: "module" });
      w.onmessage = e => { resolve({ ...e.data, sawWrite: Atomics.load(view, 0) }); w.terminate(); };
      w.onerror = e => resolve({ error: String(e.message ?? e) });
      w.onmessageerror = e => resolve({ error: "messageerror" });
      try { w.postMessage({ mem }); } catch (e) { resolve({ postError: String(e) }); }
      setTimeout(() => resolve({ error: "nested_timeout" }), 3000);
    } catch (e) { resolve({ spawnError: String(e) }); }
  });
} catch (e) { r.error = String(e); }
postMessage(r);
