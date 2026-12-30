#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""20/30N 录像离线推理：best20 / best4。

用法（进入本目录后）:
  python infer_video.py
  python infer_video.py --video /path/to/clip.mp4 --preset best4
"""
from __future__ import annotations

import argparse
import csv
import os
import sys
import time
from pathlib import Path

import cv2
import numpy as np
import torch

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from niaokan import NiaokanCorrector  # noqa: E402
from new_train_split_20_test.infer import (  # noqa: E402
    BG_FRAMES,
    FLOW_SIZE,
    TARGET_GRAY_MEAN,
    ZERO_FRAMES,
    NoiseGate,
    SplitPredictor,
    apply_keep_mask,
    average_bgr,
    denoise_bgr,
    draw_force_plot,
    flow_arrows_only,
    flow_vis,
    load_keep_mask,
    overlay_circle_gray,
    pull_mean_gray,
)

PRESETS = {
    "best20": {
        "title": "best20  20/30N side14 BEST + column_gain_plate5",
        "shear_dir": ROOT
        / "new_train_split_20_test/models/exp_lmr_side14/shear"
        / "PSP_uv_shear20_lmr_side14_valloss_0.0022",
        "fz_dir": ROOT
        / "new_train_split_20_test/models/exp_lmr_side14/fz_grid3"
        / "PSP_divgray_fz20_grid3_lmr_side14_valloss_0.0017",
        "column_gain": ROOT / "new_train_split_20_test/config/column_gain_plate5.npy",
        "shear_column_gain_low": None,
        "shear_column_gain_high": None,
        "shear_gain_switch": 10.0,
    },
    "best4": {
        "title": "best4  30N  Fz=l20_img  Shear: Fz<10 plate5_mask / Fz>=10 plate5",
        "shear_dir": ROOT
        / "new_train_split_20_test/models/exp_lmr/shear"
        / "PSP_uv_shear20_lmr_bal_valloss_0.0031",
        "fz_dir": ROOT
        / "new_train_split_20_test/models/exp_lmr_colgain_20261208/fz_grid3"
        / "PSP_divgray_fz20_grid3_lmr_colgain_mask_20261208_valloss_0.0023",
        "column_gain": ROOT
        / "new_train_split_20_test/config/column_gain_plate5_mask_l20_img.npy",
        "shear_column_gain_low": ROOT
        / "new_train_split_20_test/config/column_gain_plate5_mask.npy",
        "shear_column_gain_high": ROOT
        / "new_train_split_20_test/config/column_gain_plate5.npy",
        "shear_gain_switch": 10.0,
    },
}

NATIVE_SIZES = {(640, 360), (640, 480)}
VIDEO_EXTS = {".mp4", ".avi", ".mov", ".mkv", ".wmv", ".m4v", ".mpg", ".mpeg"}


def _strip_path(text: str) -> str:
    s = (text or "").strip().strip('"').strip("'")
    return s


def prompt_video() -> Path:
    while True:
        raw = input("请输入已录好的视频路径: ").strip()
        path = Path(_strip_path(raw)).expanduser()
        if path.is_file():
            return path.resolve()
        print(f"找不到文件: {path}  请重新输入（可拖进终端，或加引号）。")


def prompt_preset(default: str = "best4") -> str:
    print("请选择模型:")
    print("  1) best4   当前 30N 推荐（默认）")
    print("  2) best20  20/30N side14 BEST")
    print("  3) both    两套都跑，各出一份 CSV")
    raw = input(f"请输入 1/2/3 或 best4/best20/both [{default}]: ").strip().lower()
    if not raw:
        return default
    mapping = {
        "1": "best4",
        "2": "best20",
        "3": "both",
        "best4": "best4",
        "best20": "best20",
        "both": "both",
        "best": "best20",
    }
    if raw not in mapping:
        print(f"无法识别 {raw!r}，使用默认 {default}")
        return default
    return mapping[raw]


def prompt_side(default: str = "left") -> str:
    raw = input(f"画面是左右拼接，请选择用哪一侧 [left/right，默认 {default}]: ").strip().lower()
    if raw in ("right", "r", "右"):
        return "right"
    return "left"


def detect_layout(width: int, height: int) -> tuple[str, tuple[int, int] | None]:
    """返回 (layout, native_wh)。layout: native / dual / resize。"""
    if (width, height) in NATIVE_SIZES:
        return "native", (width, height)
    if width == 1280 and height in (360, 480):
        return "dual", (640, height)
    if width == 1280 and height == 720:
        return "dual", (640, 360)
    aspect = height / max(width, 1)
    native = (640, 480) if aspect > 0.68 else (640, 360)
    return "resize", native


def adapt_frame(
    frame: np.ndarray,
    *,
    layout: str,
    native_wh: tuple[int, int],
    side: str,
) -> np.ndarray:
    h, w = frame.shape[:2]
    if layout == "native":
        if (w, h) != native_wh:
            return cv2.resize(frame, native_wh, interpolation=cv2.INTER_AREA)
        return frame
    if layout == "dual":
        half = w // 2
        crop = frame[:, half:] if side == "right" else frame[:, :half]
        tw, th = native_wh
        if crop.shape[1] != tw or crop.shape[0] != th:
            crop = cv2.resize(crop, (tw, th), interpolation=cv2.INTER_AREA)
        return crop
    return cv2.resize(frame, native_wh, interpolation=cv2.INTER_AREA)


def open_video(path: Path) -> cv2.VideoCapture:
    cap = cv2.VideoCapture(str(path))
    if not cap.isOpened():
        raise RuntimeError(f"无法打开视频: {path}")
    return cap


def read_adapted(cap, layout, native_wh, side):
    ok, fr = cap.read()
    if not ok or fr is None:
        return False, None
    return True, adapt_frame(fr, layout=layout, native_wh=native_wh, side=side)


def make_corrector(native_wh, no_correct: bool, flip: bool):
    w, h = native_wh
    if no_correct:
        class Passthrough:
            def correct(self, f):
                out = f
                if (out.shape[1], out.shape[0]) != FLOW_SIZE:
                    out = cv2.resize(out, FLOW_SIZE, interpolation=cv2.INTER_AREA)
                if flip:
                    out = cv2.flip(out, 1)
                return out

            def info_lines(self):
                return [f"未矫正 → {FLOW_SIZE[0]}x{FLOW_SIZE[1]}"]

        return Passthrough()
    return NiaokanCorrector(width=w, height=h, save_size=FLOW_SIZE, flip_horizontal=flip)


def load_predictor(preset: str, device: torch.device) -> SplitPredictor:
    spec = PRESETS[preset]
    for key in ("shear_dir", "fz_dir"):
        d = spec[key]
        if not (d / "model.pth").is_file():
            raise FileNotFoundError(f"{preset} {key} 不存在: {d}")
    cg = spec["column_gain"]
    if cg is not None and not Path(cg).is_file():
        raise FileNotFoundError(f"{preset} column_gain 不存在: {cg}")
    kwargs = {}
    if spec["shear_column_gain_low"] is not None:
        kwargs["shear_column_gain_low_path"] = spec["shear_column_gain_low"]
        kwargs["shear_column_gain_high_path"] = spec["shear_column_gain_high"]
        kwargs["shear_gain_switch_n"] = float(spec["shear_gain_switch"])
    pred = SplitPredictor(
        spec["shear_dir"],
        spec["fz_dir"],
        device,
        column_gain_path=cg,
        **kwargs,
    )
    print(f"[{preset}] {spec['title']}")
    print(f"  shear: {spec['shear_dir'].name}")
    print(f"  fz:    {spec['fz_dir'].name}")
    if pred.column_gain is not None:
        print(f"  column_gain: {Path(pred.column_gain['path']).name}")
    if pred.shear_column_gain_low is not None:
        print(
            f"  shear_gain: Fz<{pred.shear_gain_switch_n:.0f}N → "
            f"{Path(pred.shear_column_gain_low['path']).name} | "
            f"Fz≥{pred.shear_gain_switch_n:.0f}N → "
            f"{Path(pred.shear_column_gain_high['path']).name}"
        )
    return pred


def parse_args():
    p = argparse.ArgumentParser(description="20/30N 录像推理 best20 / best4")
    p.add_argument("--video", type=Path, default=None, help="已录好的视频路径；省略则交互输入")
    p.add_argument(
        "--preset",
        choices=("best4", "best20", "both"),
        default=None,
        help="模型：best4 / best20 / both；省略则交互选择，默认 best4",
    )
    p.add_argument("--side", choices=("left", "right"), default=None, help="左右拼接画面取哪一侧")
    p.add_argument("--cpu", action="store_true")
    p.add_argument("--no-correct", action="store_true", help="视频已是鸟瞰图时跳过矫正")
    p.add_argument("--flip-horizontal", action="store_true")
    p.add_argument("--no-mask", action="store_true", help="关闭右侧 mask")
    p.add_argument("--no-show", action="store_true", help="不弹窗，只写 CSV")
    p.add_argument("--save-video", action="store_true", help="额外保存叠加了力值的预览视频")
    p.add_argument("--out-dir", type=Path, default=ROOT / "outputs")
    p.add_argument("--bg-frames", type=int, default=BG_FRAMES)
    p.add_argument("--zero-frames", type=int, default=ZERO_FRAMES)
    p.add_argument("--max-frames", type=int, default=0, help="最多处理多少帧（含背景/零点），0=全部")
    p.add_argument("--speed", type=float, default=1.0, help="弹窗播放倍速，1=按原视频帧率")
    return p.parse_args()


def run_one(
    *,
    video: Path,
    preset: str,
    predictor: SplitPredictor,
    args,
    layout: str,
    native_wh: tuple[int, int],
    side: str,
    fps: float,
    keep_mask,
    show: bool,
) -> Path:
    cap = open_video(video)
    corrector = make_corrector(native_wh, args.no_correct, bool(args.flip_horizontal))
    for line in corrector.info_lines():
        print(f"  矫正: {line}")

    def prep_view(bgr: np.ndarray) -> np.ndarray:
        x = denoise_bgr(corrector.correct(bgr))
        x = pull_mean_gray(x, TARGET_GRAY_MEAN, mask=keep_mask)
        return apply_keep_mask(x, keep_mask)

    bg_n = max(1, int(args.bg_frames))
    zero_n = max(1, int(args.zero_frames))
    max_frames = int(args.max_frames) if args.max_frames and args.max_frames > 0 else 0

    print(f"[{preset}] 采背景 {bg_n} 帧（请保证视频开头无接触）...")
    bg_buf = []
    frame_idx = 0
    while len(bg_buf) < bg_n:
        ok, fr = read_adapted(cap, layout, native_wh, side)
        if not ok:
            cap.release()
            raise RuntimeError(f"视频太短，不够采 {bg_n} 帧背景")
        bg_buf.append(fr)
        frame_idx += 1
        if max_frames and frame_idx >= max_frames:
            cap.release()
            raise RuntimeError("max-frames 太小，背景还没采完")
    bg_ref = prep_view(average_bgr(bg_buf))

    out_dir = Path(args.out_dir).expanduser()
    out_dir.mkdir(parents=True, exist_ok=True)
    csv_path = out_dir / f"{video.stem}_{preset}.csv"
    vis_path = out_dir / f"{video.stem}_{preset}_vis.mp4"
    writer = None
    if args.save_video:
        fourcc = cv2.VideoWriter_fourcc(*"mp4v")
        writer = cv2.VideoWriter(str(vis_path), fourcc, max(fps, 1.0), FLOW_SIZE)

    gate = NoiseGate()
    zero_samples: list[tuple[float, float, float]] = []
    hists = [np.zeros(100, np.float32) for _ in range(4)]
    rows = []
    wait_ms = 1
    if show and fps > 1e-3:
        wait_ms = max(1, int(round(1000.0 / (fps * max(args.speed, 0.05)))))

    if show:
        for name in ("raw", "camera", "flow", "arrows", "force"):
            cv2.namedWindow(name, cv2.WINDOW_NORMAL)

    print(f"[{preset}] 先采 {zero_n} 帧空载零点，然后逐帧推理。弹窗时按 q 提前结束。")
    t0 = time.perf_counter()
    n_pred = 0
    peak_fz = 0.0
    peak_shear = 0.0

    try:
        while True:
            if max_frames and frame_idx >= max_frames:
                break
            ok, frame = read_adapted(cap, layout, native_wh, side)
            if not ok:
                break
            frame_idx += 1
            view = prep_view(frame)
            out = predictor.predict(bg_ref, view)
            fx, fy, fz = out["fx"], out["fy"], out["fz"]
            shear, flow_norm = out["shear"], out["flow_norm"]
            t_s = (frame_idx - 1) / fps if fps > 1e-6 else 0.0

            if not gate.ready:
                zero_samples.append((fx, fy, fz))
                got = len(zero_samples)
                if got >= zero_n:
                    gate.set_zero(zero_samples)
                    print(
                        f"[{preset}] 零点: fx={gate.baseline[0]:.3f} "
                        f"fy={gate.baseline[1]:.3f} fz={gate.baseline[2]:.3f}"
                    )
                    if abs(float(gate.baseline[2])) > 1.0 or float(
                        np.hypot(gate.baseline[0], gate.baseline[1])
                    ) > 1.0:
                        print(
                            f"[{preset}] 警告: 零点力偏大，视频开头可能已经按压。"
                            "请换成开头空载的录像，否则后续力值会偏。"
                        )
                    zero_samples = []
                    for h in hists:
                        h.fill(0)
                if show:
                    shown = view.copy()
                    cv2.putText(
                        shown, f"{preset} recording zero {got}/{zero_n}",
                        (8, 28), cv2.FONT_HERSHEY_SIMPLEX, 0.7, (0, 255, 255), 2,
                    )
                    cv2.imshow("raw", overlay_circle_gray(frame))
                    cv2.imshow("camera", shown)
                    cv2.imshow("flow", flow_vis(out["flow"]))
                    cv2.imshow("arrows", flow_arrows_only(out["flow"]))
                    cv2.imshow("force", draw_force_plot(*[np.zeros(100) for _ in range(4)]))
                    if (cv2.waitKey(wait_ms) & 0xFF) in (ord("q"), 27):
                        break
                continue

            fx, fy, fz = gate.apply(fx, fy, fz, flow_norm)
            shear = float(np.hypot(fx, fy))
            if abs(fz) < 0.1:
                fz = 0.0
            if abs(shear) < 0.1:
                fx, fy, shear = 0.0, 0.0, 0.0

            peak_fz = max(peak_fz, abs(fz))
            peak_shear = max(peak_shear, abs(shear))
            n_pred += 1
            rows.append(
                {
                    "frame": frame_idx - 1,
                    "time_s": f"{t_s:.4f}",
                    "fx": f"{fx:.4f}",
                    "fy": f"{fy:.4f}",
                    "fz": f"{fz:.4f}",
                    "shear": f"{shear:.4f}",
                    "preset": preset,
                }
            )

            for i, v in enumerate((fx, fy, fz, shear)):
                hists[i] = np.roll(hists[i], -1)
                hists[i][-1] = v

            shown = view.copy()
            txt = f"{preset}  fx {fx:.2f}  fy {fy:.2f}  fz {fz:.2f}  |shear| {shear:.2f} N"
            cv2.putText(shown, txt, (8, 28), cv2.FONT_HERSHEY_SIMPLEX, 0.55, (0, 255, 0), 2)
            if writer is not None:
                writer.write(shown)
            if show:
                cv2.imshow("raw", overlay_circle_gray(frame))
                cv2.imshow("camera", shown)
                cv2.imshow("flow", flow_vis(out["flow"]))
                cv2.imshow("arrows", flow_arrows_only(out["flow"]))
                cv2.imshow("force", draw_force_plot(*hists))
                if (cv2.waitKey(wait_ms) & 0xFF) in (ord("q"), 27):
                    break
            elif n_pred % 30 == 0:
                print(
                    f"[{preset}] frame {frame_idx}  fx={fx:.2f} fy={fy:.2f} "
                    f"fz={fz:.2f} shear={shear:.2f}",
                    flush=True,
                )
    finally:
        cap.release()
        if writer is not None:
            writer.release()
        if show:
            cv2.destroyAllWindows()

    with csv_path.open("w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=["frame", "time_s", "fx", "fy", "fz", "shear", "preset"])
        w.writeheader()
        w.writerows(rows)

    dt = time.perf_counter() - t0
    print(
        f"[{preset}] 完成  推理帧={n_pred}  用时={dt:.1f}s  "
        f"峰值 |Fz|={peak_fz:.3f}N  |shear|={peak_shear:.3f}N"
    )
    print(f"[{preset}] CSV: {csv_path}")
    if writer is not None:
        print(f"[{preset}] 预览视频: {vis_path}")
    if n_pred == 0:
        print(f"[{preset}] 警告: 没有写出推理结果。请确认视频足够长，且开头是空载。", file=sys.stderr)
    return csv_path


def main() -> int:
    args = parse_args()
    print("=" * 52)
    print("  20/30N 录像推理    best20 / best4")
    print("=" * 52)

    interactive = args.video is None
    if args.video is None:
        video = prompt_video()
    else:
        video = Path(_strip_path(str(args.video))).expanduser().resolve()
        if not video.is_file():
            print(f"找不到视频: {video}", file=sys.stderr)
            return 1

    if args.preset is None:
        preset = prompt_preset("best4") if interactive else "best4"
    else:
        preset = args.preset

    cap = open_video(video)
    width = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH) or 0)
    height = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT) or 0)
    fps = float(cap.get(cv2.CAP_PROP_FPS) or 0.0) or 30.0
    n_total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
    ok, first = cap.read()
    cap.release()
    if not ok or first is None:
        print(f"读不到第一帧: {video}", file=sys.stderr)
        return 1
    height, width = first.shape[:2]
    layout, native_wh = detect_layout(width, height)
    side = args.side or "left"
    if layout == "dual" and args.side is None and interactive:
        side = prompt_side("left")
    elif layout == "dual":
        print(f"检测到左右拼接 {width}x{height}，使用 {side} 侧 → {native_wh[0]}x{native_wh[1]}")
    elif layout == "resize":
        print(
            f"视频分辨率 {width}x{height} 不是 640x360/640x480，"
            f"将缩放到 {native_wh[0]}x{native_wh[1]} 再做鸟瞰矫正。"
        )
    else:
        print(f"视频分辨率 {width}x{height}，按原生尺寸做鸟瞰矫正。")

    print(f"视频: {video}")
    print(f"帧率: {fps:.2f}  总帧数: {n_total if n_total > 0 else '未知'}")
    print("请保证视频开头若干帧是空载（不要按压），用于背景和校零。")

    keep_mask = None
    if not args.no_mask:
        mask_path = ROOT / "main_mask.png"
        keep_mask = load_keep_mask(mask_path)
        print(f"mask: {mask_path.name}  {keep_mask.shape[1]}x{keep_mask.shape[0]}")
    else:
        print("mask: off")

    device = torch.device("cpu" if args.cpu or not torch.cuda.is_available() else "cuda")
    print(f"device={device}")

    show = not args.no_show
    if show and not os.environ.get("DISPLAY") and sys.platform.startswith("linux"):
        print("未检测到 DISPLAY，改为不弹窗，只写 CSV。")
        show = False

    presets = ["best20", "best4"] if preset == "both" else [preset]
    csvs = []
    for name in presets:
        predictor = load_predictor(name, device)
        csvs.append(
            run_one(
                video=video,
                preset=name,
                predictor=predictor,
                args=args,
                layout=layout,
                native_wh=native_wh,
                side=side,
                fps=fps,
                keep_mask=keep_mask,
                show=show,
            )
        )
        del predictor
        if device.type == "cuda":
            torch.cuda.empty_cache()

    print("全部完成。结果文件:")
    for p in csvs:
        print(f"  {p}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
