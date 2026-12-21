#!/usr/bin/env bash
set -euo pipefail

# HEAD^1 is the base of the synthetic merge commit checked out on pull requests.
if git diff --quiet HEAD^1 HEAD -- recommendations/ docs/offline-recommendations.md; then
  echo "No offline worker packaging changes. Skipping the model download."
  exit
fi

staging="$(mktemp -d)"
trap 'rm -rf -- "$staging"' EXIT
export MODEL_DIR="$staging/model" INPUT_DIR="$staging/input" OUTPUT_DIR="$staging/output"
mkdir "$MODEL_DIR" "$INPUT_DIR" "$OUTPUT_DIR"

docker build --tag liteflix-bge-local - <<'DOCKERFILE'
FROM python:3.13-slim
RUN pip install --no-cache-dir --index-url https://download.pytorch.org/whl/cpu torch==2.9.1+cpu \
 && pip install --no-cache-dir transformers==4.57.6
DOCKERFILE

revision=5617a9f61b028005a4858fdac845db406aefb181
for name in config.json tokenizer.json tokenizer_config.json special_tokens_map.json pytorch_model.bin; do
  curl --fail --silent --show-error --location --retry 2 --max-time 180 \
    "https://huggingface.co/BAAI/bge-m3/resolve/$revision/$name" --output "$MODEL_DIR/$name"
done

python3 - "$INPUT_DIR/recommendation-metadata.json" <<'PY'
import json
import sys
import time
from pathlib import Path

titles = [
    ("Moon Rescue", "Astronauts repair a damaged lunar spacecraft and rescue their crew"),
    ("Orbit Rescue", "Astronauts rescue a crew after a spacecraft breaks down in lunar orbit"),
    ("The Cake Contest", "Bakers compete to decorate a wedding cake and make desserts"),
]
items = [
    {"id": f"{number:032x}", "title": title, "overview": overview, "genres": []}
    for number, (title, overview) in enumerate(titles, 1)
]
Path(sys.argv[1]).write_text(json.dumps({
    "version": 1, "scope": "f" * 32, "createdAt": time.time_ns() // 1_000_000, "items": items,
}))
PY

bash recommendations/run-container.sh
python3 - "$OUTPUT_DIR/recommendation-index.json" <<'PY'
import json
import sys
from pathlib import Path

index = json.loads(Path(sys.argv[1]).read_text())
assert len(index["neighbours"]) == 3
assert index["neighbours"][f"{1:032x}"][0][0] == f"{2:032x}"
print("Offline CPU container ranked the related synthetic title first.")
PY

result="$(bash recommendations/run-container.sh)"
echo "$result"
[[ "$result" == "Indexed 3 titles, embedded 0 changed titles." ]]
