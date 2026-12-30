# -*- coding: utf-8 -*-
"""按光流幅值 + 灰度差估计接触，将画面分为左中右；若三区均有接触，则右侧特征 × right_weight。"""
from __future__ import annotations

from typing import Optional, Tuple

import numpy as np


def contact_response_hw(
    flow_hw2: Optional[np.ndarray],
    gray_hw: Optional[np.ndarray],
) -> np.ndarray:
    """R = 归一化光流幅值 + 归一化 |gray_diff|。缺一则只用另一路。"""
    parts = []
    if flow_hw2 is not None:
        mag = np.hypot(
            np.asarray(flow_hw2[..., 0], dtype=np.float32),
            np.asarray(flow_hw2[..., 1], dtype=np.float32),
        )
        parts.append(mag / (float(mag.mean()) + 1e-6))
    if gray_hw is not None:
        g = np.abs(np.asarray(gray_hw, dtype=np.float32))
        parts.append(g / (float(g.mean()) + 1e-6))
    if not parts:
        raise ValueError('need flow and/or gray for contact response')
    R = parts[0]
    for p in parts[1:]:
        R = R + p
    return R.astype(np.float32)


def lmr_column_slices(width: int) -> Tuple[slice, slice, slice]:
    w = int(width)
    a = w // 3
    b = 2 * w // 3
    return slice(0, a), slice(a, b), slice(b, w)


def thirds_have_contact(R: np.ndarray, *, min_frac: float = 0.05) -> Tuple[bool, bool, bool]:
    """若某列带响应占全图响应比例 ≥ min_frac，则认为该带有接触。"""
    h, w = R.shape[:2]
    sl, sm, sr = lmr_column_slices(w)
    total = float(R.sum()) + 1e-6
    fl = float(R[:, sl].sum()) / total
    fm = float(R[:, sm].sum()) / total
    fr = float(R[:, sr].sum()) / total
    thr = float(min_frac)
    return fl >= thr, fm >= thr, fr >= thr


def apply_right_boost_chw(
    feat_chw: np.ndarray,
    R: np.ndarray,
    *,
    right_weight: float = 1.5,
    min_frac: float = 0.05,
) -> Tuple[np.ndarray, bool]:
    """当左中右三区都有接触时，将特征图右 1/3 乘以 right_weight。

    feat_chw: (C,H,W)；R: (H,W)。返回 (feat, boosted)。
    """
    if feat_chw.ndim != 3:
        raise ValueError(f'expect CHW, got {feat_chw.shape}')
    if R.shape[:2] != feat_chw.shape[1:]:
        raise ValueError(f'R shape {R.shape} vs feat {feat_chw.shape}')
    left, mid, right = thirds_have_contact(R, min_frac=min_frac)
    if not (left and mid and right):
        return feat_chw, False
    out = np.array(feat_chw, dtype=np.float32, copy=True)
    _, _, wr = lmr_column_slices(out.shape[2])
    out[:, :, wr] *= float(right_weight)
    return out, True
