#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""split 实时推理：shear←[u,v] + Fz←[div,gray]。

用法（仓库根目录）:
  conda activate pressure
  python -m new_train_split.infer --camera /dev/video0

按键: q 退出 | r 校零并重新采空载零点
"""
from __future__ import annotations

import argparse
import platform
import sys
import threading
import time
from pathlib import Path
from typing import Tuple

import cv2
import numpy as np
import torch
import yaml

_ROOT = Path(__file__).resolve().parents[1]
_NEW = Path(__file__).resolve().parent
S3_DIR = Path("/home/xinzhi/桌面/s3.0")
for p in (str(_ROOT), str(S3_DIR)):
    if p not in sys.path:
        sys.path.insert(0, p)

from niaokan import NiaokanCorrector, parse_res_arg  # noqa: E402

from new_train_split_20_test.utils.column_gain import (  # noqa: E402
    apply_column_gain_chw,
    load_column_gain_cfg,
)
from new_train_split_20_test.utils.contact_lmr import (  # noqa: E402
    apply_right_boost_chw,
    contact_response_hw,
)
from new_train_split_20_test.utils.features import build_extra, concat_feat4  # noqa: E402
from new_train_split_20_test.utils.model import ForcePSPNet  # noqa: E402

IS_WINDOWS = platform.system() == "Windows"
IS_LINUX = platform.system() == "Linux"
DEFAULT_CAMERA = "0" if IS_WINDOWS else "/dev/video0"
DEFAULT_CAPTURE_SIZE = (640, 360)
FLOW_SIZE = (640, 360)
CAPTURE_FPS = 15
FLOW_DEADZONE = 0.05
ZERO_FRAMES = 10
MEDIAN_WINDOW = 5
# 对齐 code(1).py：轻微高斯去噪 + 多帧平均背景
DIFF_BLUR = 1.5
BG_FRAMES = 20
# 与 Dataset/sensor0/main.py / image_post_masked 同一张右侧曲线 mask
# 交付包根目录 main_mask.png 优先，否则回退 Dataset 路径
def _default_mask_path() -> Path:
    pkg_root = Path(__file__).resolve().parents[1]
    cands = (
        pkg_root / "main_mask.png",
        Path(__file__).resolve().parent / "main_mask.png",
        Path("/home/xinzhi/Dataset/sensor0/main_mask.png"),
    )
    for p in cands:
        if p.is_file():
            return p
    return cands[0]


DEFAULT_MASK_PATH = _default_mask_path()


def denoise_bgr(img: np.ndarray) -> np.ndarray:
    """差分前轻微高斯模糊，压颗粒噪声（对齐 code(1).py blur_f）。"""
    if DIFF_BLUR <= 0:
        return img
    out = cv2.GaussianBlur(img.astype(np.float32), (0, 0), DIFF_BLUR)
    return np.uint8(np.clip(np.rint(out), 0, 255))


def average_bgr(frames: list) -> np.ndarray:
    acc = None
    for f in frames:
        x = f.astype(np.float32)
        acc = x if acc is None else acc + x
    return np.uint8(np.clip(np.rint(acc / max(len(frames), 1)), 0, 255))


def load_keep_mask(path: Path) -> np.ndarray:
    """加载 main_mask.png：255=保留，0=右侧遮掉。"""
    keep = cv2.imread(str(path), cv2.IMREAD_GRAYSCALE)
    if keep is None:
        raise FileNotFoundError(f"未找到 mask: {path}")
    return keep


def apply_keep_mask(img: np.ndarray, keep: np.ndarray | None) -> np.ndarray:
    """对齐 main.py：mask==0 区域置 0。"""
    if keep is None:
        return img
    if img.shape[:2] != keep.shape[:2]:
        keep = cv2.resize(keep, (img.shape[1], img.shape[0]), interpolation=cv2.INTER_NEAREST)
    out = img.copy()
    out[keep == 0] = 0
    return out


def shift_bgr_x(img: np.ndarray, dx: int) -> np.ndarray:
    """临时测试：水平平移，空出区域填黑。dx>0 右移，dx<0 左移。"""
    dx = int(dx)
    if dx == 0 or img is None or img.size == 0:
        return img
    out = np.zeros_like(img)
    w = img.shape[1]
    if abs(dx) >= w:
        return out
    if dx > 0:
        out[:, dx:] = img[:, : w - dx]
    else:
        out[:, : w + dx] = img[:, -dx:]
    return out


class NoiseGate:
    def __init__(self):
        self.baseline = np.zeros(3, np.float32)
        self.threshold = np.array([0.1, 0.1, 0.1], dtype=np.float32)
        self.history: list[np.ndarray] = []
        self.ready = False

    def set_zero(self, samples) -> None:
        values = np.asarray(samples, dtype=np.float32)
        self.baseline = values.mean(axis=0)
        self.threshold = np.array([0.1, 0.1, 0.1], dtype=np.float32)
        self.history = []
        self.ready = True

    def reset(self) -> None:
        self.history = []
        self.ready = False

    def apply(self, fx: float, fy: float, fz: float, flow_norm: float):
        value = np.array([fx, fy, fz], dtype=np.float32) - self.baseline
        if flow_norm < FLOW_DEADZONE:
            value[0] = 0.0
            value[1] = 0.0
        for i in range(3):
            if abs(float(value[i])) < float(self.threshold[i]):
                value[i] = 0.0
        self.history.append(value)
        self.history = self.history[-MEDIAN_WINDOW:]
        out = np.median(np.stack(self.history, axis=0), axis=0)
        return float(out[0]), float(out[1]), float(out[2])


def _valloss(p: Path) -> float:
    try:
        return float(p.name.rsplit("_", 1)[-1])
    except ValueError:
        return 1e9


def find_ranked(models_root: Path, prefix: str, rank: int = 1) -> Path:
    """按 valloss 升序取第 rank 名（1=最好，2=次好）。"""
    cands = [
        p for p in models_root.glob(f"{prefix}_valloss_*")
        if p.is_dir() and (p / "model.pth").is_file()
    ]
    if not cands:
        raise FileNotFoundError(f"未找到 {prefix}_valloss_* 于 {models_root}")
    ranked = sorted(cands, key=_valloss)
    idx = max(1, int(rank)) - 1
    if idx >= len(ranked):
        raise FileNotFoundError(
            f"{prefix} 只有 {len(ranked)} 个模型，无法取第 {rank} 名"
        )
    return ranked[idx]


def load_cfg(model_dir: Path) -> dict:
    with (model_dir / "config.yaml").open("r", encoding="utf-8") as f:
        return yaml.safe_load(f)


def load_net(model_dir: Path, device: torch.device) -> Tuple[ForcePSPNet, dict]:
    cfg = load_cfg(model_dir)
    mcfg = cfg.get("model", {})
    ch = list(cfg.get("feat_channels") or [])
    in_ch = int(mcfg.get("in_channels", len(ch) or 2))
    pool_hw = mcfg.get("pool_hw", 1)
    if isinstance(pool_hw, list):
        pool_hw = tuple(int(x) for x in pool_hw)
    net = ForcePSPNet(
        in_channels=in_ch,
        num_force_outputs=1,
        pretrained_backbone=bool(mcfg.get("pretrained_backbone", False)),
        pool_hw=pool_hw,
    ).to(device)
    state = torch.load(model_dir / "model.pth", map_location=device)
    if isinstance(state, dict) and "state_dict" in state:
        state = state["state_dict"]
    net.load_state_dict(state)
    net.eval()
    return net, cfg


def denorm_shear(norm: float, data_cfg: dict) -> float:
    return max(float(norm) * float(data_cfg["shear_max"]), 0.0)


def denorm_fz(norm: float, data_cfg: dict) -> float:
    fz_max = float(data_cfg["fz_max"])
    fz_min = float(data_cfg.get("fz_min", 0.0))
    return max(float(norm) * (fz_max - fz_min) + fz_min, 0.0)


def decompose_shear(flow: np.ndarray, shear: float, gray_diff: np.ndarray = None) -> Tuple[float, float, float]:
    """用接触区加权光流方向拆解 shear → Fx, Fy。

    gray_diff 显著的地方是接触区，用 |gray_diff| 做权重；
    若权重太小（无明显接触）退化为整场平均。
    """
    u_map = np.asarray(flow[..., 0], dtype=np.float32)
    v_map = np.asarray(flow[..., 1], dtype=np.float32)

    if gray_diff is not None:
        w = np.abs(np.asarray(gray_diff, dtype=np.float32))
        w_sum = float(w.sum())
        if w_sum > 1e-6:
            u = float((u_map * w).sum() / w_sum)
            v = float((v_map * w).sum() / w_sum)
        else:
            u, v = float(u_map.mean()), float(v_map.mean())
    else:
        u, v = float(u_map.mean()), float(v_map.mean())

    norm = float(np.hypot(u, v))
    s = abs(float(shear))
    if s <= 1e-8 or norm < 1e-4:
        return 0.0, 0.0, norm
    return s * u / norm, s * v / norm, norm


# cv2.VideoCapture 不能挂自定义属性；旁路记录「期望原生」分辨率
_CAP_NATIVE_WH: dict[int, tuple[int, int]] = {}


def _cap_native_wh(cap) -> tuple[int, int]:
    return _CAP_NATIVE_WH.get(id(cap), DEFAULT_CAPTURE_SIZE)


def _apply_native_format(cap, width: int, height: int, fps: int) -> None:
    """UVC/MJPG 下协商原生分辨率（不做软件缩放）。"""
    cap.set(cv2.CAP_PROP_BUFFERSIZE, 1)
    cap.set(cv2.CAP_PROP_FOURCC, cv2.VideoWriter_fourcc(*"MJPG"))
    cap.set(cv2.CAP_PROP_FRAME_WIDTH, int(width))
    cap.set(cv2.CAP_PROP_FRAME_HEIGHT, int(height))
    if IS_LINUX and fps > 0:
        cap.set(cv2.CAP_PROP_FPS, fps)


def read_camera(cap) -> tuple[bool, np.ndarray | None]:
    """cap.read；尺寸必须已是原生目标，否则丢弃该帧。"""
    ok, fr = cap.read()
    if not ok or fr is None:
        return ok, fr
    tw, th = _cap_native_wh(cap)
    h, w = fr.shape[:2]
    if (w, h) != (int(tw), int(th)):
        return False, None
    return True, fr


def open_camera(camera: str, width: int, height: int, fps: int, exposure_ms: float = 2.0):
    # OpenCV 部分版本用 /dev/videoX 路径会报 can't capture by name，统一转成索引
    cam = str(camera).strip()
    if cam.startswith("/dev/video") and cam[len("/dev/video"):].isdigit():
        idx = int(cam[len("/dev/video"):])
    elif cam.isdigit():
        idx = int(cam)
    else:
        idx = cam

    # 必须 V4L2 才能稳协商 MJPG 640x360；不要静默回退到错误后端
    if IS_LINUX and isinstance(idx, int):
        cap = cv2.VideoCapture(idx, cv2.CAP_V4L2)
    else:
        cap = cv2.VideoCapture(idx)
    if not cap.isOpened():
        print(f"无法打开相机: {camera} (解析为 {idx})", file=sys.stderr)
        print("提示: 采集节点一般是偶数 /dev/video0（video1 常为 metadata）", file=sys.stderr)
        return None, None

    _apply_native_format(cap, width, height, fps)
    if exposure_ms and exposure_ms > 0:
        abs_units = max(1, int(round(exposure_ms / 0.1)))
        cap.set(cv2.CAP_PROP_AUTO_EXPOSURE, 1.0)
        cap.set(cv2.CAP_PROP_EXPOSURE, float(abs_units))
        # 曝光改动后重新钉死分辨率，避免被驱动打回 640x480
        _apply_native_format(cap, width, height, fps)
        for _ in range(5):
            cap.read()

    frame = None
    for attempt in range(8):
        ok, fr = cap.read()
        if not ok or fr is None:
            continue
        h, w = fr.shape[:2]
        if (w, h) == (int(width), int(height)):
            frame = fr
            break
        # 再钉一次原生格式
        _apply_native_format(cap, width, height, fps)
        print(
            f"原生协商中… 目标 {width}x{height}，当前帧 {w}x{h} (try {attempt+1})",
            flush=True,
        )

    if frame is None:
        got_w = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH) or 0)
        got_h = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT) or 0)
        print(
            f"无法拉到原生 {width}x{height}（prop={got_w}x{got_h}）。"
            f"请确认相机支持该档，并用采集节点（如 --camera 0）",
            file=sys.stderr,
        )
        cap.release()
        return None, None

    _CAP_NATIVE_WH[id(cap)] = (int(width), int(height))
    print(f"拉流原生 {width}x{height} (MJPG)", flush=True)
    return cap, frame


class CaptureThread:
    def __init__(self, cap, drain=1, frame_size: tuple[int, int] | None = None):
        self.cap = cap
        self.drain = drain
        wh = frame_size or _cap_native_wh(cap)
        self.frame_size = (int(wh[0]), int(wh[1]))
        self.lock = threading.Lock()
        self.frame = None
        self.seq = 0
        self.running = True
        self.fps = 0.0
        self._t0 = time.perf_counter()
        self._n = 0
        self._size_warn = 0
        self.th = threading.Thread(target=self._loop, daemon=True)
        self.th.start()

    def _loop(self):
        tw, th = self.frame_size
        while self.running:
            for _ in range(max(self.drain - 1, 0)):
                self.cap.grab()
            ok, fr = self.cap.read()
            if not ok or fr is None:
                time.sleep(0.005)
                continue
            h, w = fr.shape[:2]
            if (w, h) != (tw, th):
                # 不软件缩放；丢帧并尝试重新协商
                self._size_warn += 1
                if self._size_warn <= 3 or self._size_warn % 60 == 0:
                    print(
                        f"丢弃非原生帧 {w}x{h}（要 {tw}x{th}）",
                        file=sys.stderr,
                        flush=True,
                    )
                _apply_native_format(self.cap, tw, th, 0)
                continue
            with self.lock:
                self.frame = fr
                self.seq += 1
            self._n += 1
            now = time.perf_counter()
            if now - self._t0 >= 1.0:
                self.fps = self._n / (now - self._t0)
                self._n = 0
                self._t0 = now

    def read(self, last_seq: int):
        with self.lock:
            if self.frame is None or self.seq == last_seq:
                return False, None, last_seq, self.fps
            return True, self.frame.copy(), self.seq, self.fps

    def stop(self):
        self.running = False
        self.th.join(timeout=1.0)


def create_dis():
    return cv2.DISOpticalFlow_create(cv2.DISOPTICAL_FLOW_PRESET_MEDIUM)


TARGET_GRAY_MEAN = 105.0


def pull_mean_gray(bgr: np.ndarray, target: float = TARGET_GRAY_MEAN, mask: np.ndarray | None = None) -> np.ndarray:
    """若灰度均值 ≠ target，按比例拉到 target（整图乘 scale，再 clip 到 0–255）。"""
    g = to_gray(bgr).astype(np.float32)
    if mask is not None:
        m = mask > 127 if mask.dtype != bool else mask
        if m.shape[:2] != g.shape[:2]:
            m = cv2.resize(m.astype(np.uint8), (g.shape[1], g.shape[0]), interpolation=cv2.INTER_NEAREST) > 0
        vals = g[m]
        mean = float(vals.mean()) if vals.size else float(g.mean())
    else:
        mean = float(g.mean())
    if mean < 1e-3:
        return bgr
    if abs(mean - float(target)) < 0.5:
        return bgr
    scale = float(target) / mean
    out = np.clip(bgr.astype(np.float32) * scale, 0, 255).astype(np.uint8)
    return out


def overlay_circle_gray(
    bgr: np.ndarray,
    *,
    step: int = 48,
    radius_ratio: float = 0.42,
    font_scale: float = 0.35,
) -> np.ndarray:
    """在原图上画圆，并把圆内采样点的灰度值打印出来。"""
    out = np.ascontiguousarray(bgr.copy())
    h, w = out.shape[:2]
    cx, cy = w // 2, h // 2
    r = int(min(w, h) * float(radius_ratio))
    gray = to_gray(out)
    cv2.circle(out, (cx, cy), r, (0, 255, 255), 1, cv2.LINE_AA)
    cv2.drawMarker(out, (cx, cy), (0, 255, 255), cv2.MARKER_CROSS, 12, 1)
    r2 = r * r
    for y in range(cy - r, cy + r + 1, max(8, int(step))):
        for x in range(cx - r, cx + r + 1, max(8, int(step))):
            if (x - cx) * (x - cx) + (y - cy) * (y - cy) > r2:
                continue
            if not (0 <= x < w and 0 <= y < h):
                continue
            v = int(gray[y, x])
            cv2.putText(
                out, str(v), (x - 10, y + 4),
                cv2.FONT_HERSHEY_SIMPLEX, float(font_scale), (0, 255, 0), 1, cv2.LINE_AA,
            )
    # 圆心灰度
    if 0 <= cy < h and 0 <= cx < w:
        cv2.putText(
            out, f"c={int(gray[cy, cx])}", (cx + 8, cy - 8),
            cv2.FONT_HERSHEY_SIMPLEX, 0.5, (0, 255, 255), 1, cv2.LINE_AA,
        )
    return out


def to_gray(bgr: np.ndarray) -> np.ndarray:
    return cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY) if bgr.ndim == 3 else bgr


def flow_to_bgr(flow: np.ndarray) -> np.ndarray:
    mag, ang = cv2.cartToPolar(flow[..., 0], flow[..., 1], angleInDegrees=True)
    hsv = np.zeros((flow.shape[0], flow.shape[1], 3), dtype=np.uint8)
    hsv[..., 0] = (ang / 2).astype(np.uint8)
    hsv[..., 1] = 255
    vmax = max(float(np.percentile(mag, 99)) if mag.size else 1.0, 1e-6)
    hsv[..., 2] = np.clip(mag / vmax * 255.0, 0, 255).astype(np.uint8)
    return cv2.cvtColor(hsv, cv2.COLOR_HSV2BGR)


def draw_flow_arrows(
    bgr: np.ndarray,
    flow: np.ndarray,
    *,
    step: int = 20,
    scale: float = 8.0,
    min_pix: float = 0.5,
) -> np.ndarray:
    """在底图上稀疏画光流箭头（绿）。"""
    img = bgr.copy()
    h, w = flow.shape[:2]
    ys, xs = np.mgrid[step // 2:h:step, step // 2:w:step]
    xs = xs.reshape(-1).astype(np.int32)
    ys = ys.reshape(-1).astype(np.int32)
    dus = flow[ys, xs, 0] * scale
    dvs = flow[ys, xs, 1] * scale
    for x1, y1, du, dv in zip(xs, ys, dus, dvs):
        if abs(du) < min_pix and abs(dv) < min_pix:
            continue
        cv2.arrowedLine(
            img, (int(x1), int(y1)), (int(x1 + du), int(y1 + dv)),
            (0, 255, 0), 1, tipLength=0.3,
        )
    return img


def flow_vis(flow: np.ndarray) -> np.ndarray:
    """HSV 伪彩 + 箭头。"""
    return draw_flow_arrows(flow_to_bgr(flow), flow)


def flow_arrows_only(flow: np.ndarray, bg: int = 30) -> np.ndarray:
    """纯箭头画布（深灰底，无伪彩）。"""
    h, w = flow.shape[:2]
    canvas = np.full((h, w, 3), int(bg), dtype=np.uint8)
    return draw_flow_arrows(canvas, flow)


def draw_force_plot(*hists, names=("Fx", "Fy", "Fz", "Shear"), width=640, sub_h=100):
    colors = ((0, 0, 255), (0, 255, 0), (255, 0, 0), (0, 200, 255))  # 红绿蓝黄
    panels = []
    for hist, name, color in zip(hists, names, colors):
        img = np.ones((sub_h, width, 3), dtype=np.uint8) * 240
        mn, mx = float(np.min(hist)), float(np.max(hist))
        pad = max((mx - mn) * 0.1, 1.0)
        mn, mx = mn - pad, mx + pad
        rng = mx - mn

        def gy(v):
            return int(sub_h - 10 - ((v - mn) / rng) * (sub_h - 20))

        xs = np.linspace(0, width, len(hist), dtype=int)
        pts = np.column_stack((xs, [gy(v) for v in hist])).astype(np.int32)
        if mn < 0 < mx:
            cv2.line(img, (0, gy(0)), (width, gy(0)), (180, 180, 180), 1)
        cv2.polylines(img, [pts], False, color, 2, cv2.LINE_AA)
        cv2.putText(img, f"{name}: {float(hist[-1]):.3f} N", (10, 24),
                    cv2.FONT_HERSHEY_SIMPLEX, 0.65, color, 2, cv2.LINE_AA)
        panels.append(img)
    return np.vstack(panels)


def _gain_cfg_from_npy(path: Path) -> dict:
    bins = np.load(str(path)).astype(np.float32).reshape(-1)
    step = max(1, 640 // int(bins.size))
    return {
        "enabled": True,
        "step": int(step),
        "ref_width": 640,
        "bins": bins,
        "path": str(path),
    }


class SplitPredictor:
    def __init__(
        self,
        shear_dir: Path,
        fz_dir: Path,
        device: torch.device,
        column_gain_path: Path | None = None,
        *,
        column_gain_low_path: Path | None = None,
        column_gain_high_path: Path | None = None,
        column_gain_lowfz_path: Path | None = None,
        fz_gain_switch_n: float | None = None,
        fz_gain_off_n: float | None = None,
        fz_dir_high: Path | None = None,
        shear_column_gain_low_path: Path | None = None,
        shear_column_gain_high_path: Path | None = None,
        shear_gain_switch_n: float = 10.0,
    ):
        self.device = device
        self.shear_net, self.shear_cfg = load_net(shear_dir, device)
        self.fz_net, self.fz_cfg = load_net(fz_dir, device)
        # 可选：Fz≥switch 时换用另一套 Fz 权重（如昨晚模型）
        self.fz_net_high = None
        self.fz_cfg_high = None
        self.fz_dir_high = None
        if fz_dir_high is not None:
            self.fz_net_high, self.fz_cfg_high = load_net(fz_dir_high, device)
            self.fz_dir_high = fz_dir_high
        self.feat_cfg = self.shear_cfg.get("feature") or self.fz_cfg["feature"]
        self.shear_ch = list(self.shear_cfg.get("feat_channels") or [0, 1])
        self.fz_ch = list(self.fz_cfg.get("feat_channels") or [2, 3])
        self.dis = create_dis()
        self.shear_dir = shear_dir
        self.fz_dir = fz_dir
        # 混合：Fz<off → lowfz(压左抬右)；off≤Fz<switch → mask；≥switch → plate5
        self.fz_gain_switch_n = float(fz_gain_switch_n) if fz_gain_switch_n is not None else None
        self.fz_gain_off_n = float(fz_gain_off_n) if fz_gain_off_n is not None else None
        self.column_gain_low = None
        self.column_gain_high = None
        self.column_gain_lowfz = None
        if column_gain_low_path is not None and column_gain_high_path is not None:
            self.column_gain_low = _gain_cfg_from_npy(column_gain_low_path)
            self.column_gain_high = _gain_cfg_from_npy(column_gain_high_path)
            if column_gain_lowfz_path is not None:
                self.column_gain_lowfz = _gain_cfg_from_npy(column_gain_lowfz_path)
            self.column_gain = self.column_gain_high  # 初测默认用之前 plate 矩阵
            if self.fz_gain_switch_n is None:
                self.fz_gain_switch_n = 5.0
            if self.fz_gain_off_n is None:
                self.fz_gain_off_n = 2.0
        elif column_gain_path is not None:
            self.column_gain = _gain_cfg_from_npy(column_gain_path)
        else:
            self.column_gain = None
            for cfg in (self.shear_cfg, self.fz_cfg):
                cg = load_column_gain_cfg((cfg.get("data") or {}).get("column_gain"))
                if cg is not None:
                    self.column_gain = cg
                    break
        # 仅切 Fz 模型、不切增益时，也需要 switch 阈值
        if self.fz_net_high is not None and self.fz_gain_switch_n is None:
            self.fz_gain_switch_n = 10.0
        # 可选：shear 单独按 Fz 分段选矩阵（best4：best3 的 Fz + best2 的 shear）
        self.shear_column_gain_low = (
            _gain_cfg_from_npy(shear_column_gain_low_path)
            if shear_column_gain_low_path is not None else None
        )
        self.shear_column_gain_high = (
            _gain_cfg_from_npy(shear_column_gain_high_path)
            if shear_column_gain_high_path is not None else None
        )
        self.shear_gain_switch_n = float(shear_gain_switch_n)

    def build_feat4(self, ref_bgr: np.ndarray, cur_bgr: np.ndarray):
        ref_g = to_gray(ref_bgr)
        cur_g = to_gray(cur_bgr)
        if cur_g.shape != ref_g.shape:
            cur_g = cv2.resize(cur_g, (ref_g.shape[1], ref_g.shape[0]), interpolation=cv2.INTER_AREA)
        flow = self.dis.calc(ref_g, cur_g, None).astype(np.float32)
        div, gdiff = build_extra(
            flow, ref_g, cur_g,
            flow_smooth_sigma=float(self.feat_cfg["flow_smooth_sigma"]),
            gray_blur_sigma=float(self.feat_cfg["gray_blur_sigma"]),
        )
        feat = concat_feat4(
            flow, div, gdiff,
            flow_smooth_sigma=float(self.feat_cfg["flow_smooth_sigma"]),
            out_hw=tuple(self.feat_cfg["out_hw"]),
            u_scale=float(self.feat_cfg["u_scale"]),
            v_scale=float(self.feat_cfg["v_scale"]),
            div_scale=float(self.feat_cfg["div_scale"]),
            gray_scale=float(self.feat_cfg["gray_scale"]),
        )  # H,W,4
        x4 = np.transpose(feat, (2, 0, 1))  # 4,H,W
        return x4, flow, gdiff  # 额外返回原始 gray_diff 用于加权

    def _lmr_cfg(self) -> dict:
        for cfg in (self.shear_cfg, self.fz_cfg):
            lmr = (cfg.get("data") or {}).get("lmr") or {}
            if bool(lmr.get("feat_boost", False)):
                return dict(lmr)
        return {}

    def _apply_lmr_x4(self, x4: np.ndarray) -> np.ndarray:
        """仅 feat_boost=true 时乘右侧特征；默认不做（右侧用训练 loss 权重，不改特征）。"""
        lmr = self._lmr_cfg()
        if not lmr:
            return x4
        flow_hw2 = np.stack([x4[0], x4[1]], axis=-1)
        R = contact_response_hw(flow_hw2, x4[3])
        out, _ = apply_right_boost_chw(
            x4, R,
            right_weight=float(lmr.get("right_weight", 1.5)),
            min_frac=float(lmr.get("min_frac", 0.05)),
        )
        return out

    def _forward_xz(self, x4: np.ndarray, *, use_fz_high: bool = False) -> tuple[float, float]:
        x_s = torch.from_numpy(x4[np.asarray(self.shear_ch)][None].copy()).to(self.device)
        fz_ch = (
            list(self.fz_cfg_high.get("feat_channels") or self.fz_ch)
            if use_fz_high and self.fz_cfg_high is not None
            else self.fz_ch
        )
        x_z = torch.from_numpy(x4[np.asarray(fz_ch)][None].copy()).to(self.device)
        shear_n = float(self.shear_net(x_s)[0, 0].cpu())
        if use_fz_high and self.fz_net_high is not None:
            fz_n = float(self.fz_net_high(x_z)[0, 0].cpu())
            fz = denorm_fz(fz_n, self.fz_cfg_high["data"])
        else:
            fz_n = float(self.fz_net(x_z)[0, 0].cpu())
            fz = denorm_fz(fz_n, self.fz_cfg["data"])
        shear = denorm_shear(shear_n, self.shear_cfg["data"])
        return shear, fz

    @torch.inference_mode()
    def predict(self, ref_bgr: np.ndarray, cur_bgr: np.ndarray):
        x4_raw, flow, gdiff = self.build_feat4(ref_bgr, cur_bgr)
        x4_raw = self._apply_lmr_x4(x4_raw)

        hybrid = (
            self.column_gain_low is not None
            and self.column_gain_high is not None
            and self.fz_gain_switch_n is not None
        )
        sw_n = float(self.fz_gain_switch_n) if self.fz_gain_switch_n is not None else None
        if hybrid:
            off_n = float(self.fz_gain_off_n if self.fz_gain_off_n is not None else 2.0)
            # 1) 先用 plate + 主 Fz 初测
            x4 = apply_column_gain_chw(x4_raw, self.column_gain_high)
            shear, fz = self._forward_xz(x4, use_fz_high=False)
            # 2) 按 Fz 选增益；≥switch 可换昨晚 Fz
            if fz < off_n:
                if self.column_gain_lowfz is not None:
                    x4 = apply_column_gain_chw(x4_raw, self.column_gain_lowfz)
                    shear, fz = self._forward_xz(x4, use_fz_high=False)
                else:
                    shear, fz = self._forward_xz(x4_raw, use_fz_high=False)
            elif fz < sw_n:
                x4 = apply_column_gain_chw(x4_raw, self.column_gain_low)
                shear, fz = self._forward_xz(x4, use_fz_high=False)
            else:
                x4 = apply_column_gain_chw(x4_raw, self.column_gain_high)
                use_hi = self.fz_net_high is not None
                shear, fz = self._forward_xz(x4, use_fz_high=use_hi)
        else:
            x4 = x4_raw
            if self.column_gain is not None:
                x4 = apply_column_gain_chw(x4, self.column_gain)
            shear, fz = self._forward_xz(x4, use_fz_high=False)
            if (
                self.fz_net_high is not None
                and sw_n is not None
                and fz >= sw_n
            ):
                shear, fz = self._forward_xz(x4, use_fz_high=True)

        # 可选：shear 单独按 Fz 分段选矩阵（如 best4：Fz 用 best3，shear 用 best2 分段）
        if self.shear_column_gain_low is not None and self.shear_column_gain_high is not None:
            sh_cg = self.shear_column_gain_low if fz < self.shear_gain_switch_n else self.shear_column_gain_high
            x4_sh = apply_column_gain_chw(x4_raw, sh_cg)
            x_s = torch.from_numpy(x4_sh[np.asarray(self.shear_ch)][None].copy()).to(self.device)
            shear_n = float(self.shear_net(x_s)[0, 0].cpu())
            shear = denorm_shear(shear_n, self.shear_cfg["data"])

        # shear 校正：>3.5N 时 +1（再分解到 fx/fy）
        if shear > 3.5:
            shear = shear + 1.0
        # Fz：不做 >3/+1、>8/+2 硬偏置
        # 用 gray_diff 加权：接触区主导光流方向
        fx, fy, flow_norm = decompose_shear(flow, shear, gray_diff=gdiff)
        return {
            "shear": shear, "fx": fx, "fy": fy, "fz": fz,
            "flow": flow, "flow_norm": flow_norm,
        }


def parse_args():
    p = argparse.ArgumentParser(description="new_train_split 双模型实时推理")
    p.add_argument("--camera", default=DEFAULT_CAMERA)
    p.add_argument("--fps", type=int, default=CAPTURE_FPS)
    p.add_argument("--res", type=parse_res_arg, default=DEFAULT_CAPTURE_SIZE)
    p.add_argument("--exposure-ms", type=float, default=2.0)
    p.add_argument("--cpu", action="store_true")
    p.add_argument("--no-correct", action="store_true")
    p.add_argument("--flip-horizontal", action="store_true")
    p.add_argument(
        "--mask",
        nargs="?",
        const=DEFAULT_MASK_PATH,
        default=None,
        type=Path,
        help="传入则开启右侧 mask；可省略路径（用默认 main_mask.png），或不传则不加 mask",
    )
    p.add_argument("--shear-dir", type=Path, default=None)
    p.add_argument("--fz-dir", type=Path, default=None,
                   help="主 Fz 模型（Fz < switch 时用；默认今天训练）")
    p.add_argument(
        "--fz-dir-high",
        type=Path,
        default=None,
        help="Fz≥switch 时切换的 Fz 模型（如昨晚 lossw）",
    )
    p.add_argument(
        "--tag",
        default="s01_masked",
        choices=("s01", "s012", "s01_masked", "s01_s20_masked"),
        help="s01_s20_masked=s0+s1+sensor20 masked；s01_masked=s0+s1 masked；s01=旧；s012=三传感器",
    )
    p.add_argument("--models-root", type=Path, default=None,
                   help="默认 new_train_split_20_test/models/<tag>")
    p.add_argument(
        "--rank", type=int, default=1,
        help="按 valloss 排名选模型：1=最好（默认），2=次好",
    )
    p.add_argument(
        "--column-gain",
        nargs="?",
        const=_NEW / "config" / "column_gain_plate5_mask.npy",
        default=None,
        type=Path,
        help="按列乘特征增益；可省略路径（默认 config/column_gain_plate5_mask.npy）",
    )
    p.add_argument(
        "--column-gain-hybrid",
        action="store_true",
        help="Fz 三段选矩阵：<off lowfz；[off,switch) mask；≥switch plate5",
    )
    p.add_argument(
        "--fz-gain-off",
        type=float,
        default=2.0,
        help="混合模式：Fz 小于该值用 lowfz 矩阵（默认 2N）",
    )
    p.add_argument(
        "--column-gain-lowfz",
        type=Path,
        default=_NEW / "config" / "column_gain_mask5_lm50.npy",
        help="混合模式 Fz 很小（<off）时的矩阵：mask5 且左中×0.5",
    )
    p.add_argument(
        "--fz-gain-switch",
        type=float,
        default=5.0,
        help="混合模式：Fz≥该值用 plate5；介于 off~switch 用 mask（默认 5N）",
    )
    p.add_argument(
        "--column-gain-low",
        type=Path,
        default=_NEW / "config" / "column_gain_plate5_mask.npy",
        help="混合模式 Fz 较小时的矩阵（默认 plate5_mask）",
    )
    p.add_argument(
        "--column-gain-high",
        type=Path,
        default=_NEW / "config" / "column_gain_plate5.npy",
        help="混合模式 Fz 较大时的矩阵（默认 plate5=BEST 当时）",
    )
    p.add_argument(
        "--shear-column-gain-low",
        type=Path,
        default=None,
        help="可选：shear 单独分段时 Fz<switch 的矩阵（与 --shear-column-gain-high 同用）",
    )
    p.add_argument(
        "--shear-column-gain-high",
        type=Path,
        default=None,
        help="可选：shear 单独分段时 Fz>=switch 的矩阵（与 --shear-column-gain-low 同用）",
    )
    p.add_argument(
        "--shear-gain-switch",
        type=float,
        default=10.0,
        help="可选：shear 单独分段时的 Fz 切换阈值（默认 10N）",
    )
    p.add_argument(
        "--shift-x",
        type=int,
        default=0,
        help="临时测试：矫正前原图水平平移像素（>0 右移，左侧黑边；<0 左移）",
    )
    return p.parse_args()


def _resolve_cg_path(p: Path | None) -> Path | None:
    if p is None:
        return None
    path = Path(p).expanduser()
    if path.is_file():
        return path.resolve()
    alt = (_ROOT / path).resolve()
    if alt.is_file():
        return alt
    raise FileNotFoundError(f"column_gain 不存在: {p}")



def main() -> int:
    args = parse_args()
    device = torch.device("cpu" if args.cpu or not torch.cuda.is_available() else "cuda")
    models_root = (
        Path(args.models_root).expanduser().resolve()
        if args.models_root
        else (_NEW / "models" / args.tag).resolve()
    )
    shear_dir = (
        Path(args.shear_dir).expanduser().resolve()
        if args.shear_dir else find_ranked(models_root, "PSP_uv_shear20", args.rank)
    )
    fz_dir = (
        Path(args.fz_dir).expanduser().resolve()
        if args.fz_dir else find_ranked(models_root, "PSP_divgray_fz20", args.rank)
    )
    fz_dir_high = (
        Path(args.fz_dir_high).expanduser().resolve() if args.fz_dir_high else None
    )
    for d, name in ((shear_dir, "shear"), (fz_dir, "fz")):
        if not (d / "model.pth").is_file():
            print(f"{name} 模型不存在: {d}", file=sys.stderr)
            return 1
    if fz_dir_high is not None and not (fz_dir_high / "model.pth").is_file():
        print(f"fz-high 模型不存在: {fz_dir_high}", file=sys.stderr)
        return 1

    if args.column_gain_hybrid:
        low_p = _resolve_cg_path(args.column_gain_low)
        high_p = _resolve_cg_path(args.column_gain_high)
        lowfz_p = _resolve_cg_path(args.column_gain_lowfz)
        predictor = SplitPredictor(
            shear_dir, fz_dir, device,
            column_gain_low_path=low_p,
            column_gain_high_path=high_p,
            column_gain_lowfz_path=lowfz_p,
            fz_gain_switch_n=float(args.fz_gain_switch),
            fz_gain_off_n=float(args.fz_gain_off),
            fz_dir_high=fz_dir_high,
        )
    else:
        cg_path = _resolve_cg_path(
            Path(args.column_gain).expanduser() if args.column_gain is not None else None
        )
        sh_low_p = _resolve_cg_path(args.shear_column_gain_low)
        sh_high_p = _resolve_cg_path(args.shear_column_gain_high)
        predictor = SplitPredictor(
            shear_dir, fz_dir, device,
            column_gain_path=cg_path,
            fz_gain_switch_n=float(args.fz_gain_switch) if fz_dir_high is not None else None,
            fz_dir_high=fz_dir_high,
            shear_column_gain_low_path=sh_low_p,
            shear_column_gain_high_path=sh_high_p,
            shear_gain_switch_n=float(args.shear_gain_switch),
        )
    print(f"tag={args.tag} | models_root={models_root}")
    print(f"shear: {shear_dir.name} | ch={predictor.shear_ch}  ← [u,v]")
    print(f"fz:    {fz_dir.name} | ch={predictor.fz_ch}  ← [div,gray]")
    if predictor.fz_dir_high is not None:
        sw = predictor.fz_gain_switch_n if predictor.fz_gain_switch_n is not None else 10.0
        print(f"fz≥{sw:.1f}N → {predictor.fz_dir_high.name}  (switch model)")
    if predictor.column_gain_low is not None and predictor.column_gain_high is not None:
        off = predictor.fz_gain_off_n if predictor.fz_gain_off_n is not None else 2.0
        sw = predictor.fz_gain_switch_n
        lowfz_name = (
            Path(predictor.column_gain_lowfz["path"]).name
            if predictor.column_gain_lowfz is not None else "none"
        )
        print(
            f"column_gain: HYBRID | Fz<{off:.1f}N → {lowfz_name} | "
            f"{off:.1f}≤Fz<{sw:.1f}N → {Path(predictor.column_gain_low['path']).name} | "
            f"Fz≥{sw:.1f}N → {Path(predictor.column_gain_high['path']).name}"
        )
    elif predictor.column_gain is not None:
        b = predictor.column_gain["bins"]
        src = predictor.column_gain.get("path", "")
        print(
            f"column_gain: ON (shear+Fz) n={len(b)} mid={float(b[len(b)//2]):.3f} "
            f"L={float(b[0]):.3f} R={float(b[-1]):.3f} ← {src}"
        )
    else:
        print("column_gain: off")
    if predictor.shear_column_gain_low is not None and predictor.shear_column_gain_high is not None:
        print(
            f"shear_column_gain: HYBRID | Fz<{predictor.shear_gain_switch_n:.1f}N → "
            f"{Path(predictor.shear_column_gain_low['path']).name} | "
            f"Fz≥{predictor.shear_gain_switch_n:.1f}N → "
            f"{Path(predictor.shear_column_gain_high['path']).name}"
        )
    print(f"device={device} | DIS → feat4 切片 → 双头")
    print("窗口: raw(圆内灰度) / camera / flow / arrows / force | q退出 r校零")

    cap_w, cap_h = args.res
    cap, bg = open_camera(args.camera, cap_w, cap_h, args.fps, args.exposure_ms)
    if cap is None:
        return 1

    if args.no_correct:
        class Passthrough:
            def correct(self, f):
                out = f
                if (out.shape[1], out.shape[0]) != FLOW_SIZE:
                    out = cv2.resize(out, FLOW_SIZE, interpolation=cv2.INTER_AREA)
                if args.flip_horizontal:
                    out = cv2.flip(out, 1)
                return out

            def info_lines(self):
                return [f"未矫正 → {FLOW_SIZE[0]}x{FLOW_SIZE[1]}"]

        corrector = Passthrough()
    else:
        corrector = NiaokanCorrector(
            width=cap_w, height=cap_h, save_size=FLOW_SIZE,
            flip_horizontal=bool(args.flip_horizontal),
        )
    for line in corrector.info_lines():
        print(f"矫正: {line}")

    keep_mask = None
    if args.mask is not None:
        keep_mask = load_keep_mask(Path(args.mask).expanduser())
        print(
            f"mask: {args.mask} shape={keep_mask.shape} "
            f"keep={(keep_mask == 255).sum()} drop={(keep_mask == 0).sum()}"
        )
    else:
        print("mask: off")

    def prep_view(bgr: np.ndarray) -> np.ndarray:
        # 输入须已是临时平移后的原图 → 矫正 → 去噪 → 灰度均值 → mask
        x = denoise_bgr(corrector.correct(bgr))
        x = pull_mean_gray(x, TARGET_GRAY_MEAN, mask=keep_mask)
        return apply_keep_mask(x, keep_mask)

    def prep_raw(bgr: np.ndarray) -> np.ndarray:
        """临时测试：先平移原图（黑边），再进矫正/推理/显示。"""
        if args.shift_x:
            return shift_bgr_x(bgr, args.shift_x)
        return bgr

    if args.shift_x:
        print(
            f"临时 shift-x={args.shift_x}px（{'右' if args.shift_x > 0 else '左'}移，黑边；"
            f"原图+矫正图均用平移后）"
        )
    mask_note = " + mask" if keep_mask is not None else ""
    print(f"灰度均值目标: {TARGET_GRAY_MEAN:.0f}（不足/过高则整图比例拉齐）")
    print(f"采背景中（{BG_FRAMES} 帧平均 + 去噪{mask_note}，请保持无接触）...")
    bg_buf = [prep_raw(bg)] if bg is not None else []
    while len(bg_buf) < BG_FRAMES:
        ok_bg, fr_bg = read_camera(cap)
        if ok_bg and fr_bg is not None:
            bg_buf.append(prep_raw(fr_bg))
    bg_ref = [prep_view(average_bgr(bg_buf))]

    grabber = CaptureThread(cap, drain=2 if IS_WINDOWS else 1)
    gate = NoiseGate()
    zero_samples: list[tuple[float, float, float]] = []
    hists = [np.zeros(100, np.float32) for _ in range(4)]  # Fx, Fy, Fz, Shear

    for name in ("raw", "camera", "flow", "arrows", "force"):
        cv2.namedWindow(name, cv2.WINDOW_NORMAL)

    last_seq = -1
    loop_fps = 0.0
    loop_n = 0
    loop_t0 = time.perf_counter()
    print(f"先采 {ZERO_FRAMES} 帧空载零点（勿按压）；q 退出，r 校零")

    try:
        while True:
            ok, frame, last_seq, cam_fps = grabber.read(last_seq)
            if not ok or frame is None:
                if (cv2.waitKey(1) & 0xFF) in (ord("q"), 27):
                    break
                continue

            frame = prep_raw(frame)  # 临时：平移后的原图
            view = prep_view(frame)  # 矫正图也基于平移后原图
            out = predictor.predict(bg_ref[0], view)
            fx, fy, fz = out["fx"], out["fy"], out["fz"]
            shear, flow_norm = out["shear"], out["flow_norm"]

            if not gate.ready:
                zero_samples.append((fx, fy, fz))
                got = len(zero_samples)
                if got >= ZERO_FRAMES:
                    gate.set_zero(zero_samples)
                    print(
                        f">>> 零点: fx={gate.baseline[0]:.3f} "
                        f"fy={gate.baseline[1]:.3f} fz={gate.baseline[2]:.3f}"
                    )
                    zero_samples = []
                    for h in hists:
                        h.fill(0)
                shown = view.copy()
                cv2.putText(
                    shown, f"recording zero {got}/{ZERO_FRAMES}",
                    (8, 28), cv2.FONT_HERSHEY_SIMPLEX, 0.7, (0, 255, 255), 2,
                )
                raw_show = overlay_circle_gray(frame)
                cv2.putText(
                    raw_show, f"raw {frame.shape[1]}x{frame.shape[0]}",
                    (8, 28), cv2.FONT_HERSHEY_SIMPLEX, 0.7, (0, 255, 255), 2,
                )
                cv2.imshow("raw", raw_show)
                cv2.imshow("camera", shown)
                cv2.imshow("flow", flow_vis(out["flow"]))
                cv2.imshow("arrows", flow_arrows_only(out["flow"]))
                cv2.imshow("force", draw_force_plot(*[np.zeros(100) for _ in range(4)]))
                if (cv2.waitKey(1) & 0xFF) in (ord("q"), 27):
                    break
                continue

            fx, fy, fz = gate.apply(fx, fy, fz, flow_norm)
            shear = float(np.hypot(fx, fy))
            # |fz| / |shear| < 0.1 N 强制置零
            if abs(fz) < 0.1:
                fz = 0.0
            if abs(shear) < 0.1:
                fx, fy, shear = 0.0, 0.0, 0.0
            for i, v in enumerate((fx, fy, fz, shear)):
                hists[i] = np.roll(hists[i], -1)
                hists[i][-1] = v

            loop_n += 1
            now = time.perf_counter()
            if now - loop_t0 >= 1.0:
                loop_fps = loop_n / (now - loop_t0)
                loop_n = 0
                loop_t0 = now

            shown = view.copy()
            txt = (f"fx {fx:.2f}  fy {fy:.2f}  fz {fz:.2f}  |shear| {shear:.2f} N  "
                   f"cam {cam_fps:.0f} loop {loop_fps:.0f}")
            cv2.putText(shown, txt, (8, 28), cv2.FONT_HERSHEY_SIMPLEX, 0.55, (0, 255, 0), 2)
            cv2.putText(
                shown, "shear[u,v] + fz[div,gray]",
                (8, 54), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (0, 200, 255), 1,
            )
            raw_show = overlay_circle_gray(frame)
            cv2.putText(
                raw_show, f"raw {frame.shape[1]}x{frame.shape[0]}",
                (8, 28), cv2.FONT_HERSHEY_SIMPLEX, 0.55, (0, 255, 0), 2,
            )
            cv2.imshow("raw", raw_show)
            cv2.imshow("camera", shown)
            cv2.imshow("flow", flow_vis(out["flow"]))
            cv2.imshow("arrows", flow_arrows_only(out["flow"]))
            cv2.imshow("force", draw_force_plot(*hists))

            key = cv2.waitKey(1) & 0xFF
            if key in (ord("q"), 27):
                break
            if key in (ord("r"), ord("R")):
                print(f">>> 采背景中（{BG_FRAMES} 帧平均 + 去噪，请勿按压）…")
                buf = []
                seq = last_seq
                while len(buf) < BG_FRAMES:
                    ok_r, fr_r, seq, _ = grabber.read(seq)
                    if ok_r and fr_r is not None:
                        buf.append(prep_raw(fr_r))
                last_seq = seq
                bg_ref[0] = prep_view(average_bgr(buf))
                gate.reset()
                zero_samples = []
                for h in hists:
                    h.fill(0)
                print(">>> 背景已更新，正在采零点…")
    finally:
        grabber.stop()
        cap.release()
        cv2.destroyAllWindows()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
