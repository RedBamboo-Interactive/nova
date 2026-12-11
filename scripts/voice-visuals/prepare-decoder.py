from pathlib import Path
import sys

import onnx
import onnx_graphsurgeon as gs
from onnxruntime.transformers.float16 import convert_float_to_float16


def main(model_root: Path):
    artifacts = model_root / "build_artifacts"
    model = convert_float_to_float16(str(artifacts / "decoder.onnx"), keep_io_types=True)
    model = gs.export_onnx(gs.import_onnx(model).toposort())
    onnx.checker.check_model(model)
    onnx.save(model, artifacts / "decoder-nova-fp16.onnx")


if __name__ == "__main__":
    main(Path(sys.argv[1]))
