# Voice Live avatar modes

Nova's shell owns the voice call, the selected visual mode and its renderer. The Voice panel and Float both display the current frame from that call. Voice settings stores the default avatar mode on the Agent. A discussion can use that default or override it. Each call uses the mode chosen at admission. If its renderer is unavailable, the call opens with Portrait.

| Mode | Input | Presentation |
| --- | --- | --- |
| Portrait | Current Agent/outfit image | A static portrait with direct WebRTC audio |
| LivePortrait stills | The same image and short slices of Nova's own spoken text | Fresh expressive portraits from local inference. Audio plays directly. |
| LocAvatar video | The same image and the call's decoded assistant audio | Continuous 512 Ãƒâ€” 512 video at 24 fps with a 2.1 s audio buffer |

## Call ownership and transport

The optional renderer runs outside RedLeaf, on IPv4 loopback. The browser uses the same-origin Nova API through its normal app authentication. Nova checks the discussion and exact active voice leg against the authenticated caller. Nova relays only the asset bytes, bounded cues or PCM and the output frames. The renderer receives no Leaf credentials, user microphone or user captions. RedCompute still owns normal speech, captions and transcript events.

The visual stream is NDJSON over HTTP. One response delivers numbered JPEGs as each becomes available. The initial newline opens delivery before the first PCM packet. Nova forwards the stream without building the full response. Ending, pausing or replacing the original voice leg closes the output stream and releases that renderer. A LocAvatar reconnect briefly holds the last displayed frame before returning to the portrait. Real-time word delivery follows the original WebRTC audio path in Portrait and LivePortrait.

For LocAvatar, an AudioWorklet copies half-second blocks of decoded assistant audio at 48 kHz. It preserves the original audio in the playback path. A Web Audio delay shares the playback clock with the video presenter. The native worker keeps its latent and decoder context across blocks and uses half a second of PCM lookahead. An interruption drops the delayed audio line and any pre-interruption video while keeping the worker and its clock attached. The renderer aligns each generated face to the source portrait before blending it back. The original composition and background stay still. Portraits without a detectable face keep the native output. If capture setup fails, the same call resumes direct audio.

## Adaptive expressions

LivePortrait takes the current portrait and calculates a new image whenever the assistant's caption changes. A local quantized multilingual text model scores the recent spoken text on the CPU. Its scores blend five independent controls for smile, eye widening, brow tension, squint and tilt. Face keypoints and head rotation change continuously with those values. The GPU renders the updated expression into the original image and preserves the surrounding composition. The visual returns to the listening portrait between replies. All processing stays local.

An explicit event from the voice layer can supply controls for a scene. It takes priority over caption inference for the current reply. The browser accepts a typed cue with a bounded value of zero through one for each provided control.

    {
      "type": "session.avatar.cue",
      "controls": { "smile": 0.62, "squint": 0.19, "tilt": 0.28 }
    }

The automatic path works from current caption events. Luna and Sol can later emit the explicit event. Optional actions are separate authored scene images resolved by the exact outfit fingerprint. An action cue such as `pet_cat` can use an image supplied for that outfit. The expression renderer continues to respond to dialogue without an action library.

## Local renderer

The launcher is [server.py](../scripts/voice-visuals/server.py). Install aiohttp, Pillow and NumPy in a local Python environment, along with the dependencies of each enabled provider. Run the renderer separately with `python scripts/voice-visuals/server.py --port 18863`. Set `NOVA_VOICE_VISUAL_RENDERER=http://127.0.0.1:18863/` in the Nova host's environment before starting it. If the renderer runs in WSL, the Windows host must be able to reach the same loopback address. An unreachable service leaves Portrait available.

For LivePortrait, configure these paths.

- `NOVA_VISUAL_LIVEPORTRAIT_MODEL_ROOT` points to the local AVTR-1 model directory. The local imported renderer revision is [eb1e5a8](https://github.com/avaturn-live/avtr-1/tree/eb1e5a89ed7bec3debe712b090efd676b3a420bd) and the accompanying model revision is [4c9bd55](https://huggingface.co/avaturn-live/avtr-1/tree/4c9bd5550f2617d0409ac602f75378502f675731). Add that source tree's `src` directory to PYTHONPATH. Use the runtime's CUDA matching build artifacts. The adapter uses the TensorRT FP16 warp, stitch and MODNet engines and the fixed-batch ONNX decoder with FP16 weights and FP32 I/O. [prepare-decoder.py](../scripts/voice-visuals/prepare-decoder.py) derives the decoder from AVTR-1's built `build_artifacts/decoder.onnx`.
- `NOVA_VISUAL_EMOTION_MODEL_ROOT` points to the directory containing `labels.json`, `tokenizer.json` and `onnx/model_quantized.onnx` from the pinned [Thymos model revision](https://huggingface.co/Zeolit/lettuce-thymos-26m-v1/tree/57219928da2daf26201012d0aafcc3d58dea74d0). The adapter uses `tokenizers` and ONNX Runtime with the CPU execution provider.
- `NOVA_VISUAL_ACTIONS` is optional. Its JSON array contains objects with `action`, `portrait` and `image`. Image paths are relative to the manifest. An action image is a JPEG up to 262,500 bytes.

For LocAvatar, install opencv-python-headless in the renderer environment and set `NOVA_VISUAL_LOC_BIN`, `NOVA_VISUAL_LOC_MODELS` and `NOVA_VISUAL_LOC_PORTRAIT`. Provision the [native source revision](https://github.com/locraftapp/locavatar/tree/777efaa6ae8b7eba3ed7fcf4032f2ca1411c955f) and the [Blackwell NVFP4 weights](https://huggingface.co/locraftapp/vidu-s3-avatar-mini-int4/tree/30d223fc2caafceb1785193a38465d8ca0ea8bad). Apply `scripts/voice-visuals/locavatar/patch-wsl-residency.py` to `engines/nvidia/vidu-s3/src/api/vidu_generate.cpp`. Apply `scripts/voice-visuals/locavatar/apply-rolling.py` to the same checkout root, then rebuild `vidu_generate`. The worker requires GPU-resident NVFP4 and the model manifest must refer to the NVFP4 backbone and refiner. The service keeps the worker and its GPU models warm for one concurrent call. With the current rolling patch, a call can prepare the exact selected portrait with the worker's resident image encoder. Voice gives setup a short deadline and falls back to Portrait if the worker is still starting, busy or unable to prepare the image. The ready modes and modes that can prepare on demand are reported separately. An older worker still supports its startup portrait.

The source includes the local service and integration code. Obtain the vendor models and runtime separately under their terms. The [Vidu S3 materials license](https://github.com/locraftapp/locavatar/blob/main/LICENSE) has territory and commercial restrictions. The AVTR-1 renderer is noncommercial under its [component-specific terms](https://github.com/avaturn-live/avtr-1/blob/eb1e5a89ed7bec3debe712b090efd676b3a420bd/LICENSE.md).
