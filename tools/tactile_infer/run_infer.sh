#!/usr/bin/env bash
# 20/30N 录像推理：best20 / best4
# 不带参数时会提示你输入视频路径和模型。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT"
export PYTHONPATH="$ROOT${PYTHONPATH:+:$PYTHONPATH}"

pick_python() {
  local c
  for c in \
    "${PYTHON:-}" \
    python \
    python3 \
    "$HOME/miniforge3/envs/pressure/bin/python" \
    "$HOME/miniconda3/envs/pressure/bin/python" \
    "$HOME/anaconda3/envs/pressure/bin/python"
  do
    [[ -z "$c" ]] && continue
    if command -v "$c" >/dev/null 2>&1 || [[ -x "$c" ]]; then
      if "$c" -c "import torch,cv2,yaml" >/dev/null 2>&1; then
        echo "$c"
        return 0
      fi
    fi
  done
  return 1
}

if ! PY="$(pick_python)"; then
  echo "找不到可用的 Python（需要 torch / opencv / PyYAML）。" >&2
  echo "请先: conda activate pressure && pip install -r requirements.txt" >&2
  exit 1
fi

if [[ $# -eq 0 ]]; then
  exec "$PY" infer_video.py
fi

VIDEO="$1"
shift
exec "$PY" infer_video.py --video "$VIDEO" "$@"
