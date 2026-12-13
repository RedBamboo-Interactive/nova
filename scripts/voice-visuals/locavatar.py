"""Adapter for LocAvatar's continuous worker protocol on one warm GPU process."""
import asyncio
from collections import deque
import hashlib
import io
import json
import logging
import tempfile
from pathlib import Path

import numpy as np
from PIL import Image, ImageOps

from locavatar_stabilizer import PortraitStabilizer

SIZE = 512
FPS = 24
PCM_BLOCK_SIZE = 48_000
# Cold GPU model loading can take several minutes. Call setup uses its own short deadline.
STARTUP_TIMEOUT = 480
CALL_PREPARATION_TIMEOUT = 4
PORTRAIT_WORKER_TIMEOUT = 20
FRAME_BYTES = SIZE * SIZE * 3
PROMPT = (
    "Natural video call. Preserve the reference person's face, outfit, props, background and framing. "
    "Steady eye-level camera, relaxed shoulders, natural mouth shapes and subtle posture changes."
)
log = logging.getLogger(__name__)


class FrameEncoder:
    def __init__(self, image: bytes):
        self.image = image
        self.stabilizer = None

    def encode(self, rgb: bytes) -> list[bytes]:
        if self.image is not None:
            image, self.image = self.image, None
            try:
                with Image.open(io.BytesIO(image)) as portrait:
                    if max(portrait.size) <= 4096:
                        reference = ImageOps.fit(ImageOps.exif_transpose(portrait).convert("RGB"), (SIZE, SIZE),
                                                 Image.Resampling.LANCZOS)
                        self.stabilizer = PortraitStabilizer.prepare(np.asarray(reference))
            except (OSError, ValueError, Image.DecompressionBombError):
                log.warning("Could not prepare the LocAvatar portrait for stabilization", exc_info=True)

        frames = []
        for pixels in np.frombuffer(rgb, np.uint8).reshape(-1, SIZE, SIZE, 3):
            if self.stabilizer is not None:
                pixels = self.stabilizer.apply(pixels)
            output = io.BytesIO()
            Image.fromarray(pixels).save(output, format="JPEG", quality=82)
            frames.append(output.getvalue())
        return frames


class LocAvatar:
    def __init__(self, binary: Path, models: Path, portrait: Path, directory: Path):
        self.binary, self.models, self.portrait, self.directory = binary, models, portrait, directory
        self.identity = None
        self.supports_portrait_updates = False
        self.admission = asyncio.Lock()
        self.preparing = None
        self.process = None
        self.calls = 0
        self.active = None
        self.task = None
        self.ready = False
        self.warming = None
        self.shutting_down = False

    def warm(self):
        if self.shutting_down or (self.warming is not None and not self.warming.done()):
            return
        self.warming = asyncio.create_task(self._warm())

    async def _warm(self):
        try:
            # Model and request data never share the installed model directory.
            identity = hashlib.sha256(self.portrait.read_bytes()).digest()
            self.process = await asyncio.create_subprocess_exec(
                str(self.binary), "--live-worker", "--model-root", str(self.models), "--image", str(self.portrait),
                "--avatar-size", str(SIZE), str(SIZE), "--output", str(self.directory),
                "--cache-backbone-nvfp4", "--cache-refiner-nvfp4", "--sage-attention", "all", "--prompt", PROMPT,
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            )
            hello = await asyncio.wait_for(self.header(), STARTUP_TIMEOUT)
            self.supports_portrait_updates = hello.pop("portrait_updates", False) is True
            if hello != {"event": "ready", "width": SIZE, "height": SIZE, "fps": FPS}:
                raise RuntimeError("Unexpected LocAvatar worker protocol")
            # Exercise the native decoder and CUDA kernels before advertising readiness.
            await self.send({"id": 0, "duration": 2, "quiet": True, "seed": 42})
            await asyncio.wait_for(self._drain_warmup(), STARTUP_TIMEOUT)
            self.identity = identity
            self.ready = True
            log.info("LocAvatar is warm at %s×%s and %s fps", SIZE, SIZE, FPS)
        except (OSError, RuntimeError, ValueError, asyncio.TimeoutError, asyncio.IncompleteReadError):
            log.exception("Could not warm LocAvatar")
            await self.terminate()

    async def _drain_warmup(self):
        while True:
            header = await self.header()
            if header.get("event") == "done":
                return
            size = header.get("rgb_bytes", 0) + header.get("pcm_bytes", 0)
            if header.get("event") != "frames" or not 0 < size <= 13 * (FRAME_BYTES + 8_000):
                raise RuntimeError("Unexpected LocAvatar warmup frame")
            await self.process.stdout.readexactly(size)

    async def header(self):
        line = await self.process.stdout.readline()
        if not line:
            raise RuntimeError("LocAvatar worker exited")
        message = json.loads(line)
        if not isinstance(message, dict):
            raise RuntimeError("LocAvatar worker sent an invalid message")
        return message

    async def send(self, payload):
        self.process.stdin.write(json.dumps(payload).encode() + b"\n")
        await self.process.stdin.drain()

    async def _prepare_portrait(self, image: bytes, extension: str, identity: bytes, request_id: int):
        try:
            with tempfile.TemporaryDirectory(dir=self.directory) as directory:
                file = Path(directory) / ("portrait" + extension)
                file.write_bytes(image)
                await self.send({"prepare_portrait": str(file), "id": request_id})
                reply = await asyncio.wait_for(self.header(), PORTRAIT_WORKER_TIMEOUT)
            if reply.get("id") == request_id and reply.get("event") == "portrait_error":
                log.warning("LocAvatar rejected portrait: %s", str(reply.get("message", ""))[:500])
                return
            if reply != {"event": "portrait_ready", "id": request_id}:
                raise RuntimeError("Unexpected LocAvatar portrait response")
            self.identity = identity
            log.info("LocAvatar prepared the call portrait")
        except (OSError, RuntimeError, ValueError, asyncio.TimeoutError):
            log.exception("Could not prepare the LocAvatar portrait")
            await self.terminate()
            self.warm()

    async def _prepare_for_call(self, image: bytes, extension: str, identity: bytes, request_id: int):
        if self.process is not None and self.process.returncode is not None:
            self.ready = False
        if not self.ready:
            self.warm()
            if self.warming is not None:
                await self.warming
        if self.ready and self.supports_portrait_updates and self.identity != identity:
            await self._prepare_portrait(image, extension, identity, request_id)

    async def attach(self, call, image: bytes, extension: str) -> bool:
        if self.shutting_down or self.active is not None or self.admission.locked():
            return False
        async with self.admission:
            identity = hashlib.sha256(image).digest()
            self.calls += 1
            try:
                async with asyncio.timeout(CALL_PREPARATION_TIMEOUT):
                    if self.preparing is not None and not self.preparing.done():
                        await asyncio.shield(self.preparing)
                    if (not self.ready or self.process is None or self.process.returncode is not None
                            or identity != self.identity):
                        self.preparing = asyncio.create_task(self._prepare_for_call(image, extension, identity, self.calls))
                        await asyncio.shield(self.preparing)
                    if (not self.ready or self.process is None or self.process.returncode is not None
                            or call.closed or self.identity != identity):
                        return False
                    self.active = runner = RollingCall(self, call, self.calls, image)
                    self.task = asyncio.create_task(runner.run())
                    await runner.started.wait()
                    return runner.receiving
            except TimeoutError:
                return False

    async def terminate(self):
        self.ready = False
        process = self.process
        if process is not None and process.returncode is None:
            try:
                process.kill()
            except ProcessLookupError:
                pass
            await process.wait()
        if self.process is process:
            self.process = None

    async def shutdown(self):
        self.shutting_down = True
        if self.warming is not None and not self.warming.done():
            self.warming.cancel()
            await asyncio.gather(self.warming, return_exceptions=True)
        if self.preparing is not None and not self.preparing.done():
            self.preparing.cancel()
            await asyncio.gather(self.preparing, return_exceptions=True)
        if self.active is not None:
            await self.active.finish()
        await self.terminate()


class RollingCall:
    def __init__(self, worker: LocAvatar, call, number: int, image: bytes):
        self.worker, self.call, self.number = worker, call, number
        self.encoder = FrameEncoder(image)
        self.pending = deque()
        self.sent = 0
        self.receiving = False
        self.started = asyncio.Event()
        self.send_lock = asyncio.Lock()

    async def audio(self, mono: bytes) -> bool:
        async with self.send_lock:
            if not self.receiving or len(self.pending) >= 6:
                return False
            file = self.worker.directory / f"audio-{self.number}-{self.sent}.pcm"
            self.sent += 1
            stereo = np.frombuffer(mono, dtype="<i2").repeat(2)
            file.write_bytes(stereo.tobytes())
            self.pending.append(file)
            await self.worker.send({"id": self.number, "pcm": str(file)})
            return True

    async def finish(self):
        async with self.send_lock:
            if self.receiving:
                self.receiving = False
                try:
                    # Interrupt pending generation so no audio from this leg reaches the next call.
                    await self.worker.send({"cancel": self.number})
                except (OSError, AttributeError):
                    pass
        task = self.worker.task
        if task is not None and not task.done():
            try:
                await asyncio.wait_for(asyncio.shield(task), 5)
            except asyncio.TimeoutError:
                await self.worker.terminate()
                await task

    async def run(self):
        worker = self.worker
        frame = 0
        block = 0
        healthy = False
        try:
            await worker.send({"id": self.number, "rolling": True, "seed": 42})
            self.receiving = True
            self.started.set()
            while True:
                header = await asyncio.wait_for(worker.header(), 20)
                if header["event"] in {"done", "cancelled"}:
                    healthy = True
                    break
                count = 13 if frame == 0 else 12
                if (header["event"] != "frames" or header["count"] != count or header["block"] != block
                        or header["rgb_bytes"] != count * FRAME_BYTES or header["pcm_bytes"] != count * 8_000):
                    raise RuntimeError("Malformed LocAvatar frame window")
                rgb = await worker.process.stdout.readexactly(header["rgb_bytes"])
                await worker.process.stdout.readexactly(header["pcm_bytes"])
                block += 1
                self.pending.popleft().unlink(missing_ok=True)
                if self.receiving:
                    for jpeg in await asyncio.to_thread(self.encoder.encode, rgb):
                        self.call.publish(frame, jpeg)
                        frame += 1
        except (OSError, RuntimeError, ValueError, KeyError, asyncio.TimeoutError, asyncio.IncompleteReadError):
            log.exception("LocAvatar closed a rolling call")
        finally:
            self.started.set()
            self.receiving = False
            for file in self.pending:
                file.unlink(missing_ok=True)
            self.call.end()
            if not healthy:
                await worker.terminate()
            worker.active = None
            if not healthy:
                worker.warm()
