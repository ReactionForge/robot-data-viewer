# -*- coding: utf-8 -*-
"""离线生成 image_post_feat4（库函数，由 new_train_split_20_test.preprocess CLI 调用）。"""
from __future__ import annotations

import json
from concurrent.futures import ProcessPoolExecutor, as_completed
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import numpy as np

from .features import (
    build_extra,
    concat_feat4,
    extra_meta,
    load_extra_npz,
    load_flow_npz,
    load_gray_u8,
)


def _process_one(args: Tuple) -> Tuple[str, Optional[str], bool]:
    """返回 (stem, err|None, deleted_flow)。成功写出 feat4 后可立刻删对应光流文件。"""
    (stem, flow_path, img_path, extra_path, out_path, i0_path, feat_cfg, overwrite, delete_flow) = args
    deleted = False
    try:
        out_p = Path(out_path)
        flow_p = Path(flow_path)
        if out_p.exists() and not overwrite:
            # feat 已有：仍可按需删光流腾磁盘
            if delete_flow and flow_p.is_file():
                flow_p.unlink(missing_ok=True)
                deleted = True
            return stem, None, deleted

        flow = load_flow_npz(flow_path)
        extra_p = Path(extra_path)
        if extra_p.is_file():
            div, gdiff = load_extra_npz(str(extra_p))
        else:
            i0 = load_gray_u8(i0_path)
            press = load_gray_u8(img_path)
            div, gdiff = build_extra(
                flow, i0, press,
                flow_smooth_sigma=float(feat_cfg['flow_smooth_sigma']),
                gray_blur_sigma=float(feat_cfg['gray_blur_sigma']),
            )

        feat = concat_feat4(
            flow, div, gdiff,
            flow_smooth_sigma=float(feat_cfg['flow_smooth_sigma']),
            out_hw=tuple(feat_cfg['out_hw']),
            u_scale=float(feat_cfg['u_scale']),
            v_scale=float(feat_cfg['v_scale']),
            div_scale=float(feat_cfg['div_scale']),
            gray_scale=float(feat_cfg['gray_scale']),
        )
        out_p.parent.mkdir(parents=True, exist_ok=True)
        # 不压缩：训练读取更快（约 128KB/样本）
        np.savez(out_p, feat=feat.astype(np.float16))
        # 每生成一个 feat4，立刻删除对应光流
        if delete_flow and flow_p.is_file():
            flow_p.unlink(missing_ok=True)
            deleted = True
        return stem, None, deleted
    except Exception as e:  # noqa: BLE001
        return stem, f'{type(e).__name__}: {e}', False


def _list_stems(flow_dir: Path, img_dir: Path) -> List[str]:
    flows = {p.stem for p in flow_dir.glob('*.npz')}
    imgs = {p.stem for p in img_dir.glob('ix*.jpg')}
    return sorted(flows & imgs)


def preprocess_sensor(
    sensor_root: Path,
    data_cfg: Dict[str, Any],
    feat_cfg: Dict[str, Any],
    pre_cfg: Dict[str, Any],
    *,
    limit: Optional[int] = None,
) -> Dict[str, Any]:
    img_dir = sensor_root / data_cfg['image_subdir']
    flow_dir = sensor_root / data_cfg['flow_subdir']
    extra_dir = sensor_root / data_cfg.get('extra_subdir', 'image_post_extra')
    feat_dir = sensor_root / data_cfg['feat_subdir']
    i0_path = img_dir / data_cfg['i0_name']
    if not i0_path.is_file():
        raise FileNotFoundError(f'missing I0: {i0_path}')
    if not flow_dir.is_dir():
        raise FileNotFoundError(f'missing flow dir: {flow_dir}')

    feat_dir.mkdir(parents=True, exist_ok=True)
    meta = extra_meta(feat_cfg)
    meta.update({
        'sensor_root': str(sensor_root),
        'i0': str(i0_path),
        'cached': ['feat4'],
        'feat_channels': ['u', 'v', 'divergence', 'gray_diff'],
        'note': 'final 4ch already smoothed/normalized/resized; train loads feat only',
    })
    (feat_dir / 'meta.json').write_text(
        json.dumps(meta, indent=2, ensure_ascii=False), encoding='utf-8')

    stems = _list_stems(flow_dir, img_dir)
    if limit is not None:
        stems = stems[: int(limit)]
    overwrite = bool(pre_cfg.get('overwrite', False))
    workers = int(pre_cfg.get('workers', 8))
    delete_flow = bool(pre_cfg.get('delete_flow_after', True))

    tasks = [(
        stem,
        str(flow_dir / f'{stem}.npz'),
        str(img_dir / f'{stem}.jpg'),
        str(extra_dir / f'{stem}.npz'),
        str(feat_dir / f'{stem}.npz'),
        str(i0_path),
        feat_cfg,
        overwrite,
        delete_flow,
    ) for stem in stems]

    errors: List[Tuple[str, str]] = []
    done = 0
    deleted_n = 0
    print(
        f'[{sensor_root.name}] feat4 stems={len(tasks)} workers={workers} '
        f'overwrite={overwrite} delete_flow_each={delete_flow}',
        flush=True,
    )

    if workers <= 1:
        for t in tasks:
            stem, err, deleted = _process_one(t)
            done += 1
            if deleted:
                deleted_n += 1
            if err:
                errors.append((stem, err))
            if done % 500 == 0 or done == len(tasks):
                print(
                    f'  {done}/{len(tasks)} errors={len(errors)} deleted_flow={deleted_n}',
                    flush=True,
                )
    else:
        # 分批提交，避免一次塞入数万 future 导致队列/管道堵死
        batch_size = max(workers * 64, 512)
        with ProcessPoolExecutor(max_workers=workers) as ex:
            for i in range(0, len(tasks), batch_size):
                batch = tasks[i:i + batch_size]
                futs = [ex.submit(_process_one, t) for t in batch]
                for fut in as_completed(futs):
                    stem, err, deleted = fut.result()
                    done += 1
                    if deleted:
                        deleted_n += 1
                    if err:
                        errors.append((stem, err))
                    if done % 500 == 0 or done == len(tasks):
                        print(
                            f'  {done}/{len(tasks)} errors={len(errors)} deleted_flow={deleted_n}',
                            flush=True,
                        )

    summary = {
        'sensor': sensor_root.name,
        'total': len(tasks),
        'errors': len(errors),
        'feat_dir': str(feat_dir),
        'deleted_flow_files': deleted_n,
    }
    if errors:
        err_path = feat_dir / 'preprocess_errors.json'
        err_path.write_text(json.dumps(errors[:200], indent=2, ensure_ascii=False), encoding='utf-8')
        summary['error_file'] = str(err_path)
        print(f'  ! errors={len(errors)} sample={errors[0]}', flush=True)
    else:
        print(f'  ok → {feat_dir} | deleted_flow_files={deleted_n}', flush=True)

    # 文件都删光后，去掉空目录
    if delete_flow and flow_dir.is_dir() and limit is None:
        left = list(flow_dir.glob('*.npz'))
        if not left:
            import shutil
            shutil.rmtree(flow_dir, ignore_errors=True)
            summary['deleted_flow_dir'] = str(flow_dir)
            print(f'  已清空并删除光流目录 {flow_dir}', flush=True)
        else:
            print(f'  光流残留 {len(left)} 个（可能含失败样本）', flush=True)
    return summary
