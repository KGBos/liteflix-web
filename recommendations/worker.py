"""One-shot offline BGE-M3 index builder. See docs/offline-recommendations.md."""
import argparse
import hashlib
import json
import math
import os
import re
import stat
import sys
import tempfile
import time
from pathlib import Path

VERSION = 1
MAX_TITLES = 400
DIMENSIONS = 1024
MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
MODEL_FILES = ("config.json", "tokenizer.json", "tokenizer_config.json",
               "special_tokens_map.json", "pytorch_model.bin")
ID = re.compile(r"[a-fA-F0-9]{32}")
LOCATION = re.compile(
    r"(?:\b[a-z]+://|\bwww\.|[a-z]:\\|\\\\|(?:^|\s)/\S"
    r"|\S+[\\/]\S+\.(?:mkv|mp4|avi|mov|webm|m3u8|ts|srt|ass)\b)", re.I
)


def opaque(value):
    return isinstance(value, str) and ID.fullmatch(value) is not None


def reject_network(event, args):
    if event in {"socket.connect", "socket.getaddrinfo", "socket.gethostbyname",
                 "socket.gethostbyaddr", "socket.sendto", "socket.sendmsg", "socket.bind"}:
        raise PermissionError(f"Offline worker rejected {event}")


def open_regular(path, limit):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb", closefd=True) as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
            raise ValueError("Expected a regular file within the size limit")
        data = stream.read(limit + 1)
        if len(data) > limit:
            raise ValueError("File grew beyond the size limit")
        return json.loads(data)


def metadata(packet, now):
    if (not isinstance(packet, dict) or set(packet) != {"version", "scope", "createdAt", "items"}
            or packet["version"] != VERSION or not opaque(packet["scope"])
            or type(packet["createdAt"]) is not int
            or not 0 <= now - packet["createdAt"] <= MAX_AGE_MS):
        raise ValueError("Invalid or expired metadata export")
    items = packet["items"]
    if not isinstance(items, list) or not 1 <= len(items) <= MAX_TITLES:
        raise ValueError("Invalid title count")
    texts = {}
    for item in items:
        if not isinstance(item, dict) or set(item) != {"id", "title", "overview", "genres"}:
            raise ValueError("Unexpected metadata fields")
        ident, title, overview, genres = (item[key] for key in ("id", "title", "overview", "genres"))
        if (not opaque(ident) or ident in texts or not isinstance(title, str) or not title.strip()
                or len(title) > 200 or not isinstance(overview, str) or len(overview) > 1800
                or not isinstance(genres, list) or len(genres) > 12
                or any(not isinstance(genre, str) or len(genre) > 60 for genre in genres)):
            raise ValueError("Invalid title metadata")
        if any(LOCATION.search(value) for value in [title, overview, *genres]):
            raise ValueError("Metadata contains a URL or filesystem location")
        texts[ident] = "\n".join([title, overview, ", ".join(genres)])
    return texts


def normalized(vector):
    if (not isinstance(vector, list) or len(vector) != DIMENSIONS
            or not all(type(x) in (int, float) and math.isfinite(x) and abs(x) <= 1 for x in vector)):
        raise ValueError("Invalid embedding")
    magnitude = math.sqrt(sum(x * x for x in vector))
    if not 0.99 <= magnitude <= 1.01:
        raise ValueError("Embeddings must be unit vectors")
    return vector


def build(packet, previous, revision, embed, now):
    texts = metadata(packet, now)
    cached = {}
    if isinstance(previous, dict) and all(previous.get(k) == v for k, v in (
            ("version", VERSION), ("scope", packet["scope"]), ("model", revision))):
        entries = previous.get("vectors")
        if isinstance(entries, dict):
            cached = entries

    vectors, pending, hashes = {}, [], {}
    for ident, text in texts.items():
        digest = hashlib.sha256(text.encode()).hexdigest()
        hashes[ident] = digest
        entry = cached.get(ident)
        if isinstance(entry, dict) and entry.get("digest") == digest:
            try:
                vectors[ident] = normalized(entry.get("vector"))
                continue
            except ValueError:
                pass
        pending.append(ident)

    for offset in range(0, len(pending), 4):
        ids = pending[offset:offset + 4]
        result = embed([texts[ident] for ident in ids])
        for ident, vector in zip(ids, result, strict=True):
            vectors[ident] = normalized(vector)

    pairs = {ident: [] for ident in texts}
    ids = sorted(texts)
    for at, ident in enumerate(ids):
        for other in ids[at + 1:]:
            score = min(1000, round(1000 * sum(a * b for a, b in zip(vectors[ident], vectors[other]))))
            if score > 0:
                pairs[ident].append([other, score])
                pairs[other].append([ident, score])

    for ident in ids:
        pairs[ident].sort(key=lambda pair: (-pair[1], pair[0]))
        pairs[ident] = pairs[ident][:20]
    result = {key: packet[key] for key in ("version", "scope", "createdAt")}
    result["neighbours"] = pairs
    state = {
        "version": VERSION, "scope": packet["scope"], "model": revision,
        "vectors": {ident: {"digest": hashes[ident], "vector": vectors[ident]} for ident in ids},
    }
    return result, state, len(pending)


def model_revision(directory):
    digest = hashlib.sha256(b"bge-m3-cls-normalized-v1")
    for name in MODEL_FILES:
        with os.fdopen(os.open(directory / name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
            if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                raise ValueError("Model artifacts must be regular files")
            digest.update(name.encode())
            digest.update(hashlib.file_digest(stream, "sha256").digest())
    return digest.hexdigest()


def bge_encoder(directory, allow_cuda):
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"
    os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
    from transformers import AutoConfig, AutoModel, AutoTokenizer
    import torch

    local = {"local_files_only": True, "trust_remote_code": False}
    config = AutoConfig.from_pretrained(directory, **local)
    if config.model_type != "xlm-roberta" or config.hidden_size != DIMENSIONS:
        raise ValueError("Expected a BGE-M3 model directory")
    tokenizer = AutoTokenizer.from_pretrained(directory, **local)
    model = AutoModel.from_pretrained(directory, weights_only=True, **local).eval()
    device = "cpu"
    if allow_cuda and torch.cuda.is_available():
        try:
            model.to("cuda")
            device = "cuda"
        except RuntimeError:
            model.to("cpu")

    def embed(texts):
        nonlocal device
        tokens = tokenizer(texts, padding=True, truncation=True, max_length=512, return_tensors="pt")
        with torch.inference_mode():
            try:
                output = model(**tokens.to(device)).last_hidden_state[:, 0]
            except RuntimeError:
                if device != "cuda":
                    raise
                device = "cpu"
                model.to(device)
                output = model(**tokens.to(device)).last_hidden_state[:, 0]
            return torch.nn.functional.normalize(output.float(), dim=-1).cpu().tolist()
    return embed


def atomic_json(path, data):
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as stream:
        temporary = Path(stream.name)
        try:
            json.dump(data, stream, separators=(",", ":"), allow_nan=False)
            stream.flush()
            os.fsync(stream.fileno())
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input-dir", type=Path, required=True)
    parser.add_argument("--output-dir", type=Path, required=True)
    parser.add_argument("--model-dir", type=Path, required=True)
    parser.add_argument("--cuda", action="store_true")
    args = parser.parse_args()
    sys.addaudithook(reject_network)
    packet = open_regular(args.input_dir / "recommendation-metadata.json", 4 * 1024 * 1024)
    now = time.time_ns() // 1_000_000
    metadata(packet, now)
    previous_path = args.output_dir / "recommendation-state.json"
    try:
        previous = open_regular(previous_path, 16 * 1024 * 1024)
    except (FileNotFoundError, ValueError):
        previous = None

    revision = model_revision(args.model_dir)
    encoder = None

    def embed(texts):
        nonlocal encoder
        if encoder is None:
            encoder = bge_encoder(args.model_dir, args.cuda)
        return encoder(texts)

    result, state, changed = build(packet, previous, revision, embed, now)
    atomic_json(previous_path, state)
    atomic_json(args.output_dir / "recommendation-index.json", result)
    print(f"Indexed {len(result['neighbours'])} titles, embedded {changed} changed titles.")


if __name__ == "__main__":
    main()
