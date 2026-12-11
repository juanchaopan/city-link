// 微信小游戏 Worker 端（用于实测 wx.createWorker 传类型数组往返耗时）。
worker.onMessage(function (msg) {
  var buf = msg && msg.buf;
  var step = (msg && msg.step) || 1;
  var xor = 0;
  if (buf && buf.byteLength) {
    var u32 = new Uint32Array(buf);
    for (var i = 0; i < u32.length; i += step) {
      xor = (xor ^ u32[i]) >>> 0;
    }
  }
  worker.postMessage({ id: msg.id, xor: xor, byteLength: buf ? buf.byteLength : 0 });
});
