// 浏览器 Web Worker 端（网页版对照实测）。
self.onmessage = function (ev) {
  const msg = ev.data || {};
  const buf = msg.buf;
  const step = msg.step || 1;
  let xor = 0;
  if (buf && buf.byteLength) {
    const u32 = new Uint32Array(buf);
    for (let i = 0; i < u32.length; i += step) {
      xor = (xor ^ u32[i]) >>> 0;
    }
  }
  self.postMessage({ id: msg.id, xor: xor, byteLength: buf ? buf.byteLength : 0 });
};
