onmessage = e => {
  const r = { coi: self.crossOriginIsolated === true, sabGlobal: typeof SharedArrayBuffer };
  try { const v = new Int32Array(e.data.mem.buffer); Atomics.store(v, 0, 42); Atomics.notify(v, 0); r.wrote = true; r.buffer = e.data.mem.buffer.constructor.name; }
  catch (err) { r.error = String(err); }
  postMessage(r);
};
