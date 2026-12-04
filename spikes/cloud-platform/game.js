// Issue #25 小游戏端实测探针（在微信开发者工具或真机体验版打开，用完删除）。
// 覆盖：客户端 API（胶囊、安全区、UpdateManager、本地缓存、单调时钟）、切后台时钟验证、
// 云端全部探针（256 格同步冷/热、256 格地形、请求/回包上限、事务步数、单文档大小、查询条数、直传文件、60s 超时、资源点对照、定时触发器）。

const ENV_ID = 'cloud1-d4g50k8p5a564b091';
const FN_NAME = 'spike25';

const winInfo = typeof wx.getWindowInfo === 'function' ? wx.getWindowInfo() : wx.getSystemInfoSync();
const dpr = winInfo.pixelRatio || 2;
const W = winInfo.windowWidth;
const H = winInfo.windowHeight;

const canvas = wx.createCanvas();
canvas.width = Math.round(W * dpr);
canvas.height = Math.round(H * dpr);
const ctx = canvas.getContext('2d');
ctx.scale(dpr, dpr);

const report = {
  generatedAt: new Date().toISOString(),
  envId: ENV_ID,
  client: {},
  backgroundClock: [],
  cloud: {},
};

const uploadedFileIds = [];
const logs = [];
let scrollY = 0;
let busy = false;

function log(text) {
  const ts = new Date().toTimeString().slice(0, 8);
  const line = `[${ts}] ${text}`;
  console.log(line);
  logs.push(line);
  scrollY = Math.max(0, logs.length * 18 - (logAreaHeight() - 16));
  render();
  try {
    wx.request({
      url: 'http://127.0.0.1:18925/log',
      method: 'POST',
      header: { 'content-type': 'application/json' },
      data: { line },
      timeout: 1500,
    });
  } catch (_e) {
    // 忽略
  }
}

function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} 客户端等待超时 (${ms}ms)`)), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

function errText(err) {
  if (!err) return 'unknown';
  return String(err.errMsg || err.message || err).slice(0, 140);
}

// 底部按钮布局（2 行 × 3 列）
const BUTTON_AREA_H = 112;
const TOP_SAFE = (winInfo.safeArea && winInfo.safeArea.top ? winInfo.safeArea.top : 24) + 38;
const BOTTOM_SAFE = winInfo.safeArea ? Math.max(0, H - winInfo.safeArea.bottom) : 0;

function logAreaHeight() {
  return Math.max(120, H - TOP_SAFE - BUTTON_AREA_H - BOTTOM_SAFE - 12);
}

const buttons = [
  { id: 'runAll', label: '1.全量云端探针', color: '#2563eb' },
  { id: 'syncCold', label: '2.单测同步', color: '#0891b2' },
  { id: 'ticks', label: '3.查定时触发器', color: '#7c3aed' },
  { id: 'bgTest', label: '4.切后台时钟', color: '#d97706' },
  { id: 'copy', label: '5.复制JSON报告', color: '#16a34a' },
  { id: 'cleanup', label: '6.清理云端数据', color: '#dc2626' },
];

function getButtonRects() {
  const pad = 8;
  const cols = 3;
  const rows = 2;
  const btnW = (W - pad * (cols + 1)) / cols;
  const btnH = 44;
  const startY = H - BOTTOM_SAFE - BUTTON_AREA_H + 8;
  return buttons.map((b, idx) => {
    const r = Math.floor(idx / cols);
    const c = idx % cols;
    return {
      ...b,
      x: pad + c * (btnW + pad),
      y: startY + r * (btnH + pad),
      w: btnW,
      h: btnH,
    };
  });
}

function render() {
  ctx.fillStyle = '#0f172a';
  ctx.fillRect(0, 0, W, H);

  // 顶部安全区参考线与标题
  ctx.fillStyle = '#1e293b';
  ctx.fillRect(0, 0, W, TOP_SAFE);
  ctx.fillStyle = '#f8fafc';
  ctx.font = 'bold 14px sans-serif';
  ctx.fillText(`CityLink #25 探针${busy ? '（运行中…）' : ''}`, 12, TOP_SAFE - 12);

  // 日志区（支持触摸上下滑动）
  const areaY = TOP_SAFE + 4;
  const areaH = logAreaHeight();
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, areaY, W, areaH);
  ctx.clip();

  ctx.fillStyle = '#e2e8f0';
  ctx.font = '12px monospace';
  const lineH = 18;
  for (let i = 0; i < logs.length; i++) {
    const y = areaY + 16 + i * lineH - scrollY;
    if (y < areaY - lineH || y > areaY + areaH + lineH) continue;
    ctx.fillText(logs[i], 10, y);
  }
  ctx.restore();

  // 底部按钮
  const rects = getButtonRects();
  for (const r of rects) {
    ctx.fillStyle = busy && r.id !== 'copy' ? '#475569' : r.color;
    ctx.fillRect(r.x, r.y, r.w, r.h);
    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 12px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(r.label, r.x + r.w / 2, r.y + r.h / 2);
  }
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
}

function readMonoClocks() {
  const dateNow = Date.now();
  let perfNow = null;
  try {
    if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
      perfNow = performance.now();
    }
  } catch (_e) {
    perfNow = null;
  }
  let wxPerfNow = null;
  try {
    if (typeof wx.getPerformance === 'function') {
      const p = wx.getPerformance();
      if (p && typeof p.now === 'function') {
        wxPerfNow = p.now();
      }
    }
  } catch (_e) {
    wxPerfNow = null;
  }
  return { dateNow, perfNow, wxPerfNow };
}

// 1) 启动时采集微信客户端环境、胶囊、安全区、UpdateManager、单调时钟单位与本地存储上限
function collectClientInfo() {
  const menuImmediate = (() => {
    try {
      return wx.getMenuButtonBoundingClientRect();
    } catch (err) {
      return { error: errText(err) };
    }
  })();

  const windowInfo = (() => {
    try {
      return typeof wx.getWindowInfo === 'function' ? wx.getWindowInfo() : null;
    } catch (err) {
      return { error: errText(err) };
    }
  })();

  const deviceInfo = (() => {
    try {
      return typeof wx.getDeviceInfo === 'function' ? wx.getDeviceInfo() : null;
    } catch (err) {
      return { error: errText(err) };
    }
  })();

  const appBaseInfo = (() => {
    try {
      return typeof wx.getAppBaseInfo === 'function' ? wx.getAppBaseInfo() : null;
    } catch (err) {
      return { error: errText(err) };
    }
  })();

  const storageInfo = (() => {
    try {
      return wx.getStorageInfoSync();
    } catch (err) {
      return { error: errText(err) };
    }
  })();

  const updateManagerInfo = {
    supported: typeof wx.getUpdateManager === 'function',
    events: [],
  };
  if (updateManagerInfo.supported) {
    try {
      const um = wx.getUpdateManager();
      um.onCheckForUpdate((res) => {
        updateManagerInfo.events.push({ event: 'onCheckForUpdate', hasUpdate: res.hasUpdate, at: Date.now() });
        log(`UpdateManager 检查更新: hasUpdate=${res.hasUpdate}`);
      });
      um.onUpdateReady(() => {
        updateManagerInfo.events.push({ event: 'onUpdateReady', at: Date.now() });
        log('UpdateManager: onUpdateReady 已触发');
      });
      um.onUpdateFailed(() => {
        updateManagerInfo.events.push({ event: 'onUpdateFailed', at: Date.now() });
        log('UpdateManager: onUpdateFailed 已触发');
      });
    } catch (err) {
      updateManagerInfo.error = errText(err);
    }
  }

  report.client = {
    menuButtonImmediate: menuImmediate,
    menuButtonAfter200ms: null,
    windowInfo,
    deviceInfo,
    appBaseInfo,
    storageInfo,
    updateManager: updateManagerInfo,
    monotonicClockProbe: null,
  };

  log(`平台: ${deviceInfo ? `${deviceInfo.platform} ${deviceInfo.system} (${deviceInfo.model})` : 'unknown'}`);
  log(`基础库: ${appBaseInfo ? appBaseInfo.SDKVersion : 'unknown'}, 窗口: ${W}x${H}@${dpr}x`);
  if (menuImmediate && typeof menuImmediate.top === 'number') {
    log(
      `胶囊(即时): top=${menuImmediate.top} left=${menuImmediate.left} w=${menuImmediate.width} h=${menuImmediate.height} bottom=${menuImmediate.bottom}`,
    );
  }
  if (windowInfo && windowInfo.safeArea) {
    const sa = windowInfo.safeArea;
    log(`safeArea: top=${sa.top} bottom=${sa.bottom} left=${sa.left} right=${sa.right} statusBar=${windowInfo.statusBarHeight}`);
  }
  if (storageInfo && typeof storageInfo.limitSize === 'number') {
    log(`本地缓存 Storage limitSize: ${storageInfo.limitSize} KB (${(storageInfo.limitSize / 1024).toFixed(1)} MB)`);
  }

  // 200ms 后重测胶囊（验证是否首次返回全 0）+ 500ms 测单调时钟单位（ms vs us）
  const t0 = readMonoClocks();
  setTimeout(() => {
    try {
      report.client.menuButtonAfter200ms = wx.getMenuButtonBoundingClientRect();
    } catch (err) {
      report.client.menuButtonAfter200ms = { error: errText(err) };
    }
  }, 200);

  setTimeout(() => {
    const t1 = readMonoClocks();
    const dtDate = t1.dateNow - t0.dateNow;
    const dtPerf = t0.perfNow != null && t1.perfNow != null ? Number((t1.perfNow - t0.perfNow).toFixed(3)) : null;
    const dtWxPerf =
      t0.wxPerfNow != null && t1.wxPerfNow != null ? Number((t1.wxPerfNow - t0.wxPerfNow).toFixed(3)) : null;
    const wxPerfUnit =
      dtWxPerf == null ? 'unavailable' : dtWxPerf > dtDate * 100 ? 'microseconds (us)' : 'milliseconds (ms)';
    report.client.monotonicClockProbe = {
      sleepTargetMs: 500,
      dtDateMs: dtDate,
      dtPerformanceNow: dtPerf,
      dtWxPerformanceNow: dtWxPerf,
      inferredWxPerfUnit: wxPerfUnit,
    };
    log(`单调时钟(500ms): Date=${dtDate}ms, perf=${dtPerf}, wxPerf=${dtWxPerf} (${wxPerfUnit})`);
  }, 500);
}

// 2) 切后台时钟验证（wx.onHide / wx.onShow + 1s 心跳计数）
let bgTicker = null;
let bgTickCount = 0;
let hideSnapshot = null;

function setupBackgroundClockListeners() {
  wx.onHide(() => {
    hideSnapshot = {
      atIso: new Date().toISOString(),
      clocks: readMonoClocks(),
      ticksAtHide: bgTickCount,
    };
    console.log('[spike25] onHide snapshot:', JSON.stringify(hideSnapshot));
  });

  wx.onShow(() => {
    if (!hideSnapshot) return;
    const showClocks = readMonoClocks();
    const deltaTicks = bgTickCount - hideSnapshot.ticksAtHide;
    const dtDateMs = showClocks.dateNow - hideSnapshot.clocks.dateNow;
    const dtPerf =
      hideSnapshot.clocks.perfNow != null && showClocks.perfNow != null
        ? Number((showClocks.perfNow - hideSnapshot.clocks.perfNow).toFixed(2))
        : null;
    const dtWxPerf =
      hideSnapshot.clocks.wxPerfNow != null && showClocks.wxPerfNow != null
        ? Number((showClocks.wxPerfNow - hideSnapshot.clocks.wxPerfNow).toFixed(2))
        : null;

    const record = {
      hideIso: hideSnapshot.atIso,
      showIso: new Date().toISOString(),
      dtDateMs,
      dtPerf,
      dtWxPerf,
      ticksDuringHide: deltaTicks,
      tickerActive: Boolean(bgTicker),
    };
    report.backgroundClock.push(record);
    hideSnapshot = null;
    log(`切回前台: Date=${dtDateMs}ms, perf=${dtPerf}, wxPerf=${dtWxPerf}, 后台tick=${deltaTicks}`);
  });
}

function toggleBackgroundTest() {
  if (bgTicker) {
    clearInterval(bgTicker);
    bgTicker = null;
    log('已停止切后台时钟心跳');
    return;
  }
  bgTickCount = 0;
  bgTicker = setInterval(() => {
    bgTickCount += 1;
  }, 1000);
  log('切后台时钟已启动：请把小游戏切到后台(点右上角或回桌面)等 15~20 秒再切回来！');
}

async function callCloud(data, timeoutMs = 35000) {
  const t0 = Date.now();
  const res = await withTimeout(
    wx.cloud.callFunction({ name: FN_NAME, data }),
    timeoutMs,
    `callFunction(${data.action})`,
  );
  return { result: res.result, rttMs: Date.now() - t0 };
}

function postProgress() {
  try {
    wx.request({
      url: 'http://127.0.0.1:18925/progress',
      method: 'POST',
      header: { 'content-type': 'application/json' },
      data: report,
      timeout: 2000,
    });
  } catch (_e) {
    // 忽略
  }
}

// 3) 请求包 & 返回包上限探测（客户端 ↔ 云函数双向阶梯）
async function probePayloadLimits() {
  log('--- 测请求包/返回包上限 ---');
  const reqSizesKB = [64, 128, 256, 512, 900, 1536, 3072, 5500];
  const reqResults = [];
  for (const kb of reqSizesKB) {
    try {
      const payload = 'P'.repeat(kb * 1024);
      const { result, rttMs } = await callCloud({ action: 'payloadEcho', payload });
      reqResults.push({ kb, ok: true, receivedKB: result.receivedKB, rttMs });
      log(`入参 ${kb}KB: OK (${rttMs}ms)`);
    } catch (err) {
      const msg = errText(err);
      reqResults.push({ kb, ok: false, error: msg });
      log(`入参 ${kb}KB: 失败 -> ${msg.slice(0, 70)}`);
      break;
    }
  }

  const resSizesKB = [64, 256, 512, 900, 1536, 3072, 5500];
  const resResults = [];
  for (const kb of resSizesKB) {
    try {
      const { result, rttMs } = await callCloud({ action: 'payloadEcho', replyKB: kb });
      const gotKB = result && typeof result.replyPayload === 'string' ? Number((result.replyPayload.length / 1024).toFixed(1)) : 0;
      resResults.push({ kb, ok: true, gotKB, rttMs });
      log(`回参 ${kb}KB: OK (${rttMs}ms)`);
    } catch (err) {
      const msg = errText(err);
      resResults.push({ kb, ok: false, error: msg });
      log(`回参 ${kb}KB: 失败 -> ${msg.slice(0, 70)}`);
      break;
    }
  }

  report.cloud.payloadLimits = { request: reqResults, response: resResults };
}

// 4) 客户端直传云存储与下载耗时探测（模拟 300KB/600KB 完整存档及 2MB/5MB 大文件）
async function probeDirectStorage() {
  log('--- 测客户端云存储直传与下载 ---');
  const fs = wx.getFileSystemManager();
  const sizesKB = [300, 600, 2048, 5120];
  const results = [];

  for (const kb of sizesKB) {
    const filePath = `${wx.env.USER_DATA_PATH}/spike25_${kb}k.bin`;
    const buf = new ArrayBuffer(kb * 1024);
    const view = new Uint8Array(buf);
    for (let i = 0; i < view.length; i++) view[i] = (i * 131 + 17) & 0xff;
    try {
      fs.writeFileSync(filePath, buf);
      const tUp0 = Date.now();
      const upRes = await withTimeout(
        wx.cloud.uploadFile({
          cloudPath: `spike25/direct/client_${kb}k_${Date.now()}.bin`,
          filePath,
        }),
        25000,
        `uploadFile(${kb}KB)`,
      );
      const uploadMs = Date.now() - tUp0;
      uploadedFileIds.push(upRes.fileID);

      const tDl0 = Date.now();
      const dlRes = await withTimeout(
        wx.cloud.downloadFile({ fileID: upRes.fileID }),
        25000,
        `downloadFile(${kb}KB)`,
      );
      const downloadMs = Date.now() - tDl0;

      results.push({ kb, ok: true, uploadMs, downloadMs, tempFilePath: Boolean(dlRes.tempFilePath) });
      log(`直传 ${kb}KB: 上传 ${uploadMs}ms, 下载 ${downloadMs}ms`);
    } catch (err) {
      const msg = errText(err);
      results.push({ kb, ok: false, error: msg });
      log(`直传 ${kb}KB 失败: ${msg.slice(0, 70)}`);
      break;
    } finally {
      try {
        fs.unlinkSync(filePath);
      } catch (_e) {
        // 忽略清理失败
      }
    }
  }
  report.cloud.directStorage = results;
}

// 5) 客户端侧查询 limit 探测（对照云函数 1000）
async function probeClientQueryLimit() {
  const cdb = wx.cloud.database();
  const out = {};
  try {
    const defRes = await cdb.collection('spike25_query').get();
    out.defaultReturned = defRes.data.length;
  } catch (err) {
    out.defaultError = errText(err);
  }
  try {
    const l100Res = await cdb.collection('spike25_query').limit(100).get();
    out.limit100Returned = l100Res.data.length;
  } catch (err) {
    out.limit100Error = errText(err);
  }
  report.cloud.clientQueryLimit = out;
  log(`客户端查询条数: default=${out.defaultReturned ?? out.defaultError}, limit(100)=${out.limit100Returned ?? out.limit100Error}`);
}

function postReportToLocalReceiver(tag) {
  report.generatedAt = new Date().toISOString();
  report.tag = tag || 'full';
  try {
    wx.request({
      url: 'http://127.0.0.1:18925/report',
      method: 'POST',
      header: { 'content-type': 'application/json' },
      data: report,
      success: () => log(`报告已回传本机 (${report.tag})`),
      fail: () => {
        // 本机未开启接收器时静默忽略（真机预览场景）
      },
    });
  } catch (_err) {
    // 忽略
  }
}

// 6) 一键执行全部云端探针
async function runAllCloudProbes() {
  if (busy) return;
  busy = true;
  render();
  try {
    log('=== 开始全量云端探针 ===');
    const setup = await callCloud({ action: 'setupCollections' });
    report.cloud.setupCollections = setup.result;
    log('集合准备完成');

    const env = await callCloud({ action: 'envInfo' });
    report.cloud.envInfo = { ...env.result, rttMs: env.rttMs };
    log(
      `云函数环境: Node ${env.result.nodeVersion}, 内存=${env.result.scfMemoryMB || env.result.totalMemMB}MB, TZ=${env.result.envTZ || 'default'}(offset ${env.result.tzOffsetMin}m), 冷=${env.result.cold}, RTT=${env.rttMs}ms`,
    );

    // 256 格同步：预置 + 连续 7 次
    log('--- 测 256 格完整同步链路 ---');
    try {
      const seed = await callCloud({ action: 'syncSeed', buildingCount: 10000 });
      report.cloud.syncSeed = seed.result;
      log(`同步种子就绪: 1万栋楼 raw=${seed.result.rawKB}KB, gzip=${seed.result.gzipKB}KB`);

      const syncRuns = [];
      for (let i = 0; i < 7; i++) {
        try {
          const r = await callCloud({ action: 'syncBench' });
          syncRuns.push({ round: i + 1, rttMs: r.rttMs, ...r.result });
          const s = r.result.stagesMs;
          log(
            `同步#${i + 1}: 函内=${r.result.totalMs}ms RTT=${r.rttMs}ms (读${s.dbRead}/下${s.download}/核${s.validateAndGzip}/上${s.upload}/更${s.condUpdate}/删${s.deleteOld}) RSS=${r.result.mem.rss}MB`,
          );
        } catch (err) {
          syncRuns.push({ round: i + 1, ok: false, error: errText(err) });
          log(`同步#${i + 1} 失败: ${errText(err)}`);
        }
      }
      report.cloud.syncBench = syncRuns;
    } catch (err) {
      report.cloud.syncBench = { ok: false, error: errText(err) };
      log(`同步预置失败: ${errText(err)}`);
    }

    // 256 格地形生成（先测 1 块再测 4 块）
    postProgress();
    log('--- 测 256 格地形生成 (1块 & 4块) ---');
    try {
      const terr1 = await callCloud({ action: 'terrainBench', count: 1 });
      report.cloud.terrainBench1 = { ...terr1.result, rttMs: terr1.rttMs };
      log(
        `地形1块: ${terr1.result.p50Ms}ms 桌面倍率=${terr1.result.multiplierVsDesktop}x RSS=${terr1.result.mem.rss}MB`,
      );
    } catch (err) {
      report.cloud.terrainBench1 = { ok: false, error: errText(err) };
      log(`地形1块失败: ${errText(err)}`);
    }
    try {
      const terr = await callCloud({ action: 'terrainBench', count: 4 });
      report.cloud.terrainBench = { ...terr.result, rttMs: terr.rttMs };
      log(
        `地形4块: P50=${terr.result.p50Ms}ms Max=${terr.result.maxMs}ms 总=${terr.result.wallTotalMs}ms 桌面倍率=${terr.result.multiplierVsDesktop}x RSS=${terr.result.mem.rss}MB`,
      );
    } catch (err) {
      report.cloud.terrainBench = { ok: false, error: errText(err) };
      log(`地形4块失败: ${errText(err)}`);
    }

    // 请求包 / 回包上限
    postProgress();
    await probePayloadLimits();
    postProgress();

    // 事务最大步数（分档单次调用，避免单次超时遮蔽结果）
    log('--- 测数据库事务最大步数 ---');
    const txAll = [];
    for (const stepCount of [7, 10, 15, 20, 25, 30]) {
      try {
        const tx = await callCloud({ action: 'txProbe', steps: [stepCount] });
        const item = tx.result.results[0];
        txAll.push(item);
        log(`事务 ${item.steps}步: ${item.ok ? `OK (${item.elapsedMs}ms)` : `失败 -> ${item.error}`}`);
        if (!item.ok) break;
      } catch (err) {
        const msg = errText(err);
        txAll.push({ steps: stepCount, ok: false, error: msg });
        log(`事务 ${stepCount}步调用失败: ${msg}`);
        break;
      }
    }
    report.cloud.txProbe = { ok: true, results: txAll };

    // 单文档大小上限（分档单次调用）
    log('--- 测单文档写入大小上限 ---');
    const docAll = [];
    for (const kb of [128, 512, 1024, 2048, 4096, 6144]) {
      try {
        const docSize = await callCloud({ action: 'docSizeProbe', sizesKB: [kb] });
        const item = docSize.result.results[0];
        docAll.push(item);
        log(`单文档 ${item.kb}KB: ${item.ok ? `OK (${item.elapsedMs}ms)` : `失败 -> ${item.error}`}`);
        if (!item.ok) break;
      } catch (err) {
        const msg = errText(err);
        docAll.push({ kb, ok: false, error: msg });
        log(`单文档 ${kb}KB调用失败: ${msg}`);
        break;
      }
    }
    report.cloud.docSizeProbe = { ok: true, results: docAll };

    // 查询条数上限（云函数 + 客户端）
    log('--- 测查询 limit 上限 ---');
    try {
      const ql = await callCloud({ action: 'queryLimitProbe' });
      report.cloud.queryLimitProbe = ql.result;
      const cf = ql.result.cloudFunctionReturned;
      log(`云函数查询条数: default=${cf.defaultNoLimit}, l20=${cf.limit20}, l100=${cf.limit100}, l1000=${cf.limit1000}`);
    } catch (err) {
      report.cloud.queryLimitProbe = { ok: false, error: errText(err) };
      log(`云函数查询条数失败: ${errText(err)}`);
    }
    await probeClientQueryLimit();

    // 客户端云存储直传
    postProgress();
    await probeDirectStorage();
    postProgress();

    // 60s 超时验证（睡 25s）
    log('--- 测 60s 超时配置 (等待 25 秒…) ---');
    try {
      const to = await callCloud({ action: 'timeoutProbe', sleepMs: 25000 });
      report.cloud.timeoutProbe = { ...to.result, rttMs: to.rttMs };
      log(`超时测试 25s: OK (函内 ${to.result.actualMs}ms, RTT ${to.rttMs}ms)`);
    } catch (err) {
      const msg = errText(err);
      report.cloud.timeoutProbe = { ok: false, error: msg };
      log(`超时测试 25s 失败: ${msg}`);
    }

    // 次日资源点折算对照打点
    log('--- 打点次日资源点对照操作 ---');
    try {
      const cp = await callCloud({ action: 'costProbe' });
      report.cloud.costProbe = cp.result;
      log(`资源点对照已打点: 读50 / 命中写20 / 未命中条件写20 / 内网下载10次(${cp.result.counts.storageInternalDownloadMB}MB)`);
    } catch (err) {
      report.cloud.costProbe = { ok: false, error: errText(err) };
      log(`资源点对照失败: ${errText(err)}`);
    }

    // 顺带拉一次定时触发器记录
    try {
      const ticks = await callCloud({ action: 'readTicks' });
      report.cloud.timerTicks = ticks.result;
      log(`定时触发器记录数: ${ticks.result.count}, 间隔(秒): ${JSON.stringify(ticks.result.intervalsSec)}`);
    } catch (err) {
      report.cloud.timerTicks = { ok: false, error: errText(err) };
      log(`查定时触发器失败: ${errText(err)}`);
    }

    log('=== 全量云端探针完成！点「5.复制JSON报告」贴回即可 ===');
    console.log('=== SPIKE25_REPORT_BEGIN ===');
    console.log(JSON.stringify(report, null, 2));
    console.log('=== SPIKE25_REPORT_END ===');
    await callCloud({ action: 'saveReport', report }).catch(() => {});
    postReportToLocalReceiver('full');
  } catch (err) {
    log(`运行异常: ${errText(err)}`);
    report.error = errText(err);
    postReportToLocalReceiver('error');
  } finally {
    busy = false;
    render();
  }
}

async function runSingleSync() {
  if (busy) return;
  busy = true;
  render();
  try {
    const r = await callCloud({ action: 'syncBench' });
    if (!Array.isArray(report.cloud.singleSyncRuns)) report.cloud.singleSyncRuns = [];
    report.cloud.singleSyncRuns.push({ rttMs: r.rttMs, ...r.result });
    const s = r.result.stagesMs;
    log(
      `单测同步(冷=${r.result.cold}): 函内=${r.result.totalMs}ms RTT=${r.rttMs}ms (读${s.dbRead}/下${s.download}/核${s.validateAndGzip}/上${s.upload}/更${s.condUpdate}/删${s.deleteOld})`,
    );
  } catch (err) {
    log(`单测同步失败: ${errText(err)}`);
  } finally {
    busy = false;
    render();
  }
}

async function runReadTicks() {
  if (busy) return;
  busy = true;
  render();
  try {
    const r = await callCloud({ action: 'readTicks' });
    report.cloud.timerTicks = r.result;
    log(`定时触发器共 ${r.result.count} 条, 间隔(秒): ${JSON.stringify(r.result.intervalsSec)}`);
    const last = r.result.recent[r.result.recent.length - 1];
    if (last) {
      log(`最新一条: eventTime=${last.eventTime} nowIso=${last.nowIso} tzOffset=${last.tzOffsetMin} envTZ=${last.envTZ}`);
    }
  } catch (err) {
    log(`查触发器失败: ${errText(err)}`);
  } finally {
    busy = false;
    render();
  }
}

function copyReport() {
  report.generatedAt = new Date().toISOString();
  const text = JSON.stringify(report, null, 2);
  console.log('=== SPIKE25_REPORT_BEGIN ===');
  console.log(text);
  console.log('=== SPIKE25_REPORT_END ===');
  wx.setClipboardData({
    data: text,
    success: () => log(`已复制完整 JSON 报告 (${text.length} 字符)`),
    fail: (err) => log(`复制失败，请从控制台拷贝: ${errText(err)}`),
  });
}

async function runCleanup() {
  if (busy) return;
  busy = true;
  render();
  try {
    const r = await callCloud({ action: 'cleanup', fileIds: uploadedFileIds });
    uploadedFileIds.length = 0;
    log(`云端清理完成: 删文件 ${r.result.deletedFiles}, 删文档 ${JSON.stringify(r.result.deletedDocs)}`);
  } catch (err) {
    log(`清理失败: ${errText(err)}`);
  } finally {
    busy = false;
    render();
  }
}

// 触摸交互（日志区上下滑动 + 底部按钮点击）
let touchStartY = 0;
let touchStartScrollY = 0;
let moved = false;

wx.onTouchStart((e) => {
  const t = e.touches[0];
  if (!t) return;
  touchStartY = t.clientY;
  touchStartScrollY = scrollY;
  moved = false;
});

wx.onTouchMove((e) => {
  const t = e.touches[0];
  if (!t) return;
  const dy = t.clientY - touchStartY;
  if (Math.abs(dy) > 8) moved = true;
  if (moved) {
    const maxScroll = Math.max(0, logs.length * 18 - (logAreaHeight() - 16));
    scrollY = Math.max(0, Math.min(maxScroll, touchStartScrollY - dy));
    render();
  }
});

wx.onTouchEnd((e) => {
  if (moved) return;
  const t = e.changedTouches[0];
  if (!t) return;
  const x = t.clientX;
  const y = t.clientY;
  for (const r of getButtonRects()) {
    if (x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h) {
      if (r.id === 'runAll') runAllCloudProbes();
      else if (r.id === 'syncCold') runSingleSync();
      else if (r.id === 'ticks') runReadTicks();
      else if (r.id === 'bgTest') toggleBackgroundTest();
      else if (r.id === 'copy') copyReport();
      else if (r.id === 'cleanup') runCleanup();
      return;
    }
  }
});

// 初始化
wx.cloud.init({ env: ENV_ID, traceUser: false });
setupBackgroundClockListeners();
collectClientInfo();
log('就绪：请先点「1.全量云端探针」，或按 SPIKE.md 步骤逐项验证。');
render();

// 开发者工具自动驱动模式：检测本机控制端 http://127.0.0.1:18925/mode
setTimeout(() => {
  try {
    wx.request({
      url: 'http://127.0.0.1:18925/mode',
      method: 'GET',
      timeout: 2000,
      success: async (res) => {
        const mode = res && res.data && res.data.mode;
        if (mode === 'full') {
          await runAllCloudProbes();
        } else if (mode === 'coldSync') {
          await runSingleSync();
          postReportToLocalReceiver('coldSync');
        } else if (mode === 'ticks') {
          await runReadTicks();
          postReportToLocalReceiver('ticks');
        } else if (mode === 'cleanup') {
          await runCleanup();
          postReportToLocalReceiver('cleanup');
        }
      },
      fail: () => {
        // 未启动本机自动驱动端，保持手动按钮模式
      },
    });
  } catch (_err) {
    // 忽略
  }
}, 900);
