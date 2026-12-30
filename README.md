# NeoteAI Data Viewer

双击 `index.html` 打开本地离线录制分析工作台，无需服务或网络。默认中文与浅色主题，可在页头切换语言与深浅主题。

## 核心能力与 3588 V3 适配

1. **导入与回放**：支持单个/多个 POSIX PAX TAR（完整支持 PAX `path` 与 >8 GiB `size` 扩展头、全局头与路径穿越拦截）以及已解压会话目录；支持 `h265_fmp4_continuous`（`video.mp4`）与 `h265_segmented`（`video.0.mp4`）。7 路固定相机按 `ego.camera`、左臂（鱼眼+双触觉）、右臂（鱼眼+双触觉）语义编排，支持 `3840×1080`（32:9）与 `1280×480`（8:3）双目拆分、暗光增亮、旋转/镜像、OSD 与主相机音轨。
2. **NeoteAI 3588 V3 硬件时钟质检**：自动解析 `meta/info.json`、`metadata.json`、`.sealed` 与 `meta/global_frame_manifest.jsonl`，展示 `valid_for_training`、采集档位（`60→60` / `60→30` / `30→30` 与 60 Hz Ego 16.711 ms 读出漂移提示）、`uvc_pts_scr` 硬件同步（使用 `device_span_ns` 与 5 ms 限值，消除跨芯片 7.4 ms 静态锁存偏移的误报）、单臂 Pose 覆盖率、IMU-DR 计数与逐相机 `pts_offset_ms`。
3. **联动曲线与单帧检视**：四张帧清单图与旧版 CSV/帧间隔曲线共用 uPlot 引擎，支持拖动定位、Shift+拖动同步缩放与双击重置。非对齐 CSV 按需延迟解析。按 **D** 打开单帧检视器查看诊断、时钟详情、Raw JSON、复制报告或导出拼接 PNG。
4. **触觉增强与 3588 双臂 3D 空间轨迹**：触觉差分/Turbo 伪彩热力采用 766 项 `Uint32Array` 查找表加速，支持自动选静帧基准与接触占比显示。3D 轨迹引擎原生 1:1 复刻 3588 控制台 `DualTracker3DStage`：自动识别 **Vive（右手系 Z 轴向上）** 与 **PICO（OpenXR Y 轴向上 + 控制器 3D 安装偏置）**，内置离线 WebGL PBR UMI 夹爪（随录制开合角实时张合、侧键点亮指示灯）与 HTC Vive Tracker 3.0 官方网格，支持回放累积/完整轨迹/滑动拖尾、双臂配色/速度热力/夹爪开合着色、世界坐标轴与单体坐标系开关、轨迹点击跳转、右手相对左手实时位姿与轨迹 CSV 导出（同时支持无视频的纯轨迹会话导入）。
5. **并行批量质检**：支持目录与批量 TAR 扫描，通过可复用 Worker 池并行读取帧清单，点击行按需加载视频，支持筛选、排序、人工打标（IndexedDB + localStorage）与 CSV/JSON 导出。
6. **触觉三维力解析与同步曲线（20/30N 模型）**：
   - **纯离线查看**：自动读取各触觉通道目录下已有的 `force.csv` / `force_best4.csv` / `video_best4.csv`，在 uPlot 联动区新增「触觉力 (N)」曲线（支持切换 `Fz / |Shear| / Fx / Fy`）、画面实时角标与 `D` 键单帧检视。
   - **本地一键推理**：运行 `npm start` 启动本地服务后，在触觉工具栏选择模型（`best4` / `best20`）并点击「解析触觉力」，通过 `tools/serve.mjs` 桥接 `tools/tactile_infer/infer_bridge.py` 逐路计算并自动缓存至 IndexedDB，支持复用当前选定的静帧基准、单路镜像/旋转设置及一键导出对齐 CSV。需准备含 `torch`、`torchvision`、`opencv-python`、`PyYAML` 的 Python 环境（优先自动探测 `tools/tactile_infer/.venv` 或环境变量 `TACTILE_PYTHON`）。
7. **3588 局域网在线直连查看**：运行 `启动工作台.bat` 或 `npm start` 后，页头自动通过 mDNS（`_neoteai._tcp.local.`）+ 局域网扫描 + 节点互发现探测在线 RK3588 板卡（如 `69号板`、`201号板`），并支持「+ 手动连IP」持久化保存与「本地文件」一键切换。点击板卡即可浏览会话列表（支持搜索与按时间/时长排序），点击会话无需整包下载即可通过 HTTP Range 流式同步回放 7 路视频、流式提取帧清单与元数据并完整复用硬件时钟质检、uPlot 曲线、3D 双臂轨迹、单帧检视、触觉力推理与一键下载 TAR。直接双击 `index.html` 仍可纯离线使用。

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

源码模块化拆分：`index.html`、`app.css`、`core.js`、`manifest-worker.js`、`spatial-math.js`、`spatial-webgl.js`、`spatial-stage.js`、`panels.js`、`app.js`，第三方与网格离线资产位于 `vendor/`。

```powershell
npm run typecheck
npm run build
npm test
npm run bench
```
