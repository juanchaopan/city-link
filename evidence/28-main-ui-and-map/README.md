# #28 主界面和地图视觉比对证据

本目录归档 Issue #28 在 Playwright 官方 Docker 容器（`mcr.microsoft.com/playwright:v1.65.2-noble`）中生成的最终视觉快照及与 `.docs/design/ui-screens/` 确认效果图的比对结果：

- `screen-city-chromium-linux.png` ↔ `B1a.jpg` / `B1.jpg`：通过（16×16 分块地图、河流、顶栏第一/二行、右侧信封与我的城市、底栏三按钮含金星与回到全城）
- `screen-G4-chromium-linux.png` ↔ `G4.jpg`：通过（左上本城与东邻 4 倍降采样 64×64 灰阶地形、河流、双高速与带轨枕虚线铁路、半城边界虚线与 `北岭 · Lv8` 浮标）
- `screen-S1-chromium-linux.png` ↔ `S1.jpg`：通过（`no_friends`、`no_history`、`empty_mail`、`empty_list` 四类空状态）
- `screen-S4-chromium-linux.png` ↔ `S4.jpg`：通过（整屏骨架 + 居中静态转圈、整屏失败断线重试、异步按钮转圈与失败回原样）
- `screen-n2-optional-chromium-linux.png` / `screen-n3-maintenance-chromium-linux.png` / `screen-city-sync-pending-chromium-linux.png` / `gallery-chromium-linux.png`：均与新版主界面对齐，16/16 像素回归通过。
