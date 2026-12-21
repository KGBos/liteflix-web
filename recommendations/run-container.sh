#!/usr/bin/env bash
set -euo pipefail

docker run --rm --pull=never --network=none --read-only --cap-drop=ALL \
  --security-opt=no-new-privileges --user "$(id -u):$(id -g)" \
  --tmpfs /tmp:rw,noexec,nosuid,size=128m -e HF_HOME=/tmp/hf -e OMP_NUM_THREADS=2 \
  --mount "type=bind,source=$PWD/recommendations,target=/worker,readonly" \
  --mount "type=bind,source=${MODEL_DIR:?},target=/model,readonly" \
  --mount "type=bind,source=${INPUT_DIR:?},target=/input,readonly" \
  --mount "type=bind,source=${OUTPUT_DIR:?},target=/output" \
  --entrypoint python liteflix-bge-local -B /worker/worker.py \
  --model-dir /model --input-dir /input --output-dir /output "$@"
