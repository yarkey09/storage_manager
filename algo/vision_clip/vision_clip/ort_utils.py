"""ONNX Runtime 会话构建与输出解析。"""

from __future__ import annotations

from pathlib import Path

import numpy as np
import onnxruntime as ort


def normalize_providers(providers: list[str] | tuple[str, ...] | None) -> list[str]:
    available = set(ort.get_available_providers())
    if not providers:
        providers = ["cpu"]
    mapping = {"cpu": "CPUExecutionProvider", "coreml": "CoreMLExecutionProvider"}
    resolved = []
    for provider in providers:
        name = mapping.get(provider.lower(), provider)
        if name in available and name not in resolved:
            resolved.append(name)
    if "CPUExecutionProvider" not in resolved:
        resolved.append("CPUExecutionProvider")
    return resolved


def make_session(
    path: str | Path,
    providers: list[str] | tuple[str, ...] | None = None,
    threads: int | None = None,
) -> ort.InferenceSession:
    options = ort.SessionOptions()
    options.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    options.log_severity_level = 3
    if threads:
        options.intra_op_num_threads = int(threads)
        options.inter_op_num_threads = max(1, min(4, int(threads) // 2))
    return ort.InferenceSession(
        str(path),
        sess_options=options,
        providers=normalize_providers(providers),
    )


def session_providers(session: ort.InferenceSession) -> list[str]:
    return list(session.get_providers())


def describe_io(session: ort.InferenceSession) -> dict:
    def item(node):
        return {"name": node.name, "shape": node.shape, "type": node.type}

    return {
        "inputs": [item(node) for node in session.get_inputs()],
        "outputs": [item(node) for node in session.get_outputs()],
    }


def extract_embedding(
    outputs: list,
    session: ort.InferenceSession,
    dim: int,
    preferred: tuple[str, ...],
) -> np.ndarray:
    """从 ONNX 输出中挑出投影后的 2D embedding。"""
    named = {node.name: np.asarray(value) for node, value in zip(session.get_outputs(), outputs)}
    for name in preferred:
        array = named.get(name)
        if array is not None and array.ndim == 2:
            return array.astype(np.float32, copy=False)
    for array in named.values():
        if array.ndim == 2 and array.shape[-1] == dim:
            return array.astype(np.float32, copy=False)
    shapes = {name: tuple(array.shape) for name, array in named.items()}
    raise RuntimeError(
        f"无法从输出中解析 {dim} 维 embedding，输出形状：{shapes}；"
        "请检查 ONNX 是否为带 projection 的拆分模型"
    )


def l2_normalize(vectors: np.ndarray) -> np.ndarray:
    norms = np.linalg.norm(vectors, axis=-1, keepdims=True)
    return vectors / np.clip(norms, 1e-12, None)


def softmax(logits: np.ndarray, axis: int = -1) -> np.ndarray:
    shifted = logits - np.max(logits, axis=axis, keepdims=True)
    exp = np.exp(shifted)
    return exp / np.sum(exp, axis=axis, keepdims=True)
