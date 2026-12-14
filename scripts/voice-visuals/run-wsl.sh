#!/usr/bin/env bash
set -euo pipefail

if [[ $# -lt 1 || $# -gt 2 || ( $# -eq 2 && $2 != --check ) ]]; then
    echo "Usage: $0 <voice-visuals-runtime/runtime> [--check]" >&2
    exit 2
fi

runtime=$(realpath -e -- "$1")
script_dir=$(cd -- "$(dirname -- "$0")" && pwd -P)
state=$HOME/.local/share/redleaf/nova/voice-visuals
venv=$state/venv
python=$venv/bin/python
if [[ ! -x "$python" ]]; then
    echo "Create the renderer's Python environment at $venv first." >&2
    exit 1
fi
filesystem=$(findmnt -n -o FSTYPE -T "$venv")
case $filesystem in
    9p|drvfs|ntfs|ntfs3|fuseblk)
        echo "The renderer's Python environment must be on the native WSL filesystem: $venv" >&2
        exit 1
        ;;
esac

export PATH="$venv/bin:/usr/local/cuda-12.8/bin:$PATH"
export PYTHONPATH="$runtime/AVTR-1/src"
export AVTR1_LOCAL_STORAGE="$runtime/avtr-models"
export HF_HUB_OFFLINE=1
export OMP_NUM_THREADS=4
export PYTHONUNBUFFERED=1
export PYTHONDONTWRITEBYTECODE=1
export PYTORCH_CUDA_ALLOC_CONF=expandable_segments:True

site=$("$python" -c 'import sysconfig; print(sysconfig.get_path("purelib"))')
shopt -s nullglob
libraries=("$runtime/lib" "$site"/nvidia/*/lib "$site/torch/lib" "$site/tensorrt_libs"
    "$site/tensorrt_cu12_libs" "$venv/lib" "/usr/local/cuda-12.8/lib64" "/usr/lib/wsl/lib")
export LD_LIBRARY_PATH="$(IFS=:; echo "${libraries[*]}")"
export NOVA_VISUAL_EMOTION_MODEL_ROOT="$runtime/emotion-model"
export NOVA_VISUAL_LIVEPORTRAIT_MODEL_ROOT="$runtime/avtr-models/main"

mkdir -p -- "$state/tmp"
export TMPDIR="$state/tmp"
if [[ $# -eq 2 ]]; then
    exec "$python" -c 'import aiohttp, numpy, PIL, onnxruntime, tensorrt, tokenizers, torch; assert torch.cuda.is_available(), "CUDA unavailable"; print("Renderer dependencies and CUDA OK")'
fi

exec 9>"$runtime/../gpu.lock"
flock -n 9
exec "$python" "$script_dir/server.py" --port 18863
