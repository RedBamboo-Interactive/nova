"""Local multilingual text-to-face controls."""
import json
from pathlib import Path


# Each independently evaluated control changes a different part of the face.
LABELS = {
    "smile": ("joy", "amusement", "excitement", "love", "gratitude", "admiration"),
    "widen": ("surprise", "realization", "excitement", "fear"),
    "furrow": ("sadness", "confusion", "disappointment", "annoyance"),
    "squint": ("amusement", "joy", "approval"),
    "tilt": ("curiosity", "confusion", "amusement", "admiration"),
}
CONTROLS = frozenset(LABELS)


class EmotionModel:
    def __init__(self, root: Path):
        import onnxruntime as ort
        from tokenizers import Tokenizer

        self.tokenizer = Tokenizer.from_file(str(root / "tokenizer.json"))
        self.tokenizer.enable_truncation(max_length=128)
        options = ort.SessionOptions()
        options.intra_op_num_threads = 2
        options.inter_op_num_threads = 1
        self.session = ort.InferenceSession(str(root / "onnx/model_quantized.onnx"),
                                            sess_options=options, providers=["CPUExecutionProvider"])
        metadata = json.loads((root / "labels.json").read_text())
        self.labels = metadata["labels"]
        self.thresholds = metadata["thresholds"]
        self.analyze("A short sentence for warmup.")

    def analyze(self, text: str) -> dict[str, float]:
        import numpy as np

        encoded = self.tokenizer.encode(text)
        scores = self.session.run(None, {
            "input_ids": np.asarray([encoded.ids], dtype=np.int64),
            "attention_mask": np.asarray([encoded.attention_mask], dtype=np.int64),
        })[0][0]
        strength = {
            label: max(0., min(1., (float(score) - threshold) / (1 - threshold)))
            for label, score, threshold in zip(self.labels, scores, self.thresholds)
        }
        neutral = strength.get("neutral", 0.)
        return {
            name: round(max(strength.get(label, 0.) for label in relevant) * (1. - .65 * neutral), 3)
            for name, relevant in LABELS.items()
        }
