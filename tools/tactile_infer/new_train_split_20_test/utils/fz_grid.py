# -*- coding: utf-8 -*-
"""Fz 九宫格微调：权重展开、冻结、按 接触位置×进深步 划分、区域评估标签。"""
from __future__ import annotations

import random
import re
from pathlib import Path
from typing import Dict, List, Optional, Sequence, Tuple

import torch
import torch.nn as nn

from .model import ForcePSPNet

_STEM_RE = re.compile(r'^(ix[-0-9.]+_iy[-0-9.]+)_(\d+)$')

# 行优先：高 iy=上。名称与评估脚本一致。
CELL_NAMES = [
    '上左', '上中', '上右',
    '中左', '正中', '中右',
    '下左', '下中', '下右',
]


def parse_pos_step(feat_or_force: str) -> Tuple[str, int]:
    """从路径/文件名解析 (contact_pos, depth_step)。"""
    stem = Path(feat_or_force).stem
    if stem.endswith('_force'):
        stem = stem[: -len('_force')]
    m = _STEM_RE.match(stem)
    if not m:
        raise ValueError(f'cannot parse pos/step from {feat_or_force}')
    return m.group(1), int(m.group(2))


def parse_ix_iy(pos: str) -> Tuple[float, float]:
    m = re.match(r'^ix([-0-9.]+)_iy([-0-9.]+)$', pos)
    if not m:
        raise ValueError(f'bad pos {pos}')
    return float(m.group(1)), float(m.group(2))


def expand_1x1_head_to_grid(old_head: nn.Linear, new_head: nn.Linear, grid: int = 3) -> None:
    """旧 Linear(32,1) → 新 Linear(32*grid*grid,1)：每格复制 w/9，偏置沿用。"""
    if old_head.weight.shape != (new_head.out_features, 32):
        raise ValueError(
            f'expect old head (out,32), got {tuple(old_head.weight.shape)}; '
            f'new={tuple(new_head.weight.shape)}'
        )
    g2 = int(grid) * int(grid)
    if new_head.weight.shape[1] != 32 * g2:
        raise ValueError(f'new head in_features={new_head.weight.shape[1]} != {32 * g2}')
    with torch.no_grad():
        w = old_head.weight.detach() / float(g2)  # (out, 32)
        new_w = w.repeat(1, g2)  # (out, 32*9)
        new_head.weight.copy_(new_w)
        if old_head.bias is not None and new_head.bias is not None:
            new_head.bias.copy_(old_head.bias.detach())


def load_fz_init(
    model: ForcePSPNet,
    ckpt_path: Path,
    *,
    map_location='cpu',
) -> Dict[str, int]:
    """加载 s01_s20_masked Fz；若目标为 3×3，则把旧头按 1/9 展开。"""
    state = torch.load(str(ckpt_path), map_location=map_location)
    if isinstance(state, dict) and 'state_dict' in state:
        state = state['state_dict']
    ph, pw = model.pool_hw
    target_in = 32 * ph * pw
    old_w = state.get('force_head.weight')
    info = {'pool_hw': (ph, pw), 'expanded': 0}
    if old_w is not None and int(old_w.shape[1]) == 32 and target_in == 32 * 9 and (ph, pw) == (3, 3):
        # 先载入除 head 外的权重
        filtered = {k: v for k, v in state.items() if not k.startswith('force_head.')}
        missing, unexpected = model.load_state_dict(filtered, strict=False)
        # 临时旧头
        old_head = nn.Linear(32, model.num_force_outputs)
        with torch.no_grad():
            old_head.weight.copy_(old_w)
            if 'force_head.bias' in state and old_head.bias is not None:
                old_head.bias.copy_(state['force_head.bias'])
        expand_1x1_head_to_grid(old_head, model.force_head, grid=3)
        info['expanded'] = 1
        info['missing'] = len(missing)
        info['unexpected'] = len(unexpected)
        return info

    # 同结构直接加载
    model.load_state_dict(state, strict=True)
    return info


def freeze_for_fz_finetune(model: ForcePSPNet, *, train_last_n_reg: int = 2) -> List[str]:
    """冻结 encoder / ppm / 前段解码；只训练最后 train_last_n_reg 个 reg_convs + force_head。"""
    for p in model.parameters():
        p.requires_grad = False
    n = len(model.reg_convs)
    start = max(0, n - int(train_last_n_reg))
    trainable: List[str] = []
    for i in range(start, n):
        for name, p in model.reg_convs[i].named_parameters():
            p.requires_grad = True
            trainable.append(f'reg_convs.{i}.{name}')
    for name, p in model.force_head.named_parameters():
        p.requires_grad = True
        trainable.append(f'force_head.{name}')
    # force_pool 无参数
    return trainable


def split_pairs_by_pos_step(
    pairs: Sequence[Tuple[str, str, str]],
    *,
    train_ratio: float,
    val_ratio: float,
    test_ratio: float,
    seed: int,
) -> Dict[str, List[Tuple[str, str]]]:
    """按 (sensor, contact_pos) 分组，组内按进深步划分 train/val/test（步级不交叉）。

    pairs: [(feat, force, sensor_name), ...]
    """
    if abs(train_ratio + val_ratio + test_ratio - 1.0) > 1e-6:
        raise ValueError('ratios/val/test ratios must sum to 1')

    # group key → list of (step, feat, force)
    groups: Dict[Tuple[str, str], List[Tuple[int, str, str]]] = {}
    for feat, force, sensor in pairs:
        pos, step = parse_pos_step(feat)
        groups.setdefault((sensor, pos), []).append((step, feat, force))

    train: List[Tuple[str, str]] = []
    val: List[Tuple[str, str]] = []
    test: List[Tuple[str, str]] = []
    rng = random.Random(seed)

    for key in sorted(groups):
        items = groups[key]
        # 同一进深步可能多文件？按 step 聚合
        by_step: Dict[int, List[Tuple[str, str]]] = {}
        for step, feat, force in items:
            by_step.setdefault(step, []).append((feat, force))
        steps = sorted(by_step)
        rng.shuffle(steps)
        n = len(steps)
        n_train = int(round(n * train_ratio))
        n_val = int(round(n * val_ratio))
        if n_train + n_val > n:
            n_val = max(0, n - n_train)
        while n_train + n_val > n and n_train > 0:
            n_train -= 1
        tr_steps = set(steps[:n_train])
        va_steps = set(steps[n_train:n_train + n_val])
        te_steps = set(steps[n_train + n_val:])
        for step, lst in by_step.items():
            if step in tr_steps:
                train.extend(lst)
            elif step in va_steps:
                val.extend(lst)
            else:
                test.extend(lst)

    return {'train': train, 'val': val, 'test': test}


def build_pos_cell_map(positions: Sequence[str]) -> Dict[str, str]:
    """用该集合内 ix/iy 三分位把接触位置映到九宫格名称（高 iy=上）。"""
    pts = []
    for pos in positions:
        ix, iy = parse_ix_iy(pos)
        pts.append((pos, ix, iy))
    if not pts:
        return {}
    ixs = sorted({p[1] for p in pts})
    iys = sorted({p[2] for p in pts})

    def tertile_edges(vals: List[float]) -> Tuple[float, float]:
        if len(vals) == 1:
            return vals[0], vals[0]
        if len(vals) == 2:
            mid = 0.5 * (vals[0] + vals[1])
            return mid, mid
        a = vals[max(0, len(vals) // 3 - 1)]
        b = vals[max(0, (2 * len(vals)) // 3 - 1)]
        # 用分位点：low <= e1 → 左/下；e1 < · <= e2 → 中；> e2 → 右/上
        e1 = vals[len(vals) // 3]
        e2 = vals[(2 * len(vals)) // 3]
        return float(e1), float(e2)

    ix_e1, ix_e2 = tertile_edges(ixs)
    iy_e1, iy_e2 = tertile_edges(iys)

    def ix_bin(ix: float) -> int:
        if ix <= ix_e1:
            return 0  # 左
        if ix <= ix_e2:
            return 1
        return 2  # 右

    def iy_bin(iy: float) -> int:
        # 高 iy → 上 → row 0
        if iy > iy_e2:
            return 0
        if iy > iy_e1:
            return 1
        return 2

    out: Dict[str, str] = {}
    for pos, ix, iy in pts:
        r, c = iy_bin(iy), ix_bin(ix)
        out[pos] = CELL_NAMES[r * 3 + c]
    return out
