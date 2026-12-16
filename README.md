# NeoteAI Data Viewer

双击 `index.html` 打开本地离线录制分析工作台，无需服务或网络。默认中文与浅色主题，可在页头切换语言与深浅主题。

## 核心能力与 3588 V3 适配

1. **导入与回放**：支持单个/多个 POSIX PAX TAR（完整支持 PAX `path` 与 >8 GiB `size` 扩展头、全局头与路径穿越拦截）以及已解压会话目录；支持 `h265_fmp4_continuous`（`video.mp4`）与 `h265_segmented`（`video.0.mp4`）。7 路固定相机按 `ego.camera`、左臂（鱼眼+双触觉）、右臂（鱼眼+双触觉）语义编排，支持 `3840×1080`（32:9）与 `1280×480`（8:3）双目拆分、暗光增亮、旋转/镜像、OSD 与主相机音轨。
2. **NeoteAI 3588 V3 硬件时钟质检**：自动解析 `meta/info.json`、`metadata.json`、`.sealed` 与 `meta/global_frame_manifest.jsonl`，展示 `valid_for_training`、采集档位（`60→60` / `60→30` / `30→30` 与 60 Hz Ego 16.711 ms 读出漂移提示）、`uvc_pts_scr` 硬件同步（使用 `device_span_ns` 与 5 ms 限值，消除跨芯片 7.4 ms 静态锁存偏移的误报）、单臂 Pose 覆盖率、IMU-DR 计数与逐相机 `pts_offset_ms`。
3. **联动曲线与单帧检视**：四张帧清单图与旧版 CSV/帧间隔曲线共用 uPlot 引擎，支持拖动定位、Shift+拖动同步缩放与双击重置。非对齐 CSV 按需延迟解析。按 **D** 打开单帧检视器查看诊断、时钟详情、Raw JSON、复制报告或导出拼接 PNG。
4. **触觉增强与 3D 空间**：触觉差分/Turbo 伪彩热力采用 766 项 `Uint32Array` 查找表加速，支持自动选静帧基准与接触占比显示。3D Pose 与 IMU 姿态按需加载本地 Three.js（支持 WebGL 上下文丢失降级）。
5. **并行批量质检**：支持目录与批量 TAR 扫描，通过可复用 Worker 池并行读取帧清单，点击行按需加载视频，支持筛选、排序、人工打标（IndexedDB + localStorage）与 CSV/JSON 导出。

## 快捷键

| 按键 | 操作 |
| --- | --- |
| Space | 播放 / 暂停 |
| ← / → (Shift) | 步进 1 帧 / 10 帧 |
| , / . | 上一帧 / 下一帧 |
| [ / ] | 上一个 / 下一个异常帧 |
| I / O / L | 设置 A / B，开关循环 |
| D | 开关单帧检视器 |
| 1 / 2 / 3 | 标记合格 / 待复核 / 废弃（无清单时 1–7 聚焦相机） |
| F / Esc / ? | 全屏 / 关闭弹窗 / 快捷键 |

## 架构与验证

源码精简为 6 个文件：`index.html`、`app.css`、`core.js`、`manifest-worker.js`、`panels.js`、`app.js`，第三方离线依赖位于 `vendor/`。

```powershell
npm run typecheck
npm run build
npm test
npm run bench
```
