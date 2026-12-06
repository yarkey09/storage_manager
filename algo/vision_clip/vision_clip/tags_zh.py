"""Load the Chinese-CLIP label vocabulary shared with Calculate."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

TAG_VOCAB = tuple(
    (name, category)
    for name, category in json.loads(Path(__file__).with_suffix(".json").read_text(encoding="utf-8"))
)
TAG_NAMES = tuple(item[0] for item in TAG_VOCAB)
TAG_CATEGORY = {item[0]: item[1] for item in TAG_VOCAB}
TAG_PROMPTS = TAG_NAMES


def vocab_hash() -> str:
    payload = "\n".join(f"{name}\t{category}" for name, category in TAG_VOCAB)
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:16]
