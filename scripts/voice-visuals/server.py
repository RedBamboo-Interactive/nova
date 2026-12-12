"""Loopback avatar service for Nova Voice Live. Content lives only for its call."""
import argparse
import asyncio
import base64
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
import hashlib
import json
import logging
import os
from pathlib import Path
import re
import tempfile

from aiohttp import web

from emotion import CONTROLS

PICTURES = {"image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp"}
MAX_IMAGE = 4_194_304
MAX_JPEG = 262_500
MAX_CALLS = 4
LOOPBACK = "127.0.0.1"
log = logging.getLogger(__name__)


@dataclass
class Call:
    mode: str
    portrait_hash: str
    frames: asyncio.Queue = field(default_factory=lambda: asyncio.Queue(64))
    closed: bool = False
    listening: bool = False
    stopping: bool = False
    prepared: object = None
    sequence: int = -1
    face: dict = field(default_factory=dict)
    cue_task: asyncio.Task | None = None
    cue_lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    deadline: asyncio.TimerHandle | None = None

    def publish(self, index: int, jpeg: bytes):
        if self.closed:
            return
        if len(jpeg) > MAX_JPEG:
            raise ValueError("Avatar JPEG exceeds frame limit")
        if self.frames.full():
            self.frames.get_nowait()
        self.frames.put_nowait((index, jpeg))

    def end(self):
        if self.closed:
            return
        self.closed = True
        if self.deadline is not None:
            self.deadline.cancel()
        while not self.frames.empty():
            self.frames.get_nowait()
        self.frames.put_nowait(None)


class Service:
    def __init__(self, staging: Path, portrait_models: Path | None, emotion_model: Path | None, loc=None, actions=None):
        self.staging, self.portrait_models, self.loc = staging, portrait_models, loc
        self.actions = actions or {}
        self.portrait = None
        self.emotion_model = emotion_model
        self.emotion = None
        self.executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="liveportrait")
        self.warming = None
        self.calls = {}

    def app(self):
        app = web.Application(client_max_size=MAX_IMAGE, middlewares=[loopback_only])
        app.add_routes([
            web.get("/options", self.options),
            web.post(r"/calls/{id:[a-zA-Z0-9_-]{1,120}}/{mode:liveportrait|locavatar}", self.open),
            web.post(r"/calls/{id:[a-zA-Z0-9_-]{1,120}}/audio", self.audio),
            web.post(r"/calls/{id:[a-zA-Z0-9_-]{1,120}}/cue", self.cue),
            web.get(r"/calls/{id:[a-zA-Z0-9_-]{1,120}}/frames", self.frames),
            web.delete(r"/calls/{id:[a-zA-Z0-9_-]{1,120}}", self.close),
        ])
        app.on_startup.append(self.start)
        app.on_cleanup.append(self.shutdown)
        return app

    async def portrait_thread(self, work, *args):
        return await asyncio.get_running_loop().run_in_executor(self.executor, work, *args)

    async def start(self, _app):
        if self.portrait_models is not None and self.emotion_model is not None:
            self.warming = asyncio.create_task(self.warm_portrait())
        if self.loc is not None:
            self.loc.warm()

    async def warm_portrait(self):
        def load():
            from liveportrait import LivePortrait
            from emotion import EmotionModel
            return LivePortrait(self.portrait_models), EmotionModel(self.emotion_model)
        try:
            self.portrait, self.emotion = await self.portrait_thread(load)
            log.info("LivePortrait is warm")
        except Exception:
            log.exception("Could not load LivePortrait")

    async def shutdown(self, _app):
        if self.loc is not None:
            self.loc.shutting_down = True
        for key in list(self.calls):
            await self.drop(key)
        if self.loc is not None:
            await self.loc.shutdown()
        if self.warming is not None:
            await self.warming
        self.executor.shutdown(wait=True)

    def modes(self):
        modes = []
        if self.portrait is not None:
            modes.append("liveportrait")
        if self.loc is not None and self.loc.ready:
            modes.append("locavatar")
        return modes

    async def options(self, _request):
        return web.json_response({
            "modes": self.modes(),
            "preparableModes": ["locavatar"] if self.loc is not None else [],
        })

    async def open(self, request):
        key, mode = request.match_info["id"], request.match_info["mode"]
        previous = self.calls.get(key)
        if previous is not None:
            raise web.HTTPConflict()
        supported = self.loc is not None if mode == "locavatar" else self.portrait is not None
        if len(self.calls) >= MAX_CALLS or not supported:
            raise web.HTTPServiceUnavailable()
        length = request.content_length
        ext = PICTURES.get(request.content_type)
        if ext is None or length is None or not 0 < length <= MAX_IMAGE:
            raise web.HTTPBadRequest()
        content = await request.read()
        if len(content) != length or key in self.calls or len(self.calls) >= MAX_CALLS:
            raise web.HTTPConflict()
        call = Call(mode, hashlib.sha256(content).hexdigest())
        self.calls[key] = call
        accepted = False
        try:
            if mode == "locavatar":
                if not await self.loc.attach(call, content, ext):
                    raise web.HTTPServiceUnavailable()
            else:
                def prepare():
                    with tempfile.NamedTemporaryFile(dir=self.staging, suffix=ext) as file:
                        file.write(content)
                        file.flush()
                        return self.portrait.prepare(Path(file.name), key)
                call.prepared = await self.portrait_thread(prepare)
            if call.closed:
                raise web.HTTPConflict()
            call.deadline = asyncio.get_running_loop().call_later(8, lambda: asyncio.create_task(self.drop(key, call)))
            accepted = True
            return web.Response(status=201)
        except (OSError, RuntimeError, ValueError):
            log.exception("Could not prepare %s call", mode)
            raise web.HTTPUnprocessableEntity() from None
        finally:
            if not accepted:
                await self.drop(key, call)

    def get_call(self, request, mode=None):
        call = self.calls.get(request.match_info["id"])
        if call is None or call.closed or (mode is not None and call.mode != mode):
            raise web.HTTPNotFound()
        return call

    async def drop(self, key, expected=None):
        call = self.calls.get(key)
        if call is None or (expected is not None and expected is not call) or call.stopping:
            return
        call.stopping = True
        call.end()
        try:
            if call.mode == "locavatar" and self.loc.active is not None and self.loc.active.call is call:
                await self.loc.active.finish()
            if call.cue_task is not None:
                await call.cue_task
        finally:
            if self.calls.get(key) is call:
                del self.calls[key]

    async def audio(self, request):
        call = self.get_call(request, "locavatar")
        if request.content_length != 48_000 or request.content_type != "application/octet-stream":
            raise web.HTTPBadRequest()
        mono = await request.read()
        runner = self.loc.active
        if runner is None or runner.call is not call or call.closed:
            raise web.HTTPGone()
        if len(mono) != 48_000 or not await runner.audio(mono):
            raise web.HTTPServiceUnavailable()
        return web.Response(status=204)

    async def cue(self, request):
        call = self.get_call(request, "liveportrait")
        if not 0 < (request.content_length or 0) <= 1024 or request.content_type != "application/json":
            raise web.HTTPBadRequest()
        try:
            cue = await request.json()
        except (ValueError, UnicodeError):
            raise web.HTTPBadRequest() from None
        if not isinstance(cue, dict):
            raise web.HTTPBadRequest()
        sequence, action = cue.get("sequence"), cue.get("action")
        text, controls = cue.get("text"), cue.get("controls")
        if (type(sequence) is not int or not 0 <= sequence < 2**32
                or (action is not None and (not isinstance(action, str)
                    or not re.fullmatch(r"[a-z][a-z0-9_]{0,31}", action)))
                or (text is not None and (not isinstance(text, str) or not 1 <= len(text) <= 200))
                or (controls is not None and (not isinstance(controls, dict) or not all(
                    name in CONTROLS and type(value) in (int, float) and 0 <= value <= 1
                    for name, value in controls.items())))
                or (text is None) == (controls is None)):
            raise web.HTTPBadRequest()
        if call.closed or call.prepared is None:
            raise web.HTTPConflict()
        async with call.cue_lock:
            if sequence <= call.sequence:
                return web.Response(status=204)
            call.sequence = sequence
            if call.cue_task is not None:
                await call.cue_task
            if not call.closed and sequence == call.sequence:
                jpeg = self.actions.get((call.portrait_hash, action))
                call.cue_task = asyncio.create_task(self.draw(call, sequence, text, controls, jpeg))
        return web.Response(status=204)

    async def draw(self, call, sequence, text, controls, jpeg):
        def draw_face():
            target = self.emotion.analyze(text) if text is not None else controls
            if target:
                target = {name: .88 * target.get(name, 0.) + .12 * call.face.get(name, 0.) for name in CONTROLS}
            return target, self.portrait.render(call.prepared, target)

        try:
            face = {}
            if jpeg is None:
                face, jpeg = await self.portrait_thread(draw_face)
            if sequence == call.sequence:
                call.face = face
                call.publish(sequence, jpeg)
        except Exception:
            log.exception("Could not render LivePortrait cue")
            call.end()

    async def frames(self, request):
        call = self.get_call(request)
        if call.listening:
            raise web.HTTPConflict()
        call.listening = True
        call.deadline.cancel()
        response = web.StreamResponse(headers={
            "Content-Type": "application/x-ndjson", "Cache-Control": "no-store",
            "X-Accel-Buffering": "no",
        })
        try:
            await response.prepare(request)
            # Start delivery before the browser releases its first audio packet.
            await response.write(b"\n")
            while True:
                try:
                    item = await asyncio.wait_for(call.frames.get(), 3)
                except asyncio.TimeoutError:
                    await response.write(b"\n")
                    continue
                if item is None:
                    break
                frame, jpeg = item
                payload = {"frame": frame, "jpeg": base64.b64encode(jpeg).decode("ascii")}
                await response.write(json.dumps(payload, separators=(",", ":")).encode() + b"\n")
        except ConnectionError:
            pass
        finally:
            await self.drop(request.match_info["id"], call)
        return response

    async def close(self, request):
        await self.drop(request.match_info["id"])
        return web.Response(status=204)


@web.middleware
async def loopback_only(request, handler):
    # Also reject arbitrary Host values to prevent a redirected DNS name reaching this port.
    if (request.remote != LOOPBACK or request.host.partition(":")[0] != LOOPBACK
            or "Origin" in request.headers or "Sec-Fetch-Site" in request.headers):
        raise web.HTTPForbidden()
    response = await handler(request)
    return response


def configured_path(name):
    value = os.environ.get(name)
    return Path(value).resolve(strict=True) if value else None


def read_actions():
    manifest = configured_path("NOVA_VISUAL_ACTIONS")
    actions = {}
    if manifest:
        for item in json.loads(manifest.read_text(encoding="utf-8")):
            source = (manifest.parent / item["portrait"]).read_bytes()
            jpeg = (manifest.parent / item["image"]).read_bytes()
            if len(jpeg) > MAX_JPEG or not jpeg.startswith(b"\xff\xd8"):
                raise ValueError("Action image must be a bounded JPEG")
            actions[(hashlib.sha256(source).hexdigest(), item["action"])] = jpeg
    return actions


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=18863)
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(name)s %(levelname)s %(message)s")
    logging.getLogger("aiohttp.access").setLevel(logging.WARNING)
    with tempfile.TemporaryDirectory(prefix="nova-avatar-") as directory:
        staging = Path(directory)
        loc = None
        loc_args = [configured_path("NOVA_VISUAL_LOC_" + name) for name in ("BIN", "MODELS", "PORTRAIT")]
        if any(loc_args):
            if not all(loc_args):
                parser.error("LocAvatar needs NOVA_VISUAL_LOC_BIN, NOVA_VISUAL_LOC_MODELS and NOVA_VISUAL_LOC_PORTRAIT")
            from locavatar import LocAvatar
            loc = LocAvatar(*loc_args, staging)
        service = Service(staging, configured_path("NOVA_VISUAL_LIVEPORTRAIT_MODEL_ROOT"),
                          configured_path("NOVA_VISUAL_EMOTION_MODEL_ROOT"), loc, read_actions())
        web.run_app(service.app(), host=LOOPBACK, port=args.port, shutdown_timeout=8)


if __name__ == "__main__":
    main()
