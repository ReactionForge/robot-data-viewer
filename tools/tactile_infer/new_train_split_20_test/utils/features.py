# -*- coding: utf-8 -*-
"""特征：DeepFlow 提供 u/v；extra 缓存 divergence + gray_diff；训练时 concat。"""
from __future__ import annotations

from typing import Dict, Tuple

import cv2
import numpy as np


def load_flow_npz(path: str) -> np.ndarray:
    z = np.load(path)
    if isinstance(z, np.lib.npyio.NpzFile):
        key = 'flow' if 'flow' in z.files else z.files[0]
        arr = z[key]
    else:
        arr = z
    arr = np.asarray(arr, dtype=np.float32)
    if arr.ndim != 3 or arr.shape[-1] != 2:
        raise ValueError(f'expect HxWx2 flow, got {arr.shape} from {path}')
    return arr


def load_extra_npz(path: str) -> Tuple[np.ndarray, np.ndarray]:
    """返回 (divergence, gray_diff)，均为 HxW float32。"""
    z = np.load(path)
    if not isinstance(z, np.lib.npyio.NpzFile):
        raise ValueError(f'expect npz with divergence/gray_diff: {path}')
    if 'divergence' in z.files and 'gray_diff' in z.files:
        div = np.asarray(z['divergence'], dtype=np.float32)
        gray = np.asarray(z['gray_diff'], dtype=np.float32)
    elif 'extra' in z.files:
        extra = np.asarray(z['extra'], dtype=np.float32)
        if extra.ndim != 3 or extra.shape[-1] != 2:
            raise ValueError(f'expect HxWx2 extra, got {extra.shape} from {path}')
        div, gray = extra[..., 0], extra[..., 1]
    else:
        raise ValueError(f'missing divergence/gray_diff in {path}, keys={z.files}')
    return div, gray


def load_gray_u8(path: str) -> np.ndarray:
    img = cv2.imread(path, cv2.IMREAD_GRAYSCALE)
    if img is None:
        raise ValueError(f'failed to read image: {path}')
    return img


def _gauss_sigma_to_ksize(sigma: float) -> int:
    k = int(max(3, round(sigma * 6 + 1)))
    if k % 2 == 0:
        k += 1
    return k


def gaussian_blur_f32(arr: np.ndarray, sigma: float) -> np.ndarray:
    if sigma <= 0:
        return arr.astype(np.float32, copy=False)
    k = _gauss_sigma_to_ksize(sigma)
    return cv2.GaussianBlur(arr.astype(np.float32), (k, k), sigmaX=sigma, sigmaY=sigma)


def divergence_from_flow(u: np.ndarray, v: np.ndarray) -> np.ndarray:
    """整场减中值后再求散度 du/dx + dv/dy。"""
    u0 = u - np.median(u)
    v0 = v - np.median(v)
    du_dx = np.gradient(u0, axis=1)
    dv_dy = np.gradient(v0, axis=0)
    return (du_dx + dv_dy).astype(np.float32)


def gray_diff(i0: np.ndarray, press: np.ndarray, blur_sigma: float) -> np.ndarray:
    a = gaussian_blur_f32(i0.astype(np.float32), blur_sigma)
    b = gaussian_blur_f32(press.astype(np.float32), blur_sigma)
    return (b - a).astype(np.float32)


def build_extra(
    flow_hw2: np.ndarray,
    i0_gray: np.ndarray,
    press_gray: np.ndarray,
    *,
    flow_smooth_sigma: float = 6.0,
    gray_blur_sigma: float = 2.0,
) -> Tuple[np.ndarray, np.ndarray]:
    """只生成需缓存的两路：divergence、gray_diff（原分辨率）。"""
    if i0_gray.shape != press_gray.shape:
        raise ValueError(f'I0/press shape mismatch: {i0_gray.shape} vs {press_gray.shape}')
    if flow_hw2.shape[:2] != i0_gray.shape[:2]:
        raise ValueError(f'flow/image shape mismatch: {flow_hw2.shape} vs {i0_gray.shape}')

    u = gaussian_blur_f32(flow_hw2[..., 0], flow_smooth_sigma)
    v = gaussian_blur_f32(flow_hw2[..., 1], flow_smooth_sigma)
    div = divergence_from_flow(u, v)
    gdiff = gray_diff(i0_gray, press_gray, gray_blur_sigma)
    return div, gdiff


def concat_feat4(
    flow_hw2: np.ndarray,
    divergence: np.ndarray,
    gray: np.ndarray,
    *,
    flow_smooth_sigma: float = 6.0,
    out_hw: Tuple[int, int] = (128, 128),
    u_scale: float = 1.0,
    v_scale: float = 1.0,
    div_scale: float = 0.02,
    gray_scale: float = 10.0,
) -> np.ndarray:
    """训练时调用：平滑 deepflow → 与缓存 div/gray concat → 定值归一化 → resize。

    返回 (H,W,4) float32，通道顺序 [u, v, divergence, gray_diff]。
    u/v 不减中值；divergence 缓存时已按减中值后的平滑流计算。
    """
    u = gaussian_blur_f32(flow_hw2[..., 0], flow_smooth_sigma)
    v = gaussian_blur_f32(flow_hw2[..., 1], flow_smooth_sigma)
    div = np.asarray(divergence, dtype=np.float32)
    g = np.asarray(gray, dtype=np.float32)
    if div.shape != u.shape or g.shape != u.shape:
        raise ValueError(f'shape mismatch u={u.shape} div={div.shape} gray={g.shape}')

    feat = np.stack([
        u / float(u_scale),
        v / float(v_scale),
        div / float(div_scale),
        g / float(gray_scale),
    ], axis=-1).astype(np.float32)

    oh, ow = int(out_hw[0]), int(out_hw[1])
    if feat.shape[0] != oh or feat.shape[1] != ow:
        feat = cv2.resize(feat, (ow, oh), interpolation=cv2.INTER_AREA)
        if feat.ndim == 2:
            feat = feat[..., None]
    return feat.astype(np.float32)


def extra_meta(feat_cfg: Dict) -> Dict:
    return {
        'cached': ['divergence', 'gray_diff'],
        'runtime_concat': ['u_smooth', 'v_smooth', 'divergence', 'gray_diff'],
        'flow_source': 'image_post_deepflow',
        'flow_smooth_sigma': float(feat_cfg['flow_smooth_sigma']),
        'gray_blur_sigma': float(feat_cfg['gray_blur_sigma']),
        'out_hw': list(feat_cfg['out_hw']),
        'u_scale': float(feat_cfg['u_scale']),
        'v_scale': float(feat_cfg['v_scale']),
        'div_scale': float(feat_cfg['div_scale']),
        'gray_scale': float(feat_cfg['gray_scale']),
        'note': 'cache only div/gray at full res; concat+norm+resize in dataset',
    }
