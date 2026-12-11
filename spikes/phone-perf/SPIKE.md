# Issue #24 探针报告：手机性能与跨引擎一致性

- **探针分支**：`scratch/24-phone-perf`（不合并入 `main`，仅作代码与证据归档）
- **测试时间**：2026-12-10
- **测试环境**：
  - **真机（iOS）**：`iPhone 13 Pro <iPhone14,2>`，`iOS 27.2.1`，微信小游戏基础库 `3.18.2`，`dpr 3`，`benchmarkLevel 41`，`iOSHighPerformance: true`
  - **服务端基线（Node）**：`Node v26.13.1`（V8），`AMD Ryzen 9 7940HS`，Windows x64
  - **网页对照（Chrome）**：桌面 Chrome WebGL2，视口 `390×844 @2x`
- **原始证据**：[iphone13pro-result.jpg](out/iphone13pro-result.jpg)、[iphone13pro-summary.json](out/iphone13pro-summary.json)、[node-baseline.json](out/node-baseline.json)、[desktop-chrome-smoke.json](out/desktop-chrome-smoke.json)、[probe-initial.png](out/probe-initial.png)

---

## 一、核心结论总览（用户已确认）

1. **渲染架构（ADR-0003 / ADR-0010）可行并定型**：
   - 保持 **16×16 格分块**（全城 256 块），每块使用全静态属性 `ParticleContainer` 并做视锥裁剪；
   - 拉远低于缩放阈值（`0.22`）时切换为**单张 `2048×2048` 预画分块图集**（256 块各占 `128×128`，估显存 `26.92 MB`，鸟瞰 1 次 draw call），iPhone 13 Pro 上 4 场景全锁 **59.99 fps**、烘焙 256 块仅 **`212.78 ms`**、**0 次内存警告**。
2. **交通小区采纳设计稿第 15 节预留退路「32×32（全城 64 区 × 3 轮）」**：
   - 16×16（256 区×3 轮 = 768 次 Dijkstra）在 iPhone 13 Pro 上耗时 **`3937.54 ms`**（单区 P95 `5.97 ms`），且占 8 小时离线补算耗时的 **64.8%**（`5743.23 ms`），按 4× 折算中端安卓也在 `~1.9 s` 临界线；
   - 改为 **32×32（64 区×3 轮 = 192 次 Dijkstra，仍由 2×2 个 16×16 渲染分块合并）** 后：iPhone 13 Pro 降至 **`1202.21 ms`（≤ 2 s）**，Node `118.67 ms`（推算中端安卓 `~475 ms`），8 小时离线补算在 iPhone 上同步由 `8.87 s` 降至 **`~4.33 s`（≤ 5 s）**。
3. **Worker 策略（ADR-0003 遗留项）**：
   - 真机实测 `wx.createWorker` 可用且传类型数组往返开销极低（`4 KB = 0.48 ms`、`64 KB = 0.49 ms`、`512 KB = 0.63 ms`、`4 MB = 7.16 ms`）；
   - **决策**：平时模拟与 64 区交通分配优先在**主线程按帧分片**执行（避免维护双份状态与序列化复杂度）；若后续低端/中端安卓在重算时出现掉帧，`wx.createWorker` 已验证为低开销可靠退路。
4. **满城存档格式须采纳「列式差分编码」**：
   - 1 万栋楼 + 2500 路段 + 200 铁路 + 150 设施 + 256×256 分区的核心 CTSV v1 为 **`297.12 KB`**；
   - 补齐 4 万组就业分配表 + 1.8 万路段负荷 + 256×256 小区通行时间表后，朴素行式打包达 **`739.42 KB`（超出 600 KB 上限）**，而按住宅排序的**列式差分打包为 `527.14 KB`（稳落在 300–600 KB 目标内）**，供 `#31` / `#33` 扩充 CTSV 段时直接遵循。
5. **跨引擎确定性验证通过（iOS ↔ Node）**：
   - 覆盖 `fixedMath`、`saveCodec`、`syncVerify`、`terrainCodec`、`traffic`、`offlineCatchup` 共 6 项 SHA-256 金标准，**iPhone 13 Pro（iOS JSCore）与 Node（x64 V8）6/6 逐位一致**（汇总哈希 `bc9150d7c6d2b07e60408cbacdb9ba8d290b4a88ef455e93cc9679f06c914592`）。
6. **iOS 边缘手势通过**：
   - 距离屏幕左右边缘 ≤ 16 px 起始拖动画线实测 5 次，`touchcancel = 0`、`onHide = 0`。
7. **未覆盖项与后续跟踪**：
   - 本次暂缺**中端安卓真机**；已按用户决定关闭 `#24` 解锁后续研发，并将「中端安卓真机 30 帧/内存、安卓全面屏边缘手势 ≤ 16 px、安卓 V8 金标准复核」登记至 `#45`（体验版内测和上线）作为上线前必测项；ADR-0003 / ADR-0004 / ADR-0010 与 Q-005 同步在 `#28` 的 `/architect` 步骤（或独立 maintenance issue）中更新定稿。

---

## 二、逐项实测数据明细

### 1. 256×256 满城渲染（C1，1 万栋楼，256 块 16×16）

| 场景 | 缩放 | 模式 | iPhone 13 Pro (dpr 3) P50 / P95 / min1s fps | 平均可见块 | 桌面 Chrome (dpr 2) P50 / P95 / min1s fps |
| --- | ---: | --- | --- | ---: | --- |
| `S1_game_view`（1万楼 + 100 车） | `0.55` | `chunk-particles` | **59.99 / 58.75 / 59.99** | 43.13 | 163.93 / 161.29 / 164.66 |
| `S2_mid_zoom`（分块切换前） | `0.25` | `chunk-particles` | **59.99 / 59.28 / 59.99** | 106.55 | 163.93 / 161.29 / 164.67 |
| `S3_birdseye_baked`（鸟瞰全图） | `0.085` | `baked-atlas` | **59.99 / 58.55 / 59.99** | 221.37 | 163.93 / 156.25 / 164.65 |
| `S4_empty_terrain`（空城满地形） | `0.55` | `chunk-particles` | **59.99 / 58.48 / 59.97** | 43.13 | 163.93 / 158.73 / 162.69 |

- 单张图集：`1024×1024`（远低于 `4096×4096` 上限）；预画分块图集：单张 `2048×2048`（每块 `128×128`）。
- 烘焙全部 256 块耗时：iPhone 13 Pro `212.78 ms`（均值 `0.83 ms/块`），估算显存 `26.92 MB`，运行全程 `wx.onMemoryWarning` 触发 **0 次**。

### 2. 交通分配（C2，4096 节点 / 18112 有向边）

| 方案 | Dijkstra 次数 | Node (Ryzen 9) | 桌面 Chrome | iPhone 13 Pro | 判定（目标 ≤ 2 s） |
| --- | ---: | ---: | ---: | ---: | --- |
| 标准 16×16（256 区 × 3 轮） | 768 | `467.55 ms`（单区 P95 `0.88 ms`） | `504.7 ms` | `3937.54 ms`（单区 P95 `5.97 ms`） | 超标（iPhone `3.94 s`） |
| 退路 A：256 区 × 2 轮 | 512 | `280.32 ms` | `315.0 ms` | `3055.69 ms` | 仍超标（iPhone `3.06 s`） |
| **退路 B：32×32（64 区 × 3 轮）** | **192** | **`118.67 ms`** | **`134.8 ms`** | **`1202.21 ms`** | **通过（iPhone `1.20 s`，推算中端安卓 `~0.48 s`）** |

### 3. 离线 8 小时补算（C3，20 游戏日 + 24 小时细算 + 1 次交通分配）

| 阶段 | Node (Ryzen 9) | iPhone 13 Pro | 占比（iPhone） |
| --- | ---: | ---: | ---: |
| 读档解压 + 重建格子/100 覆盖/3000 环境源 | `136.88 ms` | `917.31 ms` | 10.3% |
| 学历 480 游戏小时一次推进 | `3.07 ms` | `~16 ms` | 0.2% |
| 20 个日步（4 档找工作 + 3 水电 + 1 万楼判定） | `93.09 ms` | `1233.99 ms` | 13.9% |
| 24 个小时步（最后 1 游戏日细算） | `63.02 ms` | `958.83 ms` | 10.8% |
| 1 次交通分配（256 区×3 轮） | `469.02 ms` | `5743.23 ms` | **64.8%** |
| **合计（采用 256×3 交通）** | **`765.08 ms`** | **`8869.81 ms`** | 100% |
| **合计（采用 64×3 交通，采纳方案）** | **`~415 ms`** | **`~4329 ms`** | **连 iPhone 亦 ≤ 5 s** |

### 4. 满城存档大小（C4，1 万栋楼 + 2500 路段 + 4 万分配表 + 交通表）

| 布局 | 原始大小 | gzip 大小 | Node 编码 / 解码 | 判定（目标 300–600 KB） |
| --- | ---: | ---: | ---: | --- |
| 核心 CTSV v1（不含分配表与交通） | `807,858 B` | **`297.12 KB`** | `130.8 / 149.4 ms` | 基准 |
| 满城合并（朴素行式分配表+交通） | `1,411,378 B` | `739.42 KB` | `260.8 / 42.7 ms` | 超标 |
| **满城合并（按住宅排序列式差分）** | `1,335,154 B` | **`527.14 KB`** | `299.6 / 59.3 ms` | **通过** |

### 5. 跨引擎确定性金标准（C5）

| 模块 | Node / Chrome / iPhone 13 Pro 一致 SHA-256 | 结果 |
| --- | --- | :---: |
| `fixedMath` | `eb1e1de232a326e156dfedb71f0a51de38301ae01a40a4b118edca59aad31e79` | PASS |
| `saveCodec` | `01881aa44bf5702db2e14dca7815f251710a9522c9d64c180f55556a2f9572aa` | PASS |
| `syncVerify` | `e94f3e9e1b3ad5ad147179ec7dcb0a2c67e4cd377200952f54f4bbf4f115d578` | PASS |
| `terrainCodec` | `ecf5d45450e03011e769d3715e70abd418d864fbbcba2cca3df123b4426b49dd` | PASS |
| `traffic` | `22f54eccedee46e764a6a374bacb0ea7030e9ed784fea4bfa485c89f7a82bbdf` | PASS |
| `offlineCatchup` | `72ab49dace2ac90d8c0f3a7225e08a2f1de9ef69d7f4d5b3fb2400e39727a37f` | PASS |
| **`master`** | **`bc9150d7c6d2b07e60408cbacdb9ba8d290b4a88ef455e93cc9679f06c914592`** | **6/6 PASS** |

### 6. `wx.createWorker` 传类型数组往返耗时与 C6 边缘手势

- **Worker 往返 P50（iPhone 13 Pro）**：`4 KB = 0.48 ms`、`64 KB = 0.49 ms`、`512 KB = 0.63 ms`、`4 MB = 7.16 ms`（校验全部通过）。
- **边缘手势 C6（iPhone 13 Pro）**：在屏幕左右 ≤ 16 px 标尺带起手拖动画线 5 次，全部正常完成（`cancel = 0`、`hide = 0`）。

---

## 三、探针中发现的 3 个正式实现避坑点

1. **PixiJS v8 `ParticleContainer` 静态缓冲上传坑**：当 `dynamicProperties` 全设为 `false` 且通过构造函数 `particles` 传入粒子时，PixiJS v8 不会把 `_childrenDirty` 置为 `true`，导致静态顶点缓冲从未上传（画面空白）。`#28` 正式实现必须在静态 `ParticleContainer` 构造后显式调用一次 `.update()`。
2. **`wx.getPerformance().now()` 单位跨端不一致**：iPhone 13 Pro 实测返回**微秒**，微信开发者工具模拟器返回**毫秒**。正式 `apps/client/src/platform/wx/env.ts` 应优先读取 `globalThis.performance.now()` 或做启动期短时校准，避免时间倍率偏差 1000×。
3. **`wx.setClipboardData` 隐私限制**：未在微信公众平台后台隐私指引勾选剪贴板权限时会返回失败，正式界面应避免无声明依赖剪贴板。

---

## 四、复现命令

```bash
node spikes/phone-perf/build.mjs node
node spikes/phone-perf/dist/node/bench.mjs
node spikes/phone-perf/build.mjs client
node spikes/phone-perf/verify-web.mjs
# 微信真机：用微信开发者工具打开 spikes/phone-perf/dist/wx/ 并点击「预览」扫码运行
```
