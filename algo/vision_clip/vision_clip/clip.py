"""Chinese-CLIP 的 ONNX Runtime 封装（图像编码、中文文本编码、zero-shot 标签）。"""

from __future__ import annotations

from pathlib import Path

import numpy as np
from PIL import Image
from tokenizers import Tokenizer

from .config import (
    DEFAULT_VARIANT,
    DIM,
    MODEL_DIR,
    OUTPUT_DIR,
    TEXT_MAX_LENGTH,
    VARIANTS,
    variant_paths,
)
from .image import preprocess_images
from .ort_utils import extract_embedding, l2_normalize, make_session, session_providers
from .tags_zh import TAG_CATEGORY, TAG_NAMES, TAG_PROMPTS, vocab_hash

PAD_TOKEN = "[PAD]"


class ChineseClip:
    def __init__(
        self,
        variant: str = DEFAULT_VARIANT,
        providers: list[str] | tuple[str, ...] | None = None,
        threads: int | None = None,
        *,
        text_only: bool = False,
    ):
        if variant not in VARIANTS:
            raise KeyError(f"未知模型变体：{variant}")
        self.variant = variant
        self.spec = VARIANTS[variant]
        self.model_id = self.spec.model_id
        self.vision_path, self.text_path = variant_paths(variant)
        if not self.text_path.exists() or (not text_only and not self.vision_path.exists()):
            raise FileNotFoundError(
                f"缺少 {self.model_id} 的 ONNX 文件，请先运行 scripts/fetch_model.py"
            )
        self.vision = None if text_only else make_session(self.vision_path, providers, threads)
        self.text = make_session(self.text_path, providers, threads)
        self.providers = session_providers(self.text if text_only else self.vision)
        self.vision_input = self.vision.get_inputs()[0].name if self.vision else None
        self.text_inputs = [node.name for node in self.text.get_inputs()]
        self.dim = DIM
        self.tokenizer = self._build_tokenizer()
        self._tag_embeddings: np.ndarray | None = None

    def _build_tokenizer(self) -> Tokenizer:
        tokenizer = Tokenizer.from_file(str(MODEL_DIR / "tokenizer.json"))
        pad_id = tokenizer.token_to_id(PAD_TOKEN)
        if pad_id is None:
            raise RuntimeError("tokenizer 缺少 [PAD]")
        tokenizer.enable_truncation(max_length=TEXT_MAX_LENGTH)
        # length=None：按当前 batch 最长序列补齐，短查询不必付 52 token 的固定成本。
        tokenizer.enable_padding(pad_id=pad_id, pad_token=PAD_TOKEN)
        return tokenizer

    def encode_images(self, images: list[Image.Image], batch_size: int = 8) -> np.ndarray:
        if not images:
            return np.zeros((0, self.dim), dtype=np.float32)
        vectors = []
        for start in range(0, len(images), batch_size):
            batch = preprocess_images(images[start : start + batch_size])
            vectors.append(self.encode_pixel_values(batch))
        return np.concatenate(vectors, axis=0)

    def encode_pixel_values(self, pixel_values: np.ndarray) -> np.ndarray:
        if self.vision is None:
            raise RuntimeError("当前实例仅支持文本编码")
        outputs = self.vision.run(None, {self.vision_input: pixel_values})
        embedding = extract_embedding(
            outputs, self.vision, self.dim, ("image_embeds",)
        )
        return l2_normalize(embedding)

    def encode_texts(self, texts: list[str], batch_size: int = 64) -> np.ndarray:
        if not texts:
            return np.zeros((0, self.dim), dtype=np.float32)
        encodings = self.tokenizer.encode_batch(list(texts))
        input_ids = np.asarray([encoding.ids for encoding in encodings], dtype=np.int64)
        attention_mask = np.asarray(
            [encoding.attention_mask for encoding in encodings], dtype=np.int64
        )
        vectors = []
        for start in range(0, len(input_ids), batch_size):
            feed = {
                "input_ids": input_ids[start : start + batch_size],
                "attention_mask": attention_mask[start : start + batch_size],
            }
            feed = {key: value for key, value in feed.items() if key in self.text_inputs}
            outputs = self.text.run(None, feed)
            vectors.append(
                extract_embedding(outputs, self.text, self.dim, ("text_embeds",))
            )
        return l2_normalize(np.concatenate(vectors, axis=0))

    def tag_embeddings(self, force: bool = False) -> np.ndarray:
        if self._tag_embeddings is not None and not force:
            return self._tag_embeddings
        OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
        cache = OUTPUT_DIR / f"tag-embeddings-{self.model_id}-{vocab_hash()}.npz"
        if cache.exists() and not force:
            matrix = np.load(cache)["embeddings"]
            if matrix.shape == (len(TAG_NAMES), self.dim):
                self._tag_embeddings = matrix.astype(np.float32, copy=False)
                return self._tag_embeddings
        matrix = self.encode_texts(list(TAG_PROMPTS))
        np.savez_compressed(cache, embeddings=matrix, names=np.asarray(TAG_NAMES))
        self._tag_embeddings = matrix
        return matrix

    def score_tags(
        self, image_embeddings: np.ndarray, topk: int = 10, min_score: float = 0.0
    ) -> list[list[dict]]:
        scores = image_embeddings @ self.tag_embeddings().T
        results = []
        for row in scores:
            order = np.argsort(-row)[:topk]
            items = []
            for index in order:
                score = float(row[index])
                if score < min_score:
                    continue
                name = TAG_NAMES[int(index)]
                items.append(
                    {
                        "name": name,
                        "name_zh": name,
                        "score": round(score, 4),
                        "source": self.model_id,
                        "category": TAG_CATEGORY[name],
                    }
                )
            results.append(items)
        return results

    def tag_images(
        self, images: list[Image.Image], topk: int = 10, min_score: float = 0.0
    ) -> list[list[dict]]:
        return self.score_tags(
            self.encode_images(images), topk=topk, min_score=min_score
        )

    def similarity(self, image_embeddings: np.ndarray, texts: list[str]) -> np.ndarray:
        return image_embeddings @ self.encode_texts(texts).T

    def describe_io(self) -> dict:
        return {
            "model_id": self.model_id,
            "variant": self.variant,
            "dim": self.dim,
            "providers": self.providers,
            "vision_inputs": [node.name for node in self.vision.get_inputs()],
            "text_inputs": self.text_inputs,
            "vision_outputs": [node.name for node in self.vision.get_outputs()],
            "text_outputs": [node.name for node in self.text.get_outputs()],
        }
