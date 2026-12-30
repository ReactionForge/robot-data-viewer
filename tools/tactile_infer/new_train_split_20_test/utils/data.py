# -*- coding: utf-8 -*-
from __future__ import annotations

import math
import random
import re
from collections import Counter
from pathlib import Path
from typing import Dict, List, Optional, Sequence, Tuple

import numpy as np
import torch


def set_seed(seed: int) -> None:
    random.seed(seed)
    np.random.seed(seed)
    torch.manual_seed(seed)
    if torch.cuda.is_available():
        torch.cuda.manual_seed_all(seed)


def load_force_txt(path: str) -> Tuple[float, float, float]:
    values: Dict[str, float] = {}
    with open(path, 'r', encoding='utf-8', errors='replace') as f:
        for line in f:
            line = line.strip()
            if not line or ':' not in line:
                continue
            key, raw = line.split(':', 1)
            try:
                values[key.strip()] = float(raw.strip())
            except ValueError:
                continue
    missing = [k for k in ('Fx', 'Fy', 'Fz') if k not in values]
    if missing:
        raise ValueError(f'Missing {missing} in force txt: {path}')
    return float(values['Fx']), float(values['Fy']), float(values['Fz'])


def shear_fz(fx: float, fy: float, fz: float) -> Tuple[float, float]:
    return round(float(math.hypot(fx, fy)), 1), round(float(fz), 1)


def filter_pairs_by_fz(
    pairs: Sequence[Tuple[str, str]],
    fz_range: Sequence[float],
) -> List[Tuple[str, str]]:
    """保留 Fz ∈ [lo, hi] 的 (feat, force) 对。"""
    lo, hi = float(fz_range[0]), float(fz_range[1])
    kept: List[Tuple[str, str]] = []
    for feat, force in pairs:
        _fx, _fy, fz = load_force_txt(force)
        fz_r = round(float(fz), 1)
        if lo <= fz_r <= hi:
            kept.append((feat, force))
    return kept


def _bin_index(value: float, edges: Sequence[float]) -> int:
    for i, e in enumerate(edges):
        if value <= float(e):
            return i
    return len(edges)


def parse_contact_ix(feat_or_force: str) -> float:
    """从 feat/force 路径解析接触 ix（用于左中右）。"""
    stem = Path(feat_or_force).stem
    if stem.endswith('_force'):
        stem = stem[: -len('_force')]
    m = re.match(r'^ix([-0-9.]+)_iy([-0-9.]+)_\d+$', stem)
    if not m:
        m = re.match(r'^ix([-0-9.]+)_iy([-0-9.]+)$', stem)
    if not m:
        raise ValueError(f'cannot parse ix from {feat_or_force}')
    return float(m.group(1))


def build_lmr_ix_edges(pairs: Sequence[Tuple[str, str, str]]) -> Tuple[float, float]:
    """按全部接触点的唯一 ix 三分位，得到左|中、中|右 边界。"""
    ixs = sorted({parse_contact_ix(feat) for feat, _force, _s in pairs})
    if not ixs:
        return 0.0, 0.0
    if len(ixs) == 1:
        return ixs[0], ixs[0]
    e1 = ixs[len(ixs) // 3]
    e2 = ixs[(2 * len(ixs)) // 3]
    return float(e1), float(e2)


def lmr_col_from_ix(ix: float, e1: float, e2: float) -> str:
    if ix <= e1:
        return '左'
    if ix <= e2:
        return '中'
    return '右'


def pair_lmr_cols(
    pairs: Sequence[Tuple[str, str, str]],
    edges: Optional[Tuple[float, float]] = None,
) -> List[str]:
    e1, e2 = edges if edges is not None else build_lmr_ix_edges(pairs)
    return [lmr_col_from_ix(parse_contact_ix(f), e1, e2) for f, _fo, _s in pairs]


def collect_pairs(sensor_roots: Sequence[Path], data_cfg: dict) -> List[Tuple[str, str, str]]:
    """返回 [(feat_npz, force_txt, sensor_name), ...]。

    若配置 exclude_shear_gt，则丢弃 √(Fx²+Fy²) > 该阈值的样本。
    """
    pairs: List[Tuple[str, str, str]] = []
    feat_sub = data_cfg['feat_subdir']
    force_sub = data_cfg['force_subdir']
    exclude_gt = data_cfg.get('exclude_shear_gt', None)
    exclude_gt = float(exclude_gt) if exclude_gt is not None else None
    n_drop = 0
    for root in sensor_roots:
        root = Path(root)
        feat_dir = root / feat_sub
        force_dir = root / force_sub
        if not feat_dir.is_dir():
            raise FileNotFoundError(
                f'missing feat4 cache: {feat_dir}（先跑: python -m new_train_split_20_test.preprocess）'
            )
        for feat in sorted(feat_dir.glob('*.npz')):
            if feat.stem.startswith('_') or feat.name.startswith('meta'):
                continue
            force = force_dir / f'{feat.stem}_force.txt'
            if not force.is_file():
                continue
            if exclude_gt is not None:
                fx, fy, fz = load_force_txt(str(force))
                sh, _ = shear_fz(fx, fy, fz)
                if sh > exclude_gt:
                    n_drop += 1
                    continue
            pairs.append((str(feat), str(force), root.name))
    collect_pairs.last_drop = n_drop  # type: ignore[attr-defined]
    collect_pairs.last_exclude_gt = exclude_gt  # type: ignore[attr-defined]
    return pairs


def split_pairs(
    pairs: List[Tuple[str, str, str]],
    *,
    train_ratio: float,
    val_ratio: float,
    test_ratio: float,
    seed: int,
    split_per_folder: bool = True,
    stratify_by_force: bool = True,
    stratify_by_lmr: bool = False,
    shear_bin_edges: Optional[Sequence[float]] = None,
    fz_bin_edges: Optional[Sequence[float]] = None,
    lmr_ix_edges: Optional[Tuple[float, float]] = None,
) -> Dict[str, List[Tuple[str, str]]]:
    """输出各 split 为 [(feat, force), ...]。

    stratify_by_lmr=True 时按接触 ix 三分位（左/中/右）与力 bin 联合分层，
    避免某一侧在 train/val/test 比例失衡。
    """
    if abs(train_ratio + val_ratio + test_ratio - 1.0) > 1e-6:
        raise ValueError('train/val/test ratios must sum to 1')
    shear_bin_edges = list(shear_bin_edges or [1, 2, 3, 5, 7])
    fz_bin_edges = list(fz_bin_edges or [2, 4, 6, 8, 10, 14])
    if stratify_by_lmr:
        if lmr_ix_edges is None:
            lmr_ix_edges = build_lmr_ix_edges(pairs)
        e1, e2 = lmr_ix_edges
    else:
        e1 = e2 = 0.0

    def _split_one(group: List[Tuple[str, str, str]]):
        items = list(group)
        if stratify_by_force or stratify_by_lmr:
            buckets: Dict[Tuple, List[Tuple[str, str]]] = {}
            for feat, force, _name in items:
                if stratify_by_force:
                    fx, fy, fz = load_force_txt(force)
                    sh, fz_r = shear_fz(fx, fy, fz)
                    fkey = (_bin_index(sh, shear_bin_edges), _bin_index(fz_r, fz_bin_edges))
                else:
                    fkey = (0, 0)
                if stratify_by_lmr:
                    col = lmr_col_from_ix(parse_contact_ix(feat), e1, e2)
                    key = (col,) + fkey
                else:
                    key = fkey
                buckets.setdefault(key, []).append((feat, force))
            train, val, test = [], [], []
            rng = random.Random(seed)
            for bucket in buckets.values():
                rng.shuffle(bucket)
                n = len(bucket)
                n_train = int(round(n * train_ratio))
                n_val = int(round(n * val_ratio))
                if n_train + n_val > n:
                    n_val = max(0, n - n_train)
                while n_train + n_val > n and n_train > 0:
                    n_train -= 1
                train.extend(bucket[:n_train])
                val.extend(bucket[n_train:n_train + n_val])
                test.extend(bucket[n_train + n_val:])
            return train, val, test

        rng = random.Random(seed)
        rng.shuffle(items)
        flat = [(a, b) for a, b, _ in items]
        n = len(flat)
        n_train = int(round(n * train_ratio))
        n_val = int(round(n * val_ratio))
        return flat[:n_train], flat[n_train:n_train + n_val], flat[n_train + n_val:]

    if split_per_folder:
        by_name: Dict[str, List] = {}
        for p in pairs:
            by_name.setdefault(p[2], []).append(p)
        train, val, test = [], [], []
        for name in sorted(by_name):
            tr, va, te = _split_one(by_name[name])
            train.extend(tr)
            val.extend(va)
            test.extend(te)
    else:
        train, val, test = _split_one(pairs)

    out = {'train': train, 'val': val, 'test': test}
    if stratify_by_lmr:
        out['lmr_ix_edges'] = (e1, e2)  # type: ignore[assignment]
    return out


def lmr_sample_weights(
    pairs: Sequence[Tuple[str, str]],
    *,
    e1: float,
    e2: float,
) -> List[float]:
    """训练采样权重：左/中/右 各占约 1/3（按列频次反比）。"""
    cols = [lmr_col_from_ix(parse_contact_ix(f), e1, e2) for f, _ in pairs]
    cnt = Counter(cols)
    inv = {c: 1.0 / max(n, 1) for c, n in cnt.items()}
    raw = [inv[c] for c in cols]
    mean = sum(raw) / max(len(raw), 1)
    return [w / mean for w in raw]
