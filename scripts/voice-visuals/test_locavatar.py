import asyncio
import hashlib
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from locavatar import LocAvatar


class AcceptedCall:
    def __init__(self, worker, call, number, image):
        self.started = asyncio.Event()
        self.receiving = False

    async def run(self):
        self.receiving = True
        self.started.set()


class LocAvatarPreparationTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        root = Path(self.directory.name)
        self.previous = b"previous portrait"
        self.selected = b"current portrait"
        self.renderer = LocAvatar(root / "worker", root / "models", root / "outfit.png", root)
        self.renderer.process = SimpleNamespace(returncode=None)
        self.renderer.ready = True
        self.renderer.supports_portrait_updates = True
        self.renderer.identity = hashlib.sha256(self.previous).digest()
        self.call = SimpleNamespace(closed=False)
        self.commands = []
        self.can_reply = asyncio.Event()
        self.can_reply.set()
        self.renderer.send = self.send
        self.renderer.header = self.header
        mock = patch("locavatar.RollingCall", AcceptedCall)
        mock.start()
        self.addCleanup(mock.stop)

    async def send(self, payload):
        self.commands.append((payload["id"], Path(payload["prepare_portrait"]).read_bytes()))

    async def header(self):
        await self.can_reply.wait()
        return {"event": "portrait_ready", "id": self.commands[-1][0]}

    async def test_reuses_worker_and_prepares_each_changed_portrait(self):
        worker = self.renderer.process
        self.assertTrue(await self.renderer.attach(self.call, self.selected, ".png"))
        self.assertEqual(self.commands, [(1, self.selected)])
        self.assertFalse(await self.renderer.attach(self.call, self.previous, ".png"))
        self.renderer.active = None

        self.assertTrue(await self.renderer.attach(self.call, self.previous, ".png"))
        self.assertEqual(self.commands, [(1, self.selected), (2, self.previous)])
        self.assertIs(self.renderer.process, worker)

    async def test_timeout_leaves_portrait_preparation_running_for_the_next_call(self):
        self.can_reply.clear()
        with patch("locavatar.CALL_PREPARATION_TIMEOUT", 0.02):
            self.assertFalse(await self.renderer.attach(self.call, self.selected, ".png"))
        self.assertIsNone(self.renderer.active)
        self.assertFalse(self.renderer.preparing.done())

        self.can_reply.set()
        self.assertTrue(await self.renderer.attach(self.call, self.selected, ".png"))
        self.assertEqual(self.commands, [(1, self.selected)])

    async def test_closed_call_cannot_attach_after_portrait_preparation(self):
        self.can_reply.clear()
        pending = asyncio.create_task(self.renderer.attach(self.call, self.selected, ".png"))
        await asyncio.sleep(0)
        self.call.closed = True
        self.can_reply.set()

        self.assertFalse(await pending)
        self.assertIsNone(self.renderer.active)
        self.assertEqual(self.commands, [(1, self.selected)])

    async def test_older_worker_keeps_supporting_its_startup_portrait(self):
        self.renderer.supports_portrait_updates = False
        self.assertFalse(await self.renderer.attach(self.call, self.selected, ".png"))
        self.assertTrue(await self.renderer.attach(self.call, self.previous, ".png"))
        self.assertEqual(self.commands, [])

    async def test_call_during_cold_start_prepares_the_selected_portrait_in_background(self):
        self.renderer.ready = False
        warmup = asyncio.Event()

        async def simulate_warmup():
            await warmup.wait()
            self.renderer.ready = True

        def warm():
            self.renderer.warming = asyncio.create_task(simulate_warmup())

        self.renderer.warm = warm
        with patch("locavatar.CALL_PREPARATION_TIMEOUT", 0.02):
            self.assertFalse(await self.renderer.attach(self.call, self.selected, ".png"))
        self.assertIsNone(self.renderer.active)
        warmup.set()
        await self.renderer.preparing

        self.assertEqual(self.commands, [(1, self.selected)])
        self.assertTrue(await self.renderer.attach(self.call, self.selected, ".png"))
        self.assertEqual(self.commands, [(1, self.selected)])
