# Issue #41 视觉比对证据

对照已确认效果图（\.docs/design/ui-screens/A3.jpg\、\A3b.jpg\、\A3c.jpg\）与 \.docs/design/onboarding.md\ 在 Playwright 官方容器内截取并逐项核验：

| 截图 | 对照基准 | 核验结论 |
| --- | --- | --- |
| \screen-onboarding-a3-step1-chromium-linux.png\ | A3.jpg + onboarding.md 1.1 | 暗色遮罩挖空底栏“建造”与右侧信封正下方“跳过”（第二行不变），底部羊皮纸向导条 5 段进度与脉冲手指、建筑师头像绘制清晰无伪影 |
| \screen-onboarding-a3-skip-confirm-chromium-linux.png\ | A3.jpg 标注 ④ | 右上羊皮纸跳过二次确认卡（标题“跳过新手引导?”、副标题“设置里可以重看”、绿“接着学”+青“跳过”） |
| \screen-onboarding-a3c-road-guide-chromium-linux.png\ | A3c.jpg | 建造模式顶条 + 离通航河最近平地推荐路线虚影 + 居中拖动手指 + “画到别处也算”文案 |
| \screen-onboarding-a3b-step5-chromium-linux.png\ | A3b.jpg | 无遮罩自由建造 + 左上目标小签（楼 ✓ › 金币 ✓ › Lv2 ○）+ 发光徽章手指 + 4 绿 1 金进度条 |
| \screen-onboarding-outro-k0-chromium-linux.png\ | onboarding.md 1.5 | 结束动效关键帧 0.0：2 级城起航拉远起点，底栏建造亮金色小星（2 级码头“新”角标） |
| \screen-onboarding-outro-k5-chromium-linux.png\ | onboarding.md 1.5 | 结束动效关键帧 0.5：镜头拉远、货船带白色船尾水纹沿通航河中段航行 |
| \screen-onboarding-outro-k10-chromium-linux.png\ | onboarding.md 1.5 | 结束动效关键帧 1.0：全城概览视角收尾，货船驶离，准备触发 B5 订阅授权 |
| \screen-onboarding-first-connect-chromium-linux.png\ | onboarding.md 1.3 + G2.jpg | 首次“去接上” G2 气泡上方轻引导提示条（带 × 关闭）+ 手指指向“去接上”按钮 + 主路网淡金高亮 |
