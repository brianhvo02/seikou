// Runs the decoder over the sample several times and reports pictures a second.
self.onmessage = async (e) => {
  const { variant, threads, rounds } = e.data;
  try {
    const M = await (await import(`./${variant}.mjs`)).default();
    const data = new Uint8Array(await (await fetch('./sample.264')).arrayBuffer());
    const p = M._malloc(data.length + 64);
    M.HEAPU8.set(data, p);
    const wh = M._malloc(8);
    M._bench(p, data.length, threads, wh, wh + 4); // warm-up
    let pictures = 0;
    const t = performance.now();
    for (let i = 0; i < rounds; i++) pictures += M._bench(p, data.length, threads, wh, wh + 4);
    const seconds = (performance.now() - t) / 1000;
    self.postMessage({ ok: true, pictures, seconds, width: M.HEAP32[wh >> 2], height: M.HEAP32[(wh >> 2) + 1] });
  } catch (err) {
    self.postMessage({ ok: false, error: String(err) });
  }
};
