# Issue #32 视觉对比证据报告

本目录归档 Issue #32（`feat: 公共服务、水电燃气、满意度和奖励建筑`）在 Playwright 官方锁定版本 Docker 容器（Chromium）中生成的全部新增及关键联动画面截图，已由开发与审查代理逐屏对照 `.docs/design/ui-screens/` 对应已确认效果图核验通过。

## 逐屏核对清单

| 页面编号 | 归档截图 | 对照设计效果图 | 核对结论 |
| --- | --- | --- | --- |
| C4 | `screen-C4.png` | `.docs/design/ui-screens/C4.jpg` | 通过（中央大表情与五档固定词、9 项因素三档绿/红箭头、Lv1 隐藏未解锁项、顶栏与小卡一致） |
| D2 / D2b | `screen-D2.png`, `screen-D2b.png` | `.docs/design/ui-screens/D2.jpg`, `D2b.jpg` | 通过（公共服务/水电燃气/公园垃圾/奖励建筑托盘、本气候过滤、奖励建筑四态卡片与“新”标签） |
| D6 | `screen-D6.png` | `.docs/design/ui-screens/D6.jpg` | 通过（放公共服务虚影、合法格亮起、金色覆盖圈预览、价格与日维护费气泡、自动联开 F2） |
| E1 | `screen-E1.png` | `.docs/design/ui-screens/E1.jpg` | 通过（五种公共服务与水电燃气亮/暗图标接入真实 `buildingServiceFlags`） |
| E4 | `screen-E4.png` | `.docs/design/ui-screens/E4.jpg` | 通过（公共服务建筑名、覆盖人数、日维护费、三档全城预算拨钮与金色虚线覆盖圈） |
| E7 | `screen-E7.png` | `.docs/design/ui-screens/E7.jpg` | 通过（水电燃气厂种类与罗马级数、容量进度条与数字、日维护费与受供楼高亮） |
| E11 | `screen-E11.png` | `.docs/design/ui-screens/E11.jpg` | 通过（奖励建筑奖杯图标、作用简述、日维护费、游客建筑每日游客数与范围圈） |
| E12（公园/垃圾） | `screen-E12-park.png`, `screen-E12-waste.png` | `.docs/design/ui-screens/E12.jpg` | 通过（公园环境加分/维护费/未连路标签；垃圾容量环、处理人数/总容量、超载琥珀告警色） |
| F0 | `screen-F0.png` | `.docs/design/ui-screens/F0.jpg` | 通过（八视图托盘，锁定项带锁与 12px `LvN` 令牌字号） |
| F2 / F2a / F2b | `screen-F2.png`, `screen-F2a.png`, `screen-F2b.png` | `.docs/design/ui-screens/F2.jpg`, `F2a.jpg`, `F2b.jpg` | 通过（覆盖圈、青绿/橙闪、学校三色、垃圾容量环与左上全城处理率条） |
| F3 | `screen-F3.png` | `.docs/design/ui-screens/F3.jpg` | 通过（水电燃气蓝/灰闪与缺失图标、厂同心波纹、Lv1–3 未解锁燃气不误标缺气） |
| F5 | `screen-F5.png` | `.docs/design/ui-screens/F5.jpg` | 通过（住宅头顶五档表情与五色底圈及图例，已修复 PixiJS v8 `arc()` 飞线） |
| F6 | `screen-F6.png` | `.docs/design/ui-screens/F6.jpg` | 通过（绿到褐综合环境着色、64 源上限污染/噪音/尾气波纹与图例） |
