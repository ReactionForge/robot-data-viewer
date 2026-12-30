# 20/30N 录像推理（best20 / best4）

这是 **20/30N** 力估计离线推理包。输入是已经录好的视频，由你自己填写路径。  
本包不含 100N 模型，不要和 `infer_100.zip` 混用。

两套模型：

| 名称 | 适用 | 权重 | 列增益 |
|------|------|------|--------|
| **best4**（默认） | 当前 30N 推荐 | Fz `PSP_divgray_fz20_grid3_lmr_colgain_mask_20261208_valloss_0.0023` + Shear `PSP_uv_shear20_lmr_bal_valloss_0.0031` | Fz 用 `column_gain_plate5_mask_l20_img.npy`；Shear 在 Fz&lt;10N 用 `column_gain_plate5_mask.npy`，Fz≥10N 用 `column_gain_plate5.npy` |
| **best20** | 20/30N side14 BEST | Fz `PSP_divgray_fz20_grid3_lmr_side14_valloss_0.0017` + Shear `PSP_uv_shear20_lmr_side14_valloss_0.0022` | 全程 `column_gain_plate5.npy` |

量程：shear ≤ 10 N；Fz ∈ [0, 31.3]。

## 环境

```bash
conda activate pressure
pip install -r requirements.txt
```

需要能跑 PyTorch 的环境。有 NVIDIA GPU 会自动用 CUDA，没有则走 CPU（会慢一些）。

`run_infer.sh` 会优先用当前环境的 `python`；若当前环境没有 torch，会再尝试本机的 `pressure` 环境。

## 怎么用

先解压，进入能看到 `run_infer.sh`、`infer_video.py` 的目录：

```bash
unzip infer.zip
cd infer
```

### 1. 交互输入（推荐）

Linux / macOS：

```bash
bash run_infer.sh
```

Windows：双击 `run_infer.bat`，或在该目录打开命令行后运行 `run_infer.bat`。

按提示操作：

1. 输入已经录好的视频路径（可把文件拖进终端；路径有空格请加引号）
2. 选择模型：`best4` / `best20` / `both`
3. 如果视频是左右拼接（例如 1280x360），再选 `left` 或 `right`

### 2. 直接指定视频

```bash
bash run_infer.sh /path/to/clip.mp4 --preset best4
bash run_infer.sh /path/to/clip.mp4 --preset best20
bash run_infer.sh /path/to/clip.mp4 --preset both
```

Windows：

```bat
run_infer.bat D:\videos\clip.mp4 --preset best4
```

也可以：

```bash
python infer_video.py --video /path/to/clip.mp4 --preset best4
```

## 录像要求

- 支持常见格式：`.mp4` `.avi` `.mov` `.mkv` 等
- 推荐分辨率：`640x360` 或 `640x480`（与采集时一致）
- 左右拼接画面（如 `1280x360`）会自动裁一半，可用 `--side left` 或 `--side right`
- 其他分辨率会缩放到最接近的 640x360 / 640x480，再做鸟瞰矫正
- **视频开头必须空载**：默认前 20 帧做背景，随后 10 帧做零点。开头如果已经按压，力值会偏

如果视频已经是矫正后的鸟瞰图，加 `--no-correct`。

## 输出

结果写在 `outputs/`：

- `{视频名}_best4.csv` 或 `{视频名}_best20.csv`
- 列：`frame, time_s, fx, fy, fz, shear, preset`（力的单位是牛顿）

加 `--save-video` 会再写一份叠加了力值的预览视频。

加 `--no-show` 不弹窗，只写 CSV。无显示器时程序会自动改成不弹窗。

## 弹窗按键

| 按键 | 作用 |
|------|------|
| `q` / `Esc` | 提前结束，已算完的帧仍会写入 CSV |

窗口：`raw` · `camera` · `flow` · `arrows` · `force`

## 常用参数

```bash
python infer_video.py --video clip.mp4 --preset best4 --no-show
python infer_video.py --video clip.mp4 --preset both --save-video
python infer_video.py --video clip.mp4 --preset best20 --side right
python infer_video.py --video clip.mp4 --cpu --no-show
python infer_video.py --video clip.mp4 --bg-frames 20 --zero-frames 10
```

## 处理流程（与实时推理一致）

鸟瞰矫正 → 轻度去噪 → 灰度均值拉到 105 → 右侧 `main_mask.png` → DIS 光流 → feat4 → 列增益 → shear / Fz 双头 → 分解 Fx/Fy → 空载校零

## 注意

- 这是 20/30N 包，量程按 30N 配置，不要拿来跑 100N
- `best20` 与 `best4` 的权重和增益已经配对，不要自行交叉替换
- 默认开启右侧 mask
