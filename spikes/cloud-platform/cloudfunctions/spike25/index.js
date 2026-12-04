'use strict';

// Issue #25 微信云开发与平台限制实测探针（运行在 cloud1-d4g50k8p5a564b091，用完删除）。
// 覆盖：256 格完整同步链路（冷/热）、256 格地形生成、请求/响应包上限、事务步数上限、
// 单文档写入上限、查询 limit 上限、60s 超时、每分钟定时触发器与时区、HTTP 回调冷启动、次日资源点对照。

const os = require('node:os');
const zlib = require('node:zlib');
const { performance } = require('node:perf_hooks');
const cloud = require('wx-server-sdk');
const terrain = require('./terrain-bundle.cjs');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

const db = cloud.database();
const COL_PROBE = 'spike25_probe';
const COL_TICKS = 'spike25_ticks';
const COL_QUERY = 'spike25_query';
const CITY_DOC_ID = 'sync_bench_city';
const INBOX_DOC_ID = 'sync_bench_inbox';

let coldStart = true;

function memMB() {
  const m = process.memoryUsage();
  return {
    rss: Number((m.rss / 1024 / 1024).toFixed(1)),
    heapUsed: Number((m.heapUsed / 1024 / 1024).toFixed(1)),
    heapTotal: Number((m.heapTotal / 1024 / 1024).toFixed(1)),
    external: Number((m.external / 1024 / 1024).toFixed(1)),
  };
}

function errSummary(err) {
  if (!err) return 'unknown error';
  const code = err.errCode ?? err.code ?? '';
  const msg = err.errMsg ?? err.message ?? String(err);
  return code !== '' ? `[${code}] ${String(msg).slice(0, 200)}` : String(msg).slice(0, 220);
}

async function ensureCollection(name) {
  try {
    await db.createCollection(name);
    return { name, created: true };
  } catch (err) {
    const msg = errSummary(err);
    if (msg.includes('exist') || msg.includes('已经存在') || msg.includes('-501001')) {
      return { name, created: false, existed: true };
    }
    return { name, created: false, error: msg };
  }
}

// 生成逼真的 256×256 满城（约 1 万栋楼）已核数据 Buffer，使 gzip 体积落在 145–165 KB。
function buildVerifiedPayload(buildingCount, seed) {
  let s = seed | 0;
  const nextU32 = () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return s >>> 0;
  };
  // 每栋楼 24 字节紧凑二进制：id(4) + xy(4) + kindZoneStar(4) + popJobs(4) + supplyDemand(4) + flags(4)
  // 10,000 栋楼约 240 KB 原始高熵整数，gzip 后约 150 KB（与 data-model 第 15 节口径一致）
  const buf = Buffer.allocUnsafe(16 + buildingCount * 24);
  buf.writeUInt32LE(1, 0); // schema_version
  buf.writeUInt32LE(buildingCount, 4);
  buf.writeUInt32LE(seed >>> 0, 8);
  buf.writeUInt32LE(0, 12);

  let offset = 16;
  for (let i = 0; i < buildingCount; i++) {
    const r1 = nextU32();
    const r2 = nextU32();
    const r3 = nextU32();
    const r4 = nextU32();
    buf.writeUInt32LE(i + 1, offset);
    buf.writeUInt32LE(((r1 & 0xff) << 8) | ((r1 >>> 8) & 0xff), offset + 4);
    buf.writeUInt32LE(r2 & 0x0fffffff, offset + 8);
    buf.writeUInt32LE(r3, offset + 12);
    buf.writeUInt32LE(r4, offset + 16);
    buf.writeUInt32LE((r1 ^ r3) >>> 0, offset + 20);
    offset += 24;
  }
  return buf;
}

// 模拟 256×256 满城一次同步的轻量核对计算：遍历全部 1 万栋楼统计人口/岗位/税收上限并应用 200 条增量变更。
function validateAndMutateVerified(rawBuf, syncSeq) {
  const count = rawBuf.readUInt32LE(4);
  let popSum = 0;
  let jobSum = 0;
  let taxCap = 0;
  let checksum = 0;

  for (let i = 0; i < count; i++) {
    const off = 16 + i * 24;
    const popJobs = rawBuf.readUInt32LE(off + 12);
    const supplyDemand = rawBuf.readUInt32LE(off + 16);
    const pop = popJobs & 0xffff;
    const jobs = popJobs >>> 16;
    popSum += pop;
    jobSum += jobs;
    taxCap += (pop * 3 + jobs * 2) | 0;
    checksum = (checksum + Math.imul(supplyDemand ^ syncSeq, 2654435761)) | 0;
  }

  // 模拟应用 200 条操作增量
  const mutateCount = Math.min(200, count);
  for (let i = 0; i < mutateCount; i++) {
    const idx = ((syncSeq * 197 + i * 37) % count) | 0;
    const off = 16 + idx * 24;
    const prev = rawBuf.readUInt32LE(off + 20);
    rawBuf.writeUInt32LE((prev + syncSeq + 1) >>> 0, off + 20);
  }
  rawBuf.writeUInt32LE(syncSeq >>> 0, 12);

  return { count, popSum, jobSum, taxCap, checksum: checksum >>> 0 };
}

async function handleTimer(event, isCold) {
  await ensureCollection(COL_TICKS);
  const now = new Date();
  const doc = {
    triggerName: event.TriggerName || 'unknown',
    eventType: event.Type || 'Timer',
    eventTime: event.Time || null,
    message: event.Message || null,
    nowMs: now.getTime(),
    nowIso: now.toISOString(),
    tzOffsetMin: now.getTimezoneOffset(),
    envTZ: process.env.TZ || null,
    cold: isCold,
    mem: memMB(),
  };
  await db.collection(COL_TICKS).add({ data: doc });
  return { ok: true, kind: 'timer', doc };
}

async function handleHttp(event, isCold, tStart) {
  const query = event.queryStringParameters || {};
  // 模拟微信激励视频服务端回调 GET echostr 验签握手
  if (event.httpMethod === 'GET' && typeof query.echostr === 'string') {
    return {
      isBase64Encoded: false,
      statusCode: 200,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
      body: query.echostr,
    };
  }
  const elapsedMs = Number((performance.now() - tStart).toFixed(2));
  return {
    isBase64Encoded: false,
    statusCode: 200,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({
      ok: true,
      is_valid: true,
      cold: isCold,
      elapsedMs,
      method: event.httpMethod,
      path: event.path || '/',
      nowIso: new Date().toISOString(),
      mem: memMB(),
    }),
  };
}

async function actionSetupCollections() {
  const results = [];
  for (const name of [COL_PROBE, COL_TICKS, COL_QUERY]) {
    results.push(await ensureCollection(name));
  }
  return { ok: true, results };
}

async function actionEnvInfo(isCold) {
  const ctx = cloud.getWXContext();
  const cpus = os.cpus() || [];
  return {
    ok: true,
    cold: isCold,
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    cpuCount: cpus.length,
    cpuModel: cpus[0] ? cpus[0].model : 'unknown',
    totalMemMB: Number((os.totalmem() / 1024 / 1024).toFixed(1)),
    scfMemoryMB: process.env.SCF_MEMORY || process.env.TENCENTCLOUD_MEMORY || null,
    runEnv: process.env.TENCENTCLOUD_RUNENV || null,
    envTZ: process.env.TZ || null,
    tzOffsetMin: new Date().getTimezoneOffset(),
    nowIso: new Date().toISOString(),
    mem: memMB(),
    wxContext: {
      hasOpenId: Boolean(ctx.OPENID),
      openIdLen: ctx.OPENID ? ctx.OPENID.length : 0,
      hasAppId: Boolean(ctx.APPID),
      env: ctx.ENV || null,
    },
  };
}

// 预置 256 格同步探针所需的 city、city_inbox 和云存储已核数据文件（~150KB gzip）
async function actionSyncSeed(event) {
  const buildingCount = Number(event.buildingCount || 10000);
  const raw = buildVerifiedPayload(buildingCount, 20261203);
  const gz = zlib.gzipSync(raw, { level: 6 });
  const cloudPath = `spike25/verified/city_bench_0_${Date.now()}.gz`;
  const uploadRes = await cloud.uploadFile({ cloudPath, fileContent: gz });

  await db.collection(COL_PROBE).doc(CITY_DOC_ID).set({
    data: {
      sync_seq: 0,
      verified_file_id: uploadRes.fileID,
      building_count: buildingCount,
      updated_at: Date.now(),
    },
  });
  await db.collection(COL_PROBE).doc(INBOX_DOC_ID).set({
    data: {
      mail_version: 1,
      ports_version: 1,
      toll_pending: 0,
      updated_at: Date.now(),
    },
  });

  return {
    ok: true,
    buildingCount,
    rawKB: Number((raw.length / 1024).toFixed(2)),
    gzipKB: Number((gz.length / 1024).toFixed(2)),
    fileID: uploadRes.fileID,
    mem: memMB(),
  };
}

// 执行一次完整的 256 格同步链路：读 city+inbox → 下载已核 → 解压核对重压 → 上传新已核 → 条件更新 city → 删旧已核
async function actionSyncBench(isCold) {
  const t0 = performance.now();

  const tDbRead0 = performance.now();
  const [cityRes, inboxRes] = await Promise.all([
    db.collection(COL_PROBE).doc(CITY_DOC_ID).get(),
    db.collection(COL_PROBE).doc(INBOX_DOC_ID).get(),
  ]);
  const dbReadMs = performance.now() - tDbRead0;

  const city = cityRes.data;
  const curSeq = city.sync_seq;
  const nextSeq = curSeq + 1;
  const oldFileId = city.verified_file_id;

  const tDl0 = performance.now();
  const dlRes = await cloud.downloadFile({ fileID: oldFileId });
  const downloadMs = performance.now() - tDl0;

  const tVal0 = performance.now();
  const rawBuf = zlib.gunzipSync(dlRes.fileContent);
  const summary = validateAndMutateVerified(rawBuf, nextSeq);
  const nextGz = zlib.gzipSync(rawBuf, { level: 6 });
  const validateMs = performance.now() - tVal0;

  const tUp0 = performance.now();
  const upRes = await cloud.uploadFile({
    cloudPath: `spike25/verified/city_bench_${nextSeq}_${Date.now()}.gz`,
    fileContent: nextGz,
  });
  const uploadMs = performance.now() - tUp0;

  const tCond0 = performance.now();
  const updRes = await db
    .collection(COL_PROBE)
    .where({ _id: CITY_DOC_ID, sync_seq: curSeq })
    .update({
      data: {
        sync_seq: nextSeq,
        verified_file_id: upRes.fileID,
        pop_sum: summary.popSum,
        updated_at: Date.now(),
      },
    });
  const condUpdateMs = performance.now() - tCond0;

  const tDel0 = performance.now();
  let deleteOk = true;
  try {
    await cloud.deleteFile({ fileList: [oldFileId] });
  } catch (_err) {
    deleteOk = false;
  }
  const deleteOldMs = performance.now() - tDel0;

  const totalMs = performance.now() - t0;

  return {
    ok: true,
    cold: isCold,
    syncSeq: nextSeq,
    condUpdated: updRes.stats ? updRes.stats.updated : null,
    deleteOk,
    inboxMailVersion: inboxRes.data ? inboxRes.data.mail_version : null,
    verifiedGzipKB: Number((nextGz.length / 1024).toFixed(2)),
    totalMs: Number(totalMs.toFixed(1)),
    stagesMs: {
      dbRead: Number(dbReadMs.toFixed(1)),
      download: Number(downloadMs.toFixed(1)),
      validateAndGzip: Number(validateMs.toFixed(1)),
      upload: Number(uploadMs.toFixed(1)),
      condUpdate: Number(condUpdateMs.toFixed(1)),
      deleteOld: Number(deleteOldMs.toFixed(1)),
    },
    mem: memMB(),
  };
}

// 顺带核验 #23：256 格单块地形生成 + 独立验收 + gzip 打包在 256MB 云函数上的真实耗时
async function actionTerrainBench(event, isCold) {
  const count = Math.min(8, Math.max(1, Number(event.count || 4)));
  const seed = Number(event.seed || 7777);
  const country = terrain.createCountry(seed, { N: terrain.DEFAULT_PARAMS.N });
  const slots = [];
  const tAll0 = performance.now();

  for (let i = 0; i < count; i++) {
    const slot = country.slots[i];
    const t0 = performance.now();
    const res = terrain.generateSlot(country, slot, terrain.DEFAULT_PARAMS, {
      profile: true,
      pack: true,
    });
    const gz = zlib.gzipSync(res.packed, { level: 6 });
    const wallMs = performance.now() - t0;
    slots.push({
      slotIndex: i,
      attempts: res.attempts,
      totalMs: Number(wallMs.toFixed(1)),
      rawKB: Number((res.packed.length / 1024).toFixed(2)),
      gzipKB: Number((gz.length / 1024).toFixed(2)),
    });
  }

  const times = slots.map((s) => s.totalMs).sort((a, b) => a - b);
  return {
    ok: true,
    cold: isCold,
    count,
    wallTotalMs: Number((performance.now() - tAll0).toFixed(1)),
    p50Ms: times[Math.floor(times.length / 2)],
    maxMs: times[times.length - 1],
    desktopRefP50Ms: 62.2,
    multiplierVsDesktop: Number((times[Math.floor(times.length / 2)] / 62.2).toFixed(2)),
    slots,
    mem: memMB(),
  };
}

// 请求包 / 返回包上限回声测试
async function actionPayloadEcho(event) {
  const inBytes = typeof event.payload === 'string' ? Buffer.byteLength(event.payload, 'utf8') : 0;
  const replyKB = Number(event.replyKB || 0);
  const out = {
    ok: true,
    receivedBytes: inBytes,
    receivedKB: Number((inBytes / 1024).toFixed(1)),
    replyKB,
  };
  if (replyKB > 0) {
    out.replyPayload = 'A'.repeat(Math.floor(replyKB * 1024));
  }
  return out;
}

// 事务最大步数探测（覆盖开新城 7 步及更高档位）
async function actionTxProbe(event) {
  const stepCounts = Array.isArray(event.steps) ? event.steps : [7, 10, 15, 20, 25, 30];
  const results = [];
  const createdIds = [];

  // 预建 3 份文档模拟开新城时对 player / slot / slot_offer 的更新
  for (let i = 0; i < 3; i++) {
    const id = `tx_pre_${i}`;
    createdIds.push(id);
    await db.collection(COL_PROBE).doc(id).set({ data: { v: 0, tag: 'spike25_tx' } });
  }

  for (const steps of stepCounts) {
    const t0 = performance.now();
    try {
      await db.runTransaction(async (transaction) => {
        for (let i = 0; i < steps; i++) {
          if (i < 3) {
            const id = `tx_pre_${i}`;
            const snap = await transaction.collection(COL_PROBE).doc(id).get();
            const curV = (snap.data && snap.data.v) || 0;
            await transaction.collection(COL_PROBE).doc(id).update({
              data: { v: curV + 1, updated_at: Date.now() },
            });
          } else {
            const id = `tx_new_${steps}_${i}`;
            createdIds.push(id);
            await transaction.collection(COL_PROBE).doc(id).set({
              data: { step: i, totalSteps: steps, tag: 'spike25_tx' },
            });
          }
        }
      });
      results.push({
        steps,
        ok: true,
        elapsedMs: Number((performance.now() - t0).toFixed(1)),
      });
    } catch (err) {
      results.push({
        steps,
        ok: false,
        elapsedMs: Number((performance.now() - t0).toFixed(1)),
        error: errSummary(err),
      });
      break;
    }
  }

  // 清理本次事务创建的临时文档
  const uniqueIds = [...new Set(createdIds)];
  for (let i = 0; i < uniqueIds.length; i += 20) {
    await Promise.all(
      uniqueIds.slice(i, i + 20).map((id) =>
        db
          .collection(COL_PROBE)
          .doc(id)
          .remove()
          .catch(() => {}),
      ),
    );
  }

  return { ok: true, results };
}

// 单文档写入大小上限探测
async function actionDocSizeProbe(event) {
  const sizesKB = Array.isArray(event.sizesKB) ? event.sizesKB : [128, 512, 1024, 2048, 4096, 6144];
  const results = [];
  const docId = 'spike25_doc_size_test';

  for (const kb of sizesKB) {
    const t0 = performance.now();
    try {
      const blob = 'X'.repeat(kb * 1024);
      await db.collection(COL_PROBE).doc(docId).set({
        data: { kb, blob, tag: 'spike25_doc_size' },
      });
      results.push({
        kb,
        ok: true,
        elapsedMs: Number((performance.now() - t0).toFixed(1)),
      });
    } catch (err) {
      results.push({
        kb,
        ok: false,
        elapsedMs: Number((performance.now() - t0).toFixed(1)),
        error: errSummary(err),
      });
      break;
    }
  }

  await db
    .collection(COL_PROBE)
    .doc(docId)
    .remove()
    .catch(() => {});

  return { ok: true, results };
}

// 一次查询最多返回条数探测（云函数侧默认 / 20 / 100 / 1000）
async function actionQueryLimitProbe() {
  const seedTarget = 120;
  const countRes = await db.collection(COL_QUERY).count();
  const existing = countRes.total || 0;
  if (existing < seedTarget) {
    const missing = [];
    for (let i = existing; i < seedTarget; i++) {
      missing.push(i);
    }
    for (let i = 0; i < missing.length; i += 20) {
      await Promise.all(
        missing.slice(i, i + 20).map((idx) =>
          db
            .collection(COL_QUERY)
            .doc(`q_${String(idx).padStart(4, '0')}`)
            .set({ data: { idx, tag: 'spike25_query' } }),
        ),
      );
    }
  }

  const defRes = await db.collection(COL_QUERY).get();
  const l20Res = await db.collection(COL_QUERY).limit(20).get();
  const l100Res = await db.collection(COL_QUERY).limit(100).get();
  const l1000Res = await db.collection(COL_QUERY).limit(1000).get();

  return {
    ok: true,
    totalSeeded: Math.max(existing, seedTarget),
    cloudFunctionReturned: {
      defaultNoLimit: defRes.data.length,
      limit20: l20Res.data.length,
      limit100: l100Res.data.length,
      limit1000: l1000Res.data.length,
    },
  };
}

// 验证 60 秒超时是否生效（默认睡 25 秒，跨过旧 20s 线）
async function actionTimeoutProbe(event, isCold) {
  const sleepMs = Math.min(50000, Math.max(1000, Number(event.sleepMs || 25000)));
  const t0 = performance.now();
  await new Promise((resolve) => setTimeout(resolve, sleepMs));
  return {
    ok: true,
    cold: isCold,
    requestedSleepMs: sleepMs,
    actualMs: Number((performance.now() - t0).toFixed(1)),
  };
}

// 次日资源点折算对照实验：精确产生已知次数的读、命中写、未命中条件更新、内网云存储读写
async function actionCostProbe() {
  const docId = 'spike25_cost_doc';
  await db.collection(COL_PROBE).doc(docId).set({ data: { seq: 1, tag: 'spike25_cost' } });

  const reads = 50;
  const hitUpdates = 20;
  const missCondUpdates = 20;
  const storageOps = 10;

  for (let i = 0; i < reads; i++) {
    await db.collection(COL_PROBE).doc(docId).get();
  }
  let hitTotal = 0;
  for (let i = 0; i < hitUpdates; i++) {
    const r = await db
      .collection(COL_PROBE)
      .where({ _id: docId, seq: i + 1 })
      .update({ data: { seq: i + 2 } });
    hitTotal += r.stats ? r.stats.updated : 0;
  }
  let missTotal = 0;
  for (let i = 0; i < missCondUpdates; i++) {
    const r = await db
      .collection(COL_PROBE)
      .where({ _id: docId, seq: -9999 })
      .update({ data: { seq: 9999 } });
    missTotal += r.stats ? r.stats.updated : 0;
  }

  // 150KB 随机高熵文件上传 1 次，然后云函数内网下载 10 次 + 删除 1 次，用于次日核对 CDN 流量是否为 0
  const raw = buildVerifiedPayload(10000, 998877);
  const gz = zlib.gzipSync(raw, { level: 6 });
  const upRes = await cloud.uploadFile({
    cloudPath: `spike25/cost/probe_${Date.now()}.gz`,
    fileContent: gz,
  });
  let totalDownloadedBytes = 0;
  for (let i = 0; i < storageOps; i++) {
    const dl = await cloud.downloadFile({ fileID: upRes.fileID });
    totalDownloadedBytes += dl.fileContent.length;
  }
  await cloud.deleteFile({ fileList: [upRes.fileID] });
  await db
    .collection(COL_PROBE)
    .doc(docId)
    .remove()
    .catch(() => {});

  return {
    ok: true,
    executedAt: new Date().toISOString(),
    counts: {
      dbReads: reads,
      dbHitUpdates: hitUpdates,
      dbHitUpdatedTotal: hitTotal,
      dbMissCondUpdates: missCondUpdates,
      dbMissUpdatedTotal: missTotal,
      storageUploadCount: 1,
      storageInternalDownloadCount: storageOps,
      storageDeleteCount: 1,
      storageInternalDownloadMB: Number((totalDownloadedBytes / 1024 / 1024).toFixed(2)),
    },
  };
}

// 查看定时触发器落库记录，计算相邻间隔（秒）
async function actionReadTicks() {
  const res = await db.collection(COL_TICKS).orderBy('nowMs', 'desc').limit(20).get();
  const rows = res.data || [];
  const asc = [...rows].reverse();
  const intervalsSec = [];
  for (let i = 1; i < asc.length; i++) {
    intervalsSec.push(Number(((asc[i].nowMs - asc[i - 1].nowMs) / 1000).toFixed(2)));
  }
  return {
    ok: true,
    count: asc.length,
    intervalsSec,
    recent: asc.slice(-10),
  };
}

// 清理全部探针测试数据（文档与云存储文件）
async function actionCleanup(event) {
  const fileIds = Array.isArray(event.fileIds) ? [...event.fileIds] : [];
  try {
    const cityRes = await db.collection(COL_PROBE).doc(CITY_DOC_ID).get();
    if (cityRes.data && cityRes.data.verified_file_id) {
      fileIds.push(cityRes.data.verified_file_id);
    }
  } catch (_err) {
    // 忽略不存在的文档
  }

  let deletedFiles = 0;
  if (fileIds.length > 0) {
    const uniqueFiles = [...new Set(fileIds)];
    await cloud.deleteFile({ fileList: uniqueFiles }).catch(() => {});
    deletedFiles = uniqueFiles.length;
  }

  const deletedDocs = {};
  for (const col of [COL_PROBE, COL_TICKS, COL_QUERY]) {
    let removed = 0;
    for (let round = 0; round < 5; round++) {
      const snap = await db.collection(col).limit(100).get().catch(() => ({ data: [] }));
      if (!snap.data || snap.data.length === 0) break;
      await Promise.all(
        snap.data.map((d) =>
          db
            .collection(col)
            .doc(d._id)
            .remove()
            .catch(() => {}),
        ),
      );
      removed += snap.data.length;
      if (snap.data.length < 100) break;
    }
    deletedDocs[col] = removed;
  }

  return { ok: true, deletedFiles, deletedDocs };
}

exports.main = async (event = {}) => {
  const tStart = performance.now();
  const isCold = coldStart;
  coldStart = false;

  // 1) 定时触发器事件
  if (event.Type === 'Timer' || event.TriggerName) {
    return handleTimer(event, isCold);
  }
  // 2) HTTP 访问服务事件
  if (event.httpMethod) {
    return handleHttp(event, isCold, tStart);
  }

  // 3) 小程序 callFunction 路由
  switch (event.action) {
    case 'setupCollections':
      return actionSetupCollections();
    case 'envInfo':
      return actionEnvInfo(isCold);
    case 'syncSeed':
      return actionSyncSeed(event);
    case 'syncBench':
      return actionSyncBench(isCold);
    case 'terrainBench':
      return actionTerrainBench(event, isCold);
    case 'payloadEcho':
      return actionPayloadEcho(event);
    case 'txProbe':
      return actionTxProbe(event);
    case 'docSizeProbe':
      return actionDocSizeProbe(event);
    case 'queryLimitProbe':
      return actionQueryLimitProbe();
    case 'timeoutProbe':
      return actionTimeoutProbe(event, isCold);
    case 'costProbe':
      return actionCostProbe();
    case 'readTicks':
      return actionReadTicks();
    case 'saveReport': {
      await ensureCollection(COL_PROBE);
      await db.collection(COL_PROBE).doc('spike25_latest_report').set({
        data: { savedAt: Date.now(), report: event.report || null },
      });
      return { ok: true };
    }
    case 'cleanup':
      return actionCleanup(event);
    default:
      return { ok: false, error: `未知 action: ${String(event.action)}` };
  }
};
