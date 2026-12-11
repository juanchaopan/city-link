/**
 * Issue #24 统一探针应用（网页版与微信小游戏真机共用）。
 *
 * 界面极简明确：
 * - 背景为真实的 256×256 满城 1 万栋楼 PixiJS 渲染画面；
 * - 顶部安全区下方展示设备信息、进度与汇总结果；
 * - 底部 4 个大按钮：运行全部自动探针 / 仅跑计算与金标准 / 边缘手势测试 / 复制 JSON 报告。
 */

import 'pixi.js/webworker';
import 'pixi.js/events';
import { Application, Container, Graphics, Text } from 'pixi.js';
import { decodeTerrain } from '@city-link/terrain/codec';
import { benchmarkOfflineCatchup } from './bench-offline';
import type { OfflineBenchmarkReport } from './bench-offline';
import { benchmarkSaveSize } from './bench-save';
import type { SaveSizeBenchmarkReport } from './bench-save';
import { benchmarkTraffic } from './bench-traffic';
import { buildFullCityFixture } from './city-fixture';
import type { FullCityFixture } from './city-fixture';
import { EdgeGestureOverlay } from './edge-gesture';
import type { EdgeGestureReport } from './edge-gesture';
import type { ClockCalibration, DeviceMeta, ProbeEnv } from './env-types';
import { runGoldenComparison } from './golden-hash';
import type { GoldenComparison } from './golden-hash';
import { round2 } from './prng';
import { City256Renderer, runRenderBenchmarkSuite } from './render-256';
import type { RenderBenchmarkReport } from './render-256';
import { PREBUILT_TERRAIN_GZ_BASE64 } from './terrain-asset';
import { benchmarkWorkerTransfer } from './worker-bench';
import type { WorkerBenchmarkReport } from './worker-bench';

export interface FullProbeReport {
  spikeIssue: '#24';
  timestamp: string;
  device: DeviceMeta;
  clockCalibration: ClockCalibration | null;
  terrainDecodeMs: number;
  fixtureBuildMs: number;
  render: RenderBenchmarkReport | null;
  traffic: {
    nodeCount: number;
    edgeCount: number;
    standard256x3: ReturnType<typeof benchmarkTraffic>['standard256x3'];
    fallback256x2: ReturnType<typeof benchmarkTraffic>['fallback256x2'];
    fallback64x3: ReturnType<typeof benchmarkTraffic>['fallback64x3'];
  } | null;
  offline: OfflineBenchmarkReport | null;
  save: SaveSizeBenchmarkReport | null;
  golden: Omit<GoldenComparison, 'expected'> | null;
  worker: WorkerBenchmarkReport | null;
  edgeGesture: EdgeGestureReport;
  verdictSummary: Record<string, string>;
}

function decodeBase64ToBytes(b64: string): Uint8Array {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const lookup = new Uint8Array(128);
  for (let i = 0; i < chars.length; i++) {
    lookup[chars.charCodeAt(i)] = i;
  }
  const clean = b64.replace(/=+$/, '');
  const outLen = (clean.length * 3) >> 2;
  const out = new Uint8Array(outLen);
  let p = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const a = lookup[clean.charCodeAt(i)]!;
    const b = lookup[clean.charCodeAt(i + 1)]!;
    const c = i + 2 < clean.length ? lookup[clean.charCodeAt(i + 2)]! : 0;
    const d = i + 3 < clean.length ? lookup[clean.charCodeAt(i + 3)]! : 0;
    const triple = (a << 18) | (b << 12) | (c << 6) | d;
    if (p < outLen) out[p++] = (triple >> 16) & 0xff;
    if (p < outLen) out[p++] = (triple >> 8) & 0xff;
    if (p < outLen) out[p++] = triple & 0xff;
  }
  return out;
}

function waitFrame(ms = 32): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface ButtonHitRect {
  id: string;
  label: string;
  x: number;
  y: number;
  w: number;
  h: number;
  color: number;
  onClick: () => void;
}

export async function startProbeApp(
  env: ProbeEnv,
  connectInput: (app: Application) => void,
): Promise<{ runFull: (durationMs?: number) => Promise<FullProbeReport>; getReport: () => FullProbeReport }> {
  const vp = env.viewport();
  const app = new Application();
  await app.init({
    skipExtensionImports: true,
    canvas: env.canvas,
    width: vp.width,
    height: vp.height,
    resolution: vp.resolution,
    antialias: false,
    backgroundColor: 0x0f172a,
    preferWebGLVersion: 2,
    hello: false,
  });
  connectInput(app);

  // 先挂载 HUD 立即提示加载中
  const hudLayer = new Container();
  const insets = env.safeInsets();
  const panelW = Math.min(vp.width - 20, 420);
  const panelX = (vp.width - panelW) / 2;
  const panelY = Math.max(12, insets.top + 8);

  const panelBg = new Graphics();
  hudLayer.addChild(panelBg);

  const statusText = new Text({
    text: '正在加载 256×256 满城（1 万栋楼）...',
    style: {
      fontFamily: 'sans-serif',
      fontSize: 12,
      lineHeight: 17,
      fill: 0xf8fafc,
      wordWrap: true,
      wordWrapWidth: panelW - 20,
    },
  });
  statusText.x = panelX + 10;
  statusText.y = panelY + 8;
  hudLayer.addChild(statusText);

  const updatePanel = (text: string): void => {
    statusText.text = text;
    const h = Math.max(76, Math.min(vp.height * 0.52, statusText.height + 16));
    panelBg.clear();
    panelBg.roundRect(panelX, panelY, panelW, h, 10).fill({ color: 0x0f172a, alpha: 0.84 });
    panelBg.roundRect(panelX, panelY, panelW, h, 10).stroke({ color: 0x38bdf8, width: 1.5 });
  };
  updatePanel('正在解码 256×256 地形并构建 1 万栋楼场景...');

  const edgeOverlay = new EdgeGestureOverlay(env);
  app.stage.addChild(edgeOverlay.container);
  app.stage.addChild(hudLayer);

  await waitFrame(40);

  // 1. 解码预置 256×256 地形与构建满城夹具
  const tTer0 = env.nowMs();
  const terrainGzBytes = decodeBase64ToBytes(PREBUILT_TERRAIN_GZ_BASE64);
  const terrain = decodeTerrain(terrainGzBytes);
  const terrainDecodeMs = round2(env.nowMs() - tTer0);

  const tFix0 = env.nowMs();
  const fixture: FullCityFixture = buildFullCityFixture({ terrain, terrainGzBytes });
  const fixtureBuildMs = round2(env.nowMs() - tFix0);

  // 2. 构建 PixiJS 256×256 分块渲染器并插到最底层
  const cityRenderer = new City256Renderer(app, env, fixture);
  cityRenderer.setCamera(0, (256 * 16) / 2, 0.55, true);
  app.stage.addChildAt(cityRenderer.root, 0);

  const device = env.getDeviceMeta();
  const report: FullProbeReport = {
    spikeIssue: '#24',
    timestamp: new Date().toISOString(),
    device,
    clockCalibration: null,
    terrainDecodeMs,
    fixtureBuildMs,
    render: null,
    traffic: null,
    offline: null,
    save: null,
    golden: null,
    worker: null,
    edgeGesture: edgeOverlay.getReport(),
    verdictSummary: {},
  };

  let busy = false;

  const formatSummary = (): string => {
    const devLine = `${device.brand} ${device.model} | ${device.system} | SDK ${device.sdkVersion} | dpr ${String(device.pixelRatio)} | lvl ${String(device.benchmarkLevel ?? '-')}`;
    const lines = [`#24 探针就绪 | ${devLine}`];
    if (report.clockCalibration) {
      lines.push(
        `时钟：Date=${String(report.clockCalibration.dateDeltaMs)}ms / perf=${String(report.clockCalibration.perfDeltaMs)}ms / wxPerf=${String(report.clockCalibration.wxPerfDetectedUnit)}`,
      );
    }
    if (report.render) {
      for (const s of report.render.scenarios) {
        lines.push(
          `渲染 ${s.name}: P50=${String(s.p50Fps)} P95=${String(s.p95Fps)} min1s=${String(s.min1sFps)} fps (${String(s.avgVisibleChunks)}块)`,
        );
      }
      lines.push(
        `烘焙256块: ${String(report.render.bake256ChunksMs)}ms | 估显存 ${String(report.render.estimatedVramMb)}MB | 内存警告 ${String(report.render.memoryWarnings.length)}`,
      );
    }
    if (report.traffic) {
      lines.push(
        `交通 256×3: ${String(report.traffic.standard256x3.totalMs)}ms (P95单区 ${String(report.traffic.standard256x3.perZoneSliceP95Ms)}ms) | 2轮 ${String(report.traffic.fallback256x2.totalMs)}ms | 64区 ${String(report.traffic.fallback64x3.totalMs)}ms`,
      );
    }
    if (report.offline) {
      lines.push(
        `离线8h: ${String(report.offline.totalMs)}ms (读档${String(report.offline.loadAndRebuildMs)} 日${String(report.offline.dailySteps20Ms)} 时${String(report.offline.hourlySteps24Ms)} 交${String(report.offline.trafficMs)})`,
      );
    }
    if (report.save) {
      lines.push(
        `存档: 核心${String(report.save.coreCtsvV1.gzipKb)}KB | 朴素${String(report.save.fullNaiveCombined.gzipKb)}KB | 列式${String(report.save.fullColumnarCombined.gzipKb)}KB`,
      );
    }
    if (report.golden) {
      const gStatus =
        report.golden.allMatch === true
          ? '6/6 PASS (与Node完全一致)'
          : report.golden.allMatch === false
            ? `FAIL: ${report.golden.mismatches.join(',')}`
            : '已计算';
      lines.push(`跨引擎金标准: ${gStatus}`);
    }
    if (report.worker) {
      if (report.worker.supported) {
        const wStr = report.worker.results
          .map((r) => `${Math.round(r.bytes / 1024)}K=${String(r.roundTripMs.p50)}ms`)
          .join(' ');
        lines.push(`Worker往返P50: ${wStr}`);
      } else {
        lines.push(`Worker: 不支持/失败 (${report.worker.error ?? '-'})`);
      }
    }
    const eg = edgeOverlay.getReport();
    lines.push(
      `边缘手势(≤16px): 已测${String(eg.within16pxCount)}次 拦截(cancel/hide)=${String(eg.within16pxCancelledCount)}/${String(eg.within16pxHiddenCount)}`,
    );
    return lines.join('\n');
  };

  const computeVerdicts = (): void => {
    const v: Record<string, string> = {};
    if (report.render) {
      const minP50 = Math.min(...report.render.scenarios.map((s) => s.p50Fps));
      const min1s = Math.min(...report.render.scenarios.map((s) => s.min1sFps));
      v['C1_render_30fps'] =
        minP50 >= 30 && report.render.memoryWarnings.length === 0
          ? `PASS (minP50=${String(minP50)}, min1s=${String(min1s)})`
          : `CHECK (minP50=${String(minP50)}, min1s=${String(min1s)}, memWarn=${String(report.render.memoryWarnings.length)})`;
    }
    if (report.traffic) {
      const ms = report.traffic.standard256x3.totalMs;
      v['C2_traffic_2s'] = ms <= 2000 ? `PASS (${String(ms)}ms)` : `OVER (${String(ms)}ms)`;
    }
    if (report.offline) {
      const ms = report.offline.totalMs;
      v['C3_offline_5s'] = ms <= 5000 ? `PASS (${String(ms)}ms)` : `OVER (${String(ms)}ms)`;
    }
    if (report.save) {
      const col = report.save.fullColumnarCombined.gzipKb;
      v['C4_save_300_600kb'] =
        col <= 600
          ? `PASS (columnar=${String(col)}KB, naive=${String(report.save.fullNaiveCombined.gzipKb)}KB)`
          : `OVER (${String(col)}KB)`;
    }
    if (report.golden) {
      v['C5_golden_hash'] =
        report.golden.allMatch === true
          ? 'PASS (6/6 match Node)'
          : `MISMATCH (${report.golden.mismatches.join(',')})`;
    }
    report.edgeGesture = edgeOverlay.getReport();
    v['C6_edge_16px'] =
      report.edgeGesture.within16pxCount === 0
        ? 'NOT_TESTED'
        : report.edgeGesture.within16pxCancelledCount === 0 &&
            report.edgeGesture.within16pxHiddenCount === 0
          ? `PASS (${String(report.edgeGesture.within16pxCount)} strokes)`
          : `TRIGGERED (cancel=${String(report.edgeGesture.within16pxCancelledCount)}, hide=${String(report.edgeGesture.within16pxHiddenCount)})`;
    report.verdictSummary = v;
  };

  const runComputeSuite = async (): Promise<void> => {
    updatePanel('1/5 正在校准系统时钟...');
    await waitFrame(30);
    report.clockCalibration = await env.calibrateClock();

    updatePanel('2/5 正在测试 256 小区交通分配（3 轮 + 退路档）...');
    await waitFrame(30);
    const trafficRes = benchmarkTraffic(fixture, () => env.nowMs());
    report.traffic = {
      nodeCount: trafficRes.nodeCount,
      edgeCount: trafficRes.edgeCount,
      standard256x3: trafficRes.standard256x3,
      fallback256x2: trafficRes.fallback256x2,
      fallback64x3: trafficRes.fallback64x3,
    };

    updatePanel('3/5 正在测试 1 万栋楼满城存档压缩与往返...');
    await waitFrame(30);
    report.save = benchmarkSaveSize(
      fixture,
      trafficRes.standardEdgeLoad,
      trafficRes.standardZoneTravelTime,
      () => env.nowMs(),
    );

    updatePanel('4/5 正在测试离线 8 小时补算（20日 + 24时 + 交通）...');
    await waitFrame(30);
    report.offline = benchmarkOfflineCatchup(fixture, () => env.nowMs());

    updatePanel('5/5 正在校验跨引擎确定性金标准哈希 + Worker 传输...');
    await waitFrame(30);
    const golden = runGoldenComparison(
      fixture,
      report.save.coreCtsvV1.saveHash,
      report.traffic.standard256x3.hash,
      report.offline.hash,
      () => env.nowMs(),
    );
    report.golden = {
      hashes: golden.hashes,
      allMatch: golden.allMatch,
      mismatches: golden.mismatches,
      elapsedMs: golden.elapsedMs,
    };

    report.worker = await benchmarkWorkerTransfer(env);
    report.timestamp = new Date().toISOString();
    computeVerdicts();
  };

  const runFullSuite = async (durationPerScenarioMs = 5_000): Promise<FullProbeReport> => {
    if (busy) return report;
    busy = true;
    edgeOverlay.setEnabled(false);
    try {
      await runComputeSuite();
      report.render = await runRenderBenchmarkSuite(
        app,
        env,
        cityRenderer,
        (msg) => updatePanel(msg),
        durationPerScenarioMs,
      );
      report.timestamp = new Date().toISOString();
      computeVerdicts();
      const jsonText = JSON.stringify(report);
      console.log('CITYLINK_SPIKE24_REPORT_BEGIN');
      console.log(jsonText);
      console.log('CITYLINK_SPIKE24_REPORT_END');
      updatePanel(`${formatSummary()}\n✅ 全部自动探针已完成！请点「边缘手势测试」或「复制 JSON 报告」。`);
    } catch (err) {
      updatePanel(`❌ 运行异常：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      busy = false;
    }
    return report;
  };

  // 底部 2×2 大触控按钮（直接响应原生触控坐标，避免受场景事件干扰）
  const btnLayer = new Container();
  hudLayer.addChild(btnLayer);
  const btnGap = 8;
  const btnH = 42;
  const bottomY = vp.height - Math.max(12, insets.bottom + 8) - btnH * 2 - btnGap;
  const halfW = (panelW - btnGap) / 2;

  const buttons: ButtonHitRect[] = [
    {
      id: 'run_all',
      label: '1. 运行全部自动探针',
      x: panelX,
      y: bottomY,
      w: halfW,
      h: btnH,
      color: 0x0284c7,
      onClick: () => {
        void runFullSuite(5_000);
      },
    },
    {
      id: 'run_compute',
      label: '2. 仅跑计算/金标准',
      x: panelX + halfW + btnGap,
      y: bottomY,
      w: halfW,
      h: btnH,
      color: 0x4f46e5,
      onClick: () => {
        if (busy) return;
        busy = true;
        edgeOverlay.setEnabled(false);
        void runComputeSuite()
          .then(() => {
            console.log('CITYLINK_SPIKE24_REPORT_BEGIN');
            console.log(JSON.stringify(report));
            console.log('CITYLINK_SPIKE24_REPORT_END');
            updatePanel(`${formatSummary()}\n✅ 计算与金标准已完成！`);
          })
          .catch((err: unknown) => {
            updatePanel(`❌ 计算异常：${err instanceof Error ? err.message : String(err)}`);
          })
          .finally(() => {
            busy = false;
          });
      },
    },
    {
      id: 'edge_mode',
      label: '3. 边缘手势测试(16px)',
      x: panelX,
      y: bottomY + btnH + btnGap,
      w: halfW,
      h: btnH,
      color: 0xd97706,
      onClick: () => {
        if (busy) return;
        const next = !edgeOverlay.isEnabled();
        edgeOverlay.setEnabled(next);
        if (!next) {
          computeVerdicts();
          updatePanel(formatSummary());
        } else {
          panelBg.clear();
          statusText.text = '';
        }
      },
    },
    {
      id: 'copy_json',
      label: '4. 复制 JSON 报告',
      x: panelX + halfW + btnGap,
      y: bottomY + btnH + btnGap,
      w: halfW,
      h: btnH,
      color: 0x059669,
      onClick: () => {
        computeVerdicts();
        const text = JSON.stringify(report, null, 2);
        void env.copyText(text).then((ok) => {
          if (!edgeOverlay.isEnabled()) {
            updatePanel(
              `${formatSummary()}\n${ok ? '📋 已复制到剪贴板！请直接粘贴发回。' : '⚠️ 复制失败，请从控制台日志提取。'}`,
            );
          }
        });
      },
    },
  ];

  for (const b of buttons) {
    const g = new Graphics();
    g.roundRect(b.x, b.y, b.w, b.h, 8).fill({ color: b.color, alpha: 0.94 });
    g.roundRect(b.x, b.y, b.w, b.h, 8).stroke({ color: 0xe2e8f0, width: 1 });
    btnLayer.addChild(g);
    const label = new Text({
      text: b.label,
      style: {
        fontFamily: 'sans-serif',
        fontSize: 13,
        fontWeight: 'bold',
        fill: 0xffffff,
      },
    });
    label.x = b.x + (b.w - label.width) / 2;
    label.y = b.y + (b.h - label.height) / 2;
    btnLayer.addChild(label);
  }

  // 触控路由到按钮
  env.onRawTouch((sample) => {
    if (sample.type !== 'start') return;
    for (const b of buttons) {
      if (
        sample.x >= b.x &&
        sample.x <= b.x + b.w &&
        sample.y >= b.y &&
        sample.y <= b.y + b.h
      ) {
        b.onClick();
        break;
      }
    }
  });

  updatePanel(
    `${formatSummary()}\n准备完毕（地形解码 ${String(terrainDecodeMs)}ms，1万楼建场景 ${String(cityRenderer.sceneBuildMs)}ms，烘焙256块 ${String(cityRenderer.bake256ChunksMs)}ms）。\n请点击下方「1. 运行全部自动探针」。`,
  );

  return {
    runFull: runFullSuite,
    getReport: () => {
      computeVerdicts();
      return report;
    },
  };
}
