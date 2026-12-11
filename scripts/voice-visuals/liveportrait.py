"""LivePortrait expression rendering through the local AVTR-1 runtime."""
import ctypes
import io
import math
from pathlib import Path

import roma
import torch
from PIL import Image
from avtr1_renderer.avatar_loader import AvatarLoader
from avtr1_renderer.components.liveportrait.motion_stitch import _transform_driving, _transform_source
from avtr1_renderer.components.putback import putback_chunk
from avtr1_renderer.models.decoder import DecoderInput, DecoderOutput
from avtr1_renderer.models.matting import MODNetInput, MODNetOutput
from avtr1_renderer.models.stitch import StitchInput, StitchOutput
from avtr1_renderer.models.warp import WarpInput, WarpOutput
from avtr1_renderer.runtime import load_engine

# Directions in the keypoint space. Controls blend together per utterance.
DIRECTIONS = {
    "smile": [(14, 1, -.026), (20, 1, -.016), (17, 1, .012), (17, 2, .006)],
    "widen": [(19, 1, .033), (19, 2, .008), (11, 1, -.016), (15, 1, -.016), (1, 1, .013), (2, 1, -.013)],
    "furrow": [(14, 1, .014), (20, 1, .012), (19, 1, -.015), (1, 0, .014), (2, 0, -.014)],
    "squint": [(11, 1, .018), (15, 1, .013), (13, 1, -.005)],
}



class LivePortrait:
    def __init__(self, directory: Path):
        runtime = directory / "renderer_runtime_artifacts"
        engines = directory / "renderer_runtime_artifacts_cc"
        ctypes.CDLL(str(runtime / "libgrid_sample_3d_plugin.so"))
        self.warp = load_engine(engines / "warp_network_b5_fp16.engine", WarpInput, WarpOutput)
        self.stitch = load_engine(engines / "stitch_network_b5_fp16.engine", StitchInput, StitchOutput)
        self.matting = load_engine(engines / "modnet_b5_fp16.engine", MODNetInput, MODNetOutput)
        with torch.cuda.stream(torch.cuda.Stream()):
            self.decoder = load_engine(directory / "build_artifacts/decoder-nova-fp16.onnx", DecoderInput, DecoderOutput)
            self.loader = AvatarLoader(
                engine_files={name: runtime / (name + ".onnx") for name in (
                    "insightface_det", "landmark106", "landmark203", "appearance_extractor", "motion_extractor"
                )},
                mask_template_path=directory / "avatars_artifacts/pasteback_mask.png",
                out_h=1024, out_w=1024, max_dim=1024,
            )
        torch.cuda.synchronize()

    @torch.inference_mode()
    def prepare(self, file: Path, call_id: str):
        with Image.open(file) as image:
            if max(image.size) > 4096:
                raise ValueError("Portrait dimensions exceed the renderer limit")
        cache = self.loader.load(file, avatar_id=call_id)
        return cache, _transform_source(cache.kp_info).contiguous()

    @torch.inference_mode()
    def render(self, prepared, controls: dict[str, float]) -> bytes:
        cache, source = prepared
        portrait = cache.source.unsqueeze(0)
        if any(controls.values()):
            info = cache.kp_info
            edited = info.exp.clone()
            for name, direction in DIRECTIONS.items():
                strength = controls.get(name, 0.)
                for key, axis, amount in direction:
                    edited[:, key, axis] += amount * strength
            tilt = controls.get("tilt", 0.)
            angle = [[-3 * controls.get("widen", 0.) + controls.get("furrow", 0.), 2 * tilt, -5 * tilt]]
            rotvec = torch.tensor(angle, dtype=torch.float32, device="cuda") * math.pi / 180
            rotation = info.R @ roma.rotvec_to_rotmat(rotvec)
            target = _transform_driving(edited, rotation, info)
            target = self.stitch(StitchInput(kp_source=source, kp_driving=target.contiguous())).out
            feature = self.warp(WarpInput(feature_3d=cache.f_s, kp_source=source, kp_driving=target.contiguous())).out
            face = self.decoder(DecoderInput(feature=feature)).output
            portrait, _ = putback_chunk(face.clamp(0, 1), cache, portrait, matting=self.matting)
        pixels = portrait[0].clamp(0, 1).mul(255).round().to(torch.uint8).permute(1, 2, 0).contiguous().cpu().numpy()
        output = io.BytesIO()
        Image.fromarray(pixels).save(output, format="JPEG", quality=85)
        return output.getvalue()
