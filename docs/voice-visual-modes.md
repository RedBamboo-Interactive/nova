# Voice Live avatar modes

Nova's shell owns the voice call, the selected visual mode and its renderer. The Voice panel displays the current frame from that call, docked or in the overlay. Voice settings stores the default avatar mode on the Agent. A discussion can use that default or override it. Each call uses the mode chosen at admission. If its renderer is unavailable, the call opens with Portrait.

| Mode | Input | Presentation |
| --- | --- | --- |
| Portrait | Current Agent/outfit image | A static portrait with direct WebRTC audio |
| LivePortrait stills | The same image and short slices of Nova's own spoken text | Fresh expressive portraits from local inference. Audio plays directly. |

## Call ownership and transport

The optional renderer runs outside RedLeaf, on IPv4 loopback. The browser uses the same-origin Nova API through its normal app authentication. Nova checks the discussion and exact active voice leg against the authenticated caller. Nova relays only the asset bytes, bounded cues or PCM and the output frames. The renderer receives no Leaf credentials, user microphone or user captions. RedCompute still owns normal speech, captions and transcript events.

The visual stream is NDJSON over HTTP. One response delivers numbered JPEGs as each becomes available. Nova forwards the stream without building the full response. Ending, pausing or replacing the original voice leg closes the output stream and releases that renderer. Both modes play the original WebRTC audio directly.


## Adaptive expressions

LivePortrait takes the current portrait and calculates a new image whenever the assistant's caption changes. A local quantized multilingual text model scores the recent spoken text on the CPU. Its scores blend five independent controls for smile, eye widening, brow tension, squint and tilt. Face keypoints and head rotation change continuously with those values. The GPU renders the updated expression into the original image and preserves the surrounding composition. The visual returns to the listening portrait between replies. All processing stays local.

An explicit event from the voice layer can supply controls for a scene. It takes priority over caption inference for the current reply. The browser accepts a typed cue with a bounded value of zero through one for each provided control.

    {
      "type": "session.avatar.cue",
      "controls": { "smile": 0.62, "squint": 0.19, "tilt": 0.28 }
    }

The automatic path works from current caption events. The agent can later emit the explicit event. Optional actions are separate authored scene images resolved by the exact outfit fingerprint. An action cue such as `pet_cat` can use an image supplied for that outfit. The expression renderer continues to respond to dialogue without an action library.

## Local renderer

The launcher is [server.py](../scripts/voice-visuals/server.py). Install aiohttp, Pillow and NumPy in a local Python environment, along with the dependencies of each enabled provider. Run the renderer separately with `python scripts/voice-visuals/server.py --port 18863`. Set `NOVA_VOICE_VISUAL_RENDERER=http://127.0.0.1:18863/` in the Nova host's environment before starting it. If the renderer runs in WSL, the Windows host must be able to reach the same loopback address. An unreachable service leaves Portrait available.

### WSL renderer

On Windows, create the renderer's Python virtual environment from inside the WSL distribution at
`$HOME/.local/share/redleaf/nova/voice-visuals/venv`. Install the matching CUDA and AVTR-1
dependencies there. A Python venv on a Windows-mounted volume can create Linux symlinks that
RedLeaf's Data Move refuses to copy. Keep the venv on the distribution's native filesystem.

The model and AVTR-1 source files can stay in Nova's plugin data under
`PluginData/nova/voice-visuals-runtime/runtime/`. Pass that directory's WSL path to
[run-wsl.sh](../scripts/voice-visuals/run-wsl.sh). It loads the native venv and its CUDA libraries
and serves the renderer on port 18863. Run the same command with `--check` to check the
Python dependencies and CUDA without opening the renderer port.

```bash
bash /path/to/nova/scripts/voice-visuals/run-wsl.sh /path/to/voice-visuals-runtime/runtime --check
bash /path/to/nova/scripts/voice-visuals/run-wsl.sh /path/to/voice-visuals-runtime/runtime
```

For a managed Windows launch, use the matching distribution with
`wsl.exe -d <distribution> --exec bash <launcher> <model-runtime-directory>`.
Keep the managed process working directory outside the RedLeaf data root. During a RedLeaf
data move, update the model directory argument to the new WSL path before restarting the
renderer. The native venv path and the Windows loopback URL stay the same.

For LivePortrait, configure these paths.

- `NOVA_VISUAL_LIVEPORTRAIT_MODEL_ROOT` points to the local AVTR-1 model directory. The local imported renderer revision is [eb1e5a8](https://github.com/avaturn-live/avtr-1/tree/eb1e5a89ed7bec3debe712b090efd676b3a420bd) and the accompanying model revision is [4c9bd55](https://huggingface.co/avaturn-live/avtr-1/tree/4c9bd5550f2617d0409ac602f75378502f675731). Add that source tree's `src` directory to PYTHONPATH. Use the runtime's CUDA matching build artifacts. The adapter uses the TensorRT FP16 warp, stitch and MODNet engines and the fixed-batch ONNX decoder with FP16 weights and FP32 I/O. [prepare-decoder.py](../scripts/voice-visuals/prepare-decoder.py) derives the decoder from AVTR-1's built `build_artifacts/decoder.onnx`.
- `NOVA_VISUAL_EMOTION_MODEL_ROOT` points to the directory containing `labels.json`, `tokenizer.json` and `onnx/model_quantized.onnx` from the pinned [Thymos model revision](https://huggingface.co/Zeolit/lettuce-thymos-26m-v1/tree/57219928da2daf26201012d0aafcc3d58dea74d0). The adapter uses `tokenizers` and ONNX Runtime with the CPU execution provider.
- `NOVA_VISUAL_ACTIONS` is optional. Its JSON array contains objects with `action`, `portrait` and `image`. Image paths are relative to the manifest. An action image is a JPEG up to 262,500 bytes.

The source includes the local service and integration code. Obtain the vendor models and runtime separately under their terms. The AVTR-1 renderer is noncommercial under its [component-specific terms](https://github.com/avaturn-live/avtr-1/blob/eb1e5a89ed7bec3debe712b090efd676b3a420bd/LICENSE.md).
