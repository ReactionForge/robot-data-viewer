# -*- coding: utf-8 -*-
"""按列特征增益：由原图 + mask 有效像素估计，默认每 10px 一段。

核心：列有效高度越小（右侧曲面 mask 切掉越多）→ 增益越大。
  g[x] = (frac_ref / frac[x]) ** power ，再 clip，并以中部满列区归一到 ≈1。
"""
from __future__ import annotations

from pathlib import Path
from typing import Optional, Sequence, Union

import cv2
import numpy as np


def valid_frac_per_col(mask_hw: np.ndarray) -> np.ndarray:
    """mask: HxW，>127 为有效。返回 (W,) 每列有效像素占比。"""
    m = np.asarray(mask_hw)
    if m.ndim == 3:
        m = m[..., 0]
    keep = m > 127
    h = max(int(keep.shape[0]), 1)
    return keep.sum(axis=0).astype(np.float32) / float(h)


def texture_per_col(gray_hw: np.ndarray, mask_hw: np.ndarray) -> np.ndarray:
    """原图灰度在有效像素上的列纹理强度（|∇I| 均值），供可选调制。"""
    g = np.asarray(gray_hw, dtype=np.float32)
    if g.ndim == 3:
        g = cv2.cvtColor(g.astype(np.uint8), cv2.COLOR_BGR2GRAY).astype(np.float32)
    m = np.asarray(mask_hw)
    if m.ndim == 3:
        m = m[..., 0]
    keep = m > 127
    # 垂直差分
    d = np.abs(np.diff(g, axis=0))
    keep_d = keep[1:] & keep[:-1]
    w = g.shape[1]
    out = np.zeros(w, dtype=np.float32)
    for x in range(w):
        sel = keep_d[:, x]
        if not np.any(sel):
            out[x] = np.nan
        else:
            out[x] = float(d[sel, x].mean())
    return out


def gains_from_mask(
    mask_hw: np.ndarray,
    *,
    step: int = 10,
    power: float = 1.0,
    gmin: float = 0.75,
    gmax: float = 1.80,
    ref_frac_min: float = 0.95,
    gray_hw: Optional[np.ndarray] = None,
    texture_blend: float = 0.0,
) -> np.ndarray:
    """由 mask（+可选原图纹理）得到每 step 像素一段的增益，长度 = W//step。

    texture_blend∈[0,1]：在 1/frac 基础上混入纹理调制（一般 0 即可；>0 时纹理强→增益略降）。
    """
    frac = valid_frac_per_col(mask_hw)
    w = int(frac.shape[0])
    step = int(step)
    if w % step != 0:
        # 末尾不足一段则 pad 用最后值
        pad = step - (w % step)
        frac = np.concatenate([frac, np.repeat(frac[-1], pad)])
        w = int(frac.shape[0])
    n = w // step
    frac_b = frac.reshape(n, step).mean(axis=1)

    # 参考：接近满列的段
    full = frac_b >= float(ref_frac_min)
    if not np.any(full):
        ref = float(np.median(frac_b[frac_b > 0])) if np.any(frac_b > 0) else 1.0
    else:
        ref = float(np.median(frac_b[full]))

    # 只按「有效高度变矮」抬增益；满列（左/中）一律 1.0，绝不压小
    inv = np.where(frac_b > 1e-6, (ref / np.maximum(frac_b, 1e-6)) ** float(power), 0.0)
    if np.any(full):
        inv = np.where(full, 1.0, inv)

    if gray_hw is not None and float(texture_blend) > 0:
        tex = texture_per_col(gray_hw, mask_hw)
        if tex.shape[0] != frac.shape[0]:
            raise ValueError('gray width != mask width')
        if tex.shape[0] % step != 0:
            pad = step - (tex.shape[0] % step)
            tex = np.concatenate([tex, np.repeat(np.nanmean(tex), pad)])
        tex_b = np.nanmean(tex.reshape(-1, step), axis=1)
        tex_ref = float(np.nanmedian(tex_b[full])) if np.any(full) else float(np.nanmedian(tex_b))
        tex_term = np.where(np.isfinite(tex_b) & (tex_b > 1e-6), tex_ref / tex_b, 1.0)
        tb = float(np.clip(texture_blend, 0.0, 1.0))
        # 满列仍保持 1；只在非满列混纹理
        mixed = (1.0 - tb) * inv + tb * tex_term
        inv = np.where(full, 1.0, mixed)

    # 无效列增益 0；非满列再 clip；满列锁 1
    inv = np.where(frac_b < 1e-3, 0.0, inv)
    inv = np.where(full, 1.0, np.clip(inv, max(float(gmin), 1.0), float(gmax)))
    return inv.astype(np.float32)


def build_default_from_files(
    mask_path: Union[str, Path],
    *,
    image_path: Optional[Union[str, Path]] = None,
    step: int = 10,
    power: float = 1.0,
    gmin: float = 0.85,
    gmax: float = 1.70,
    texture_blend: float = 0.0,
) -> np.ndarray:
    mask = cv2.imread(str(mask_path), cv2.IMREAD_GRAYSCALE)
    if mask is None:
        raise FileNotFoundError(mask_path)
    gray = None
    if image_path is not None:
        img = cv2.imread(str(image_path), cv2.IMREAD_COLOR)
        if img is None:
            raise FileNotFoundError(image_path)
        gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    return gains_from_mask(
        mask, step=step, power=power, gmin=gmin, gmax=gmax,
        gray_hw=gray, texture_blend=texture_blend,
    )


def gains_from_plate_and_mask(
    mask_hw: np.ndarray,
    *,
    width_mm: float = 23.22,
    height_mm: float = 32.9,
    wall_mm: float = 1.55,
    step: int = 5,
    gmax: float = 2.20,
    stem_mm: float = 4.0,
    base_step_mm: float = 0.9,
    ref_width: int = 640,
    s_span: float = 0.55,
) -> np.ndarray:
    """透明板图纸：中=1；往左逐段变小、往右逐段变大（默认每 5px 一段）。

    内腔半宽 a=(外宽-2*壁厚)/2。F=nz(0)/nz(s)：左 g=1/F，右 g=F。
    默认对整幅 640 列都给几何增益（不再因 mask 右端把系数打成 0）。
    """
    a = max((float(width_mm) - 2.0 * float(wall_mm)) / 2.0, 1e-3)
    b = max(float(height_mm) - float(stem_mm) - float(base_step_mm), 1e-3)
    step = int(step)
    ref_width = int(ref_width)
    n = ref_width // step
    mid_i = n // 2
    s_span = float(s_span)

    m = np.asarray(mask_hw)
    if m.ndim == 3:
        m = m[..., 0]
    frac = (m > 127).mean(axis=0).astype(np.float32)
    if frac.shape[0] < ref_width:
        frac = np.pad(frac, (0, ref_width - frac.shape[0]), constant_values=0.0)
    frac = frac[:ref_width]

    def _nz(s: float) -> float:
        s = float(np.clip(abs(s), 0.0, 0.99))
        x = a * s
        z = b * np.sqrt(max(1.0 - (x / a) ** 2, 1e-8))
        nx, nz = x / (a * a), z / (b * b)
        return abs(nz / (float(np.hypot(nx, nz)) + 1e-12))

    nz0 = _nz(0.0)
    cx = 0.5 * (ref_width - 1)
    half = max(cx, 1.0)
    gains = np.zeros(n, dtype=np.float64)
    for i in range(n):
        x0 = i * step
        u = ((x0 + 0.5 * step) - cx) / half
        s = s_span * u
        F = nz0 / max(_nz(s), 1e-9)
        if u < 0:
            gains[i] = 1.0 / F
        elif u > 0:
            gains[i] = F
        else:
            gains[i] = 1.0

    gains[mid_i] = 1.0
    for i in range(mid_i - 1, -1, -1):
        gains[i] = min(float(gains[i]), float(gains[i + 1]))
    for i in range(mid_i + 1, n):
        gains[i] = max(float(gains[i]), float(gains[i - 1]))
    gains = np.clip(gains, 0.45, float(gmax)).astype(np.float32)
    gains[mid_i] = 1.0
    return gains


def default_gain_bins_640(step: int = 10) -> np.ndarray:
    """优先：透明板尺寸 + mask；否则退回纯 mask 有效高度。"""
    candidates = [
        Path('/home/xinzhi/Dataset/sensor0/main_mask.png'),
        Path(__file__).resolve().parents[1] / 'main_mask.png',
        Path(__file__).resolve().parents[1] / 'infer' / 'main_mask.png',
    ]
    mask_p = next((p for p in candidates if p.is_file()), None)
    if mask_p is None:
        return np.ones(640 // int(step), dtype=np.float32)
    mask = cv2.imread(str(mask_p), cv2.IMREAD_GRAYSCALE)
    if mask is None:
        return np.ones(640 // int(step), dtype=np.float32)
    return gains_from_plate_and_mask(mask, step=int(step) if step else 5, gmax=2.20)


def bins_to_width(bins: Sequence[float], width: int, step: int, ref_width: int = 640) -> np.ndarray:
    bins_a = np.asarray(bins, dtype=np.float32).reshape(-1)
    ref_width = int(ref_width)
    step = int(step)
    expect = ref_width // step
    if bins_a.size != expect:
        raise ValueError(f'column_gain bins len={bins_a.size}, expect {expect} (= {ref_width}/{step})')
    full = np.repeat(bins_a, step)
    if int(width) == ref_width:
        return full.astype(np.float32, copy=False)
    xs = np.linspace(0.0, ref_width - 1.0, int(width), dtype=np.float32)
    x0 = np.floor(xs).astype(np.int32)
    x1 = np.clip(x0 + 1, 0, ref_width - 1)
    t = xs - x0.astype(np.float32)
    return (full[x0] * (1.0 - t) + full[x1] * t).astype(np.float32)


def load_column_gain_cfg(cfg: Optional[dict]) -> Optional[dict]:
    if not cfg or not bool(cfg.get('enabled', False)):
        return None
    step = int(cfg.get('step', 10))
    ref_width = int(cfg.get('ref_width', 640))
    values = cfg.get('values')
    path = cfg.get('path')
    mask_path = cfg.get('mask_path')
    image_path = cfg.get('image_path')
    if values is not None:
        bins = np.asarray(values, dtype=np.float32).reshape(-1)
    elif path:
        bins = np.load(str(path)).astype(np.float32).reshape(-1)
        # 由长度反推 step（640/n）
        if bins.size > 0 and ref_width % int(bins.size) == 0:
            step = ref_width // int(bins.size)
    elif mask_path:
        bins = build_default_from_files(
            mask_path,
            image_path=image_path,
            step=step,
            power=float(cfg.get('power', 1.0)),
            gmin=float(cfg.get('gmin', 0.85)),
            gmax=float(cfg.get('gmax', 1.70)),
            texture_blend=float(cfg.get('texture_blend', 0.0)),
        )
    else:
        bins = default_gain_bins_640(step=step)
    expect = ref_width // step
    if bins.size != expect:
        raise ValueError(f'column_gain values len={bins.size}, expect {expect}')
    return {
        'enabled': True,
        'step': step,
        'ref_width': ref_width,
        'bins': bins.astype(np.float32),
    }


def apply_column_gain_chw(feat_chw: np.ndarray, gain_cfg: dict) -> np.ndarray:
    if feat_chw.ndim != 3:
        raise ValueError(f'expect CHW, got {feat_chw.shape}')
    w = int(feat_chw.shape[2])
    gain = bins_to_width(
        gain_cfg['bins'], width=w, step=int(gain_cfg['step']), ref_width=int(gain_cfg['ref_width']),
    )
    out = np.array(feat_chw, dtype=np.float32, copy=True)
    out *= gain.reshape(1, 1, -1)
    return out


def bins_summary(bins: Sequence[float], step: int = 10) -> str:
    b = np.asarray(bins, float)
    parts = [f'{i * step}-{i * step + step}:{g:.3f}' for i, g in enumerate(b)]
    return ' '.join(parts)
