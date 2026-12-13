import io
import unittest
from unittest.mock import patch

import cv2
import numpy as np
from PIL import Image

from locavatar import FrameEncoder
from locavatar_stabilizer import PortraitStabilizer


class PortraitStabilizationTests(unittest.TestCase):
    def setUp(self):
        random = np.random.default_rng(4)
        self.reference = np.full((512, 512, 3), (50, 70, 90), dtype=np.uint8)
        face = cv2.GaussianBlur(random.integers(0, 255, (112, 112), dtype=np.uint8), (3, 3), 0)
        self.reference[144:256, 200:312] = face[..., None]
        upright = cv2.getRotationMatrix2D((256, 256), 0, 1)
        with patch("locavatar_stabilizer.find_face", return_value=(upright, (200, 144, 112, 112))):
            self.stabilizer = PortraitStabilizer.prepare(self.reference)
        self.assertIsNotNone(self.stabilizer)

    def test_locks_background_and_aligns_motion_without_erasing_the_mouth(self):
        spoken = self.reference.copy()
        spoken[220:233, 246:268] = (230, 25, 25)
        for dx, dy in [(9, -7), (-8, 5), (0, 0)]:
            with self.subTest(dx=dx, dy=dy):
                generated = cv2.warpAffine(spoken, np.float32([[1, 0, dx], [0, 1, dy]]), (512, 512))
                generated[31:110, 28:119] = 220
                stable = self.stabilizer.apply(generated)
                self.assertEqual(self.stabilizer.missed, 0)
                np.testing.assert_array_equal(stable[:130], self.reference[:130])
                np.testing.assert_array_equal(stable[300:], self.reference[300:])
                np.testing.assert_allclose(stable[225:228, 252:261], spoken[225:228, 252:261], atol=2)
                error = abs(stable[170:197, 230:274].astype(int) - self.reference[170:197, 230:274])
                self.assertLess(error.mean(), 4)

    def test_holds_short_tracking_losses_then_returns_to_the_source(self):
        valid = self.reference.copy()
        valid[220:233, 246:268] = (230, 25, 25)
        previous = self.stabilizer.apply(valid)
        lost = np.zeros_like(valid)
        for _ in range(4):
            np.testing.assert_array_equal(self.stabilizer.apply(lost), previous)
        self.assertLess(self.stabilizer.apply(lost)[226, 255, 0], previous[226, 255, 0])
        for _ in range(11):
            result = self.stabilizer.apply(lost)
        np.testing.assert_array_equal(result, self.reference)
        np.testing.assert_array_equal(self.stabilizer.apply(valid), previous)

    def test_frame_encoder_keeps_number_and_order_when_no_face_is_detected(self):
        portrait = io.BytesIO()
        Image.fromarray(self.reference).save(portrait, format="PNG")
        first = np.full_like(self.reference, 35)
        second = np.full_like(self.reference, 200)
        with patch("locavatar.PortraitStabilizer.prepare", return_value=None) as prepare:
            encoder = FrameEncoder(portrait.getvalue())
            frames = encoder.encode(first.tobytes() + second.tobytes())
            later = encoder.encode(first.tobytes())
        self.assertEqual(len(frames), 2)
        self.assertEqual(len(later), 1)
        self.assertEqual(prepare.call_count, 1)
        for frame, level in zip(frames + later, (35, 200, 35)):
            with Image.open(io.BytesIO(frame)) as image:
                self.assertEqual(image.size, (512, 512))
                self.assertEqual(image.getpixel((100, 100)), (level,) * 3)
