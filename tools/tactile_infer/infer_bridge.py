#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Local inference bridge for NeoteAI Data Viewer (robot-data-viewer).

Reuses the bundled 20/30N SplitPredictor + NiaokanCorrector pipeline from infer.zip,
supports arbitrary unloaded baseline frame selection, rotation/mirror alignment,
streaming NDJSON progress on stdout, and fast environment probing (--probe).
"""
from __future__ import annotations

import argparse
import csv
import io
import json
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))


def emit(obj: dict) -> None:
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def probe_env() -> int:
    info: dict = {
        "ok": False,
        "python": sys.executable,
        "python_version": sys.version.split()[0],
        "root": str(ROOT),
        "modules": {},
        "cuda": False,
        "device_name": None,
        "presets": [],
    }
    missing = []
    for mod_name in ("numpy", "cv2", "yaml", "torch", "torchvision"):
        try:
            m = __import__(mod_name)
            info["modules"][mod_name] = getattr(m, "__version__", "ok")
        except Exception as exc:
            info["modules"][mod_name] = None
            missing.append(f"{mod_name}: {exc}")

    if info["modules"].get("torch"):
        import torch  # type: ignore

        info["cuda"] = bool(torch.cuda.is_available())
        if info["cuda"]:
            try:
                info["device_name"] = torch.cuda.get_device_name(0)
            except Exception:
                info["device_name"] = "CUDA"

    if not missing:
        try:
            from infer_video import PRESETS  # noqa: E402

            avail = []
            for name, spec in PRESETS.items():
                if (spec["shear_dir"] / "model.pth").is_file() and (spec["fz_dir"] / "model.pth").is_file():
                    avail.append(name)
            info["presets"] = avail
            if avail:
                info["ok"] = True
            else:
                info["error"] = "未找到模型权重文件 (model.pth)"
        except Exception as exc:
            info["error"] = f"加载推理模块失败: {exc}"
    else:
        info["error"] = "缺少 Python 依赖: " + "; ".join(missing)

    emit(info)
    return 0 if info["ok"] else 2


def apply_rotation(frame, rotate_deg: int):
    import cv2

    deg = int(rotate_deg) % 360
    if deg == 90:
        return cv2.rotate(frame, cv2.ROTATE_90_CLOCKWISE)
    if deg == 180:
        return cv2.rotate(frame, cv2.ROTATE_180)
    if deg == 270:
        return cv2.rotate(frame, cv2.ROTATE_90_COUNTERCLOCKWISE)
    return frame


def read_frame_window(video_path: Path, start_idx: int, count: int, layout: str, native_wh, side: str, rotate_deg: int):
    """Read `count` adapted frames starting at 0-based `start_idx`."""
    import cv2
    from infer_video import adapt_frame, open_video

    cap = open_video(video_path)
    frames = []
    try:
        if start_idx > 0:
            cap.set(cv2.CAP_PROP_POS_FRAMES, float(start_idx))
        idx = 0
        while len(frames) < count:
            ok, fr = cap.read()
            if not ok or fr is None:
                break
            if rotate_deg:
                fr = apply_rotation(fr, rotate_deg)
            frames.append(adapt_frame(fr, layout=layout, native_wh=native_wh, side=side))
            idx += 1
    finally:
        cap.release()
    return frames


def run_inference(args) -> int:
    import cv2
    import numpy as np
    import torch
    from infer_video import (
        adapt_frame,
        detect_layout,
        load_predictor,
        make_corrector,
        open_video,
    )
    from new_train_split_20_test.infer import (
        TARGET_GRAY_MEAN,
        NoiseGate,
        apply_keep_mask,
        average_bgr,
        denoise_bgr,
        load_keep_mask,
        pull_mean_gray,
    )

    video = Path(args.video).expanduser().resolve()
    if not video.is_file():
        emit({"type": "error", "message": f"找不到视频: {video}"})
        return 1

    cap = open_video(video)
    fps = float(cap.get(cv2.CAP_PROP_FPS) or 0.0) or 30.0
    n_total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
    ok, first = cap.read()
    cap.release()
    if not ok or first is None:
        emit({"type": "error", "message": f"无法解码视频第一帧 (若为 H.265 解码异常请检查 OpenCV/FFmpeg): {video.name}"})
        return 1

    if args.rotate:
        first = apply_rotation(first, args.rotate)
    height, width = first.shape[:2]
    layout, native_wh = detect_layout(width, height)
    side = args.side or "left"

    keep_mask = None
    if not args.no_mask:
        keep_mask = load_keep_mask(ROOT / "main_mask.png")

    device = torch.device("cpu" if args.cpu or not torch.cuda.is_available() else "cuda")
    emit({
        "type": "meta",
        "preset": args.preset,
        "device": str(device),
        "device_name": torch.cuda.get_device_name(0) if device.type == "cuda" else "CPU",
        "width": width,
        "height": height,
        "layout": layout,
        "fps": fps,
        "total_frames": n_total,
    })

    # Redirect verbose prints from load_predictor to stderr so stdout stays clean NDJSON
    orig_stdout = sys.stdout
    sys.stdout = sys.stderr
    try:
        predictor = load_predictor(args.preset, device)
    finally:
        sys.stdout = orig_stdout

    corrector = make_corrector(native_wh, bool(args.no_correct), bool(args.flip_horizontal))

    def prep_view(bgr: np.ndarray) -> np.ndarray:
        x = denoise_bgr(corrector.correct(bgr))
        x = pull_mean_gray(x, TARGET_GRAY_MEAN, mask=keep_mask)
        return apply_keep_mask(x, keep_mask)

    bg_n = max(1, int(args.bg_frames))
    zero_n = max(1, int(args.zero_frames))
    need_cal = bg_n + zero_n
    bg_start = max(0, int(args.bg_start_frame))
    if n_total > 0 and bg_start + need_cal > n_total:
        bg_start = max(0, n_total - need_cal)

    emit({"type": "phase", "phase": "calibrate", "bg_start": bg_start, "bg_frames": bg_n, "zero_frames": zero_n})
    cal_frames = read_frame_window(video, bg_start, need_cal, layout, native_wh, side, args.rotate)
    if len(cal_frames) < bg_n + 1:
        # Fallback to start of video if seek overshot on variable/fMP4 stream
        bg_start = 0
        cal_frames = read_frame_window(video, 0, need_cal, layout, native_wh, side, args.rotate)
    if len(cal_frames) < 2:
        emit({"type": "error", "message": f"视频帧数过少 ({len(cal_frames)} 帧)，无法建立空载背景"})
        return 1

    actual_bg_n = min(bg_n, max(1, len(cal_frames) - 1))
    bg_ref = prep_view(average_bgr(cal_frames[:actual_bg_n]))
    zero_slice = cal_frames[actual_bg_n : actual_bg_n + zero_n]
    if not zero_slice:
        zero_slice = cal_frames[-1:]

    gate = NoiseGate()
    zero_samples = []
    for fr in zero_slice:
        out = predictor.predict(bg_ref, prep_view(fr))
        zero_samples.append((out["fx"], out["fy"], out["fz"]))
    gate.set_zero(zero_samples)

    bl = [float(gate.baseline[0]), float(gate.baseline[1]), float(gate.baseline[2])]
    zero_warn = abs(bl[2]) > 1.0 or float(np.hypot(bl[0], bl[1])) > 1.0
    emit({
        "type": "zero",
        "bg_start": bg_start,
        "bg_frames": actual_bg_n,
        "zero_frames": len(zero_samples),
        "baseline": [round(v, 4) for v in bl],
        "warning": zero_warn,
    })

    # Full sequential pass from frame 0 so output aligns 1:1 with video frames 0..N-1
    emit({"type": "phase", "phase": "infer"})
    cap = open_video(video)
    t0 = time.perf_counter()
    last_emit = t0
    rows = []
    peak_fz = 0.0
    peak_shear = 0.0
    frame_idx = 0
    max_frames = int(args.max_frames) if args.max_frames and args.max_frames > 0 else 0
    cal_end = bg_start + actual_bg_n + len(zero_samples)

    try:
        while True:
            if max_frames and frame_idx >= max_frames:
                break
            ok, raw_fr = cap.read()
            if not ok or raw_fr is None:
                break
            if args.rotate:
                raw_fr = apply_rotation(raw_fr, args.rotate)
            fr = adapt_frame(raw_fr, layout=layout, native_wh=native_wh, side=side)
            view = prep_view(fr)
            out = predictor.predict(bg_ref, view)
            fx, fy, fz = gate.apply(out["fx"], out["fy"], out["fz"], out["flow_norm"])
            shear = float(np.hypot(fx, fy))
            if abs(fz) < 0.1:
                fz = 0.0
            if abs(shear) < 0.1:
                fx, fy, shear = 0.0, 0.0, 0.0

            peak_fz = max(peak_fz, abs(fz))
            peak_shear = max(peak_shear, abs(shear))
            t_s = frame_idx / fps if fps > 1e-6 else 0.0
            # Mark frames inside the calibration window as valid=0 when starting at 0, else 1
            is_valid = 0 if (bg_start == 0 and frame_idx < cal_end) else 1
            rows.append((
                frame_idx,
                f"{t_s:.4f}",
                f"{fx:.4f}",
                f"{fy:.4f}",
                f"{fz:.4f}",
                f"{shear:.4f}",
                is_valid,
                args.preset,
            ))
            frame_idx += 1

            now = time.perf_counter()
            if frame_idx % 15 == 0 or (now - last_emit) >= 0.25:
                last_emit = now
                emit({
                    "type": "progress",
                    "done": frame_idx,
                    "total": max(n_total, frame_idx),
                    "elapsed_s": round(now - t0, 2),
                })
    finally:
        cap.release()

    buf = io.StringIO()
    w = csv.writer(buf, lineterminator="\n")
    w.writerow(["frame", "time_s", "fx", "fy", "fz", "shear", "valid", "preset"])
    w.writerows(rows)
    csv_text = buf.getvalue()

    if args.out_csv:
        out_path = Path(args.out_csv).expanduser().resolve()
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(csv_text, encoding="utf-8")

    elapsed = time.perf_counter() - t0
    emit({
        "type": "result",
        "frames": frame_idx,
        "fps": fps,
        "preset": args.preset,
        "device": str(device),
        "bg_start": bg_start,
        "baseline": [round(v, 4) for v in bl],
        "zero_warning": zero_warn,
        "peak_fz": round(peak_fz, 4),
        "peak_shear": round(peak_shear, 4),
        "elapsed_s": round(elapsed, 2),
        "csv": csv_text,
    })
    return 0


def main() -> int:
    p = argparse.ArgumentParser(description="NeoteAI Data Viewer tactile force inference bridge")
    p.add_argument("--probe", action="store_true", help="Probe Python/PyTorch/CUDA environment and exit")
    p.add_argument("--video", type=Path, default=None)
    p.add_argument("--preset", choices=("best4", "best20"), default="best4")
    p.add_argument("--side", choices=("left", "right"), default="left")
    p.add_argument("--bg-start-frame", type=int, default=0)
    p.add_argument("--bg-frames", type=int, default=20)
    p.add_argument("--zero-frames", type=int, default=10)
    p.add_argument("--flip-horizontal", action="store_true")
    p.add_argument("--rotate", type=int, choices=(0, 90, 180, 270), default=0)
    p.add_argument("--no-correct", action="store_true")
    p.add_argument("--no-mask", action="store_true")
    p.add_argument("--cpu", action="store_true")
    p.add_argument("--max-frames", type=int, default=0)
    p.add_argument("--out-csv", type=Path, default=None)
    args = p.parse_args()

    if args.probe:
        return probe_env()
    if not args.video:
        emit({"type": "error", "message": "缺少 --video 参数"})
        return 1
    return run_inference(args)


if __name__ == "__main__":
    raise SystemExit(main())
