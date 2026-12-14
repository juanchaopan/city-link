# Issue #31 视觉比对证据（D5 / E1 / E2 / E6 / E12 / C3 / F4 / F4a / F4b）

本目录归档 Issue #31（`feat: 分区、楼和人`）经 Playwright 官方 Docker 容器（Chromium Linux）渲染并由 AI 对照 `.docs/design/ui-screens/` 确认设计稿逐张比对通过的 9 张视觉快照基线。

| 画面 | 对应确认设计稿 | 比对截图 | 比对结论 |
| --- | --- | --- | --- |
| D5 划区与改规划 | `.docs/design/ui-screens/D5.jpg` | `screen-D5.png` | 顶部返回+住宅区胶囊+资金格、第三行低/中（高亮）/高（带锁）、右侧四根实时需求条、绿虚影+5 格坡地淡化+异类楼红框+价格/征收气泡+底栏 ✕/✓，布局字段与设计稿一致 |
| E1 点住宅气泡 | `.docs/design/ui-screens/E1.jpg` | `screen-E1.png` | 品种名「多层公寓 ★★」+满意度笑脸、人数、五服务暗显 + 蓝水滴/黄闪电亮显 + 燃气暗显、学历四色条、右下青色「车+路线」按钮、选中楼描金边，一致 |
| E2 点工业/办公气泡 | `.docs/design/ui-screens/E2.jpg` | `screen-E2.png` | 品种名「食品厂 ★☆」+右侧灰色虚线圈缺码头图标、岗位 `112 / 130` + 污染图标、销往说明、右下青色「车+路线」按钮、选中楼描金边，一致 |
| E6 点农田气泡 | `.docs/design/ui-screens/E6.jpg` | `screen-E6.png` | 「稻田 ★」+每日产量「每天 240」、无按钮、整片农田描金边（邻田不描），一致 |
| E12 空分区格气泡 | `.docs/design/ui-screens/E12.jpg` | `screen-E12-zone.png` | 「住宅用地」+ 横向缺水/缺电/需求短图标方框 + 同块空分区轮廓高亮，一致 |
| C3 人口小卡 | `.docs/design/ui-screens/C3.jpg` | `screen-C3.png` | 深青顶栏总人口与每小时变化、全城学历四色条、1★/2★ 人数与岗位双条、空公文包失业数、青色「看地图 ›」按钮，一致 |
| F4 人口和岗位视图 | `.docs/design/ui-screens/F4.jpg` | `screen-F4.png` | 无资金栏、左上返回+「人口岗位 ▾」+ 5 个圆形分项按钮、住宅橙色人口柱、左下人口缩小卡与学历四色条，一致 |
| F4a 学历分项 | `.docs/design/ui-screens/F4a.jpg` | `screen-F4a.png` | 住宅按主导学历四色着色、左下人口缩小卡、右下四色图例胶囊，一致 |
| F4b 商场分项 | `.docs/design/ui-screens/F4b.jpg` | `screen-F4b.png` | 冻结 600 ms 峰值帧：商场按星着色+星标、就近有商场住宅青绿、缺失住宅橙色闪烁峰值、左下商场与覆盖图例胶囊，一致 |

注：既有 27 张基线中，仅 `D3` 与 `D9` 因接入 2.5D 模块化 `BuildingLayer` 将原无几何示范建筑实体化为带红框建筑而合理更新，其余 25 张 0 像素变动。
