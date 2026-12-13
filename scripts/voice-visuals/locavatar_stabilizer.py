"""Keep LocAvatar's generated facial motion inside the call's source portrait."""
import math

import cv2
import numpy as np


# Try the original orientation first, then common side tilts in portrait photography.
FACE_ANGLES = (0, -20, 20, -35, 35)
FLOW = {"winSize": (15, 15), "maxLevel": 2}


def find_face(gray):
    cascade = cv2.CascadeClassifier(cv2.data.haarcascades + "haarcascade_frontalface_default.xml")
    height, width = gray.shape
    for angle in FACE_ANGLES:
        upright = cv2.getRotationMatrix2D((width / 2, height / 2), angle, 1)
        image = gray if angle == 0 else cv2.warpAffine(gray, upright, (width, height))
        faces = cascade.detectMultiScale(image, scaleFactor=1.08, minNeighbors=5, minSize=(36, 36))
        if len(faces):
            return upright, max(faces, key=lambda box: int(box[2]) * int(box[3]))
    return None


class PortraitStabilizer:
    @classmethod
    def prepare(cls, portrait):
        gray = cv2.cvtColor(portrait, cv2.COLOR_RGB2GRAY)
        found = find_face(gray)
        if found is None:
            return None
        upright, face = found
        prepared = cls(portrait, gray, upright, face)
        return prepared if prepared.features is not None and len(prepared.features) >= 6 else None

    def __init__(self, portrait, gray, upright, face):
        x, y, width, height = face
        frame_height, frame_width = gray.shape
        inverse = cv2.invertAffineTransform(upright)

        # Only facial motion is pasted back. The softened edge stays inside the hair
        # and clothing. Track brow, eyes and nose independently of the mouth.
        yy, xx = np.ogrid[:frame_height, :frame_width]
        radius = np.hypot((xx - x - .5 * width) / (.55 * width),
                          (yy - y - .57 * height) / (.62 * height))
        alpha = np.clip((1 - radius) / .34, 0, 1).astype(np.float32)
        alpha *= alpha * (3 - 2 * alpha)
        alpha = cv2.warpAffine(alpha, inverse, (frame_width, frame_height))

        tracking = np.zeros(gray.shape, np.uint8)
        cv2.ellipse(tracking, (round(x + .5 * width), round(y + .40 * height)),
                    (round(.39 * width), round(.29 * height)), 0, 0, 360, 255, -1)
        tracking = cv2.warpAffine(tracking, inverse, (frame_width, frame_height), flags=cv2.INTER_NEAREST)
        left, top, area_width, area_height = cv2.boundingRect((alpha > 0).astype(np.uint8))
        margin = math.ceil(.30 * max(width, height)) + 8
        self.area = np.s_[max(0, top - margin):top + area_height + margin,
                          max(0, left - margin):left + area_width + margin]
        self.portrait = portrait
        self.reference = np.ascontiguousarray(gray[self.area])
        self.alpha = alpha[self.area][..., None]
        self.features = cv2.goodFeaturesToTrack(
            self.reference, maxCorners=64, qualityLevel=.015, minDistance=4, mask=tracking[self.area])
        self.center = np.array((self.reference.shape[1] / 2, self.reference.shape[0] / 2))
        self.max_shift = .28 * max(width, height)
        self.last_face = None
        self.missed = 0

    def register(self, gray):
        current, found, _ = cv2.calcOpticalFlowPyrLK(self.reference, gray, self.features, None, **FLOW)
        if current is None:
            return None
        back, returned, _ = cv2.calcOpticalFlowPyrLK(gray, self.reference, current, None, **FLOW)
        if back is None:
            return None
        consistent = np.linalg.norm(back[:, 0] - self.features[:, 0], axis=1) < 1.5
        good = found.ravel().astype(bool) & returned.ravel().astype(bool) & consistent
        if np.count_nonzero(good) < 6:
            return None
        transform, inliers = cv2.estimateAffinePartial2D(
            current[good], self.features[good], ransacReprojThreshold=1.75)
        if transform is None or np.count_nonzero(inliers) < max(6, math.ceil(.6 * np.count_nonzero(good))):
            return None
        step = transform[:, :2] @ self.center + transform[:, 2] - self.center
        scale = math.hypot(*transform[:, 0])
        roll = math.atan2(transform[1, 0], transform[0, 0])
        if np.linalg.norm(step) > self.max_shift or not .80 <= scale <= 1.25 or abs(roll) > math.radians(18):
            return None
        return transform

    def apply(self, generated):
        region = generated[self.area]
        gray = cv2.cvtColor(region, cv2.COLOR_RGB2GRAY)
        transform = self.register(gray)
        if transform is not None:
            self.last_face = cv2.warpAffine(region, transform, gray.shape[::-1], borderMode=cv2.BORDER_REPLICATE)
            self.missed = 0
        else:
            self.missed += 1

        # A blink can briefly interrupt tracking. Hold for a few frames, then
        # fade to the original face if the generator has lost the reference.
        strength = min(1., (16 - self.missed) / 12.)
        if self.last_face is None or strength <= 0:
            return self.portrait
        original = self.portrait[self.area]
        alpha = self.alpha * strength
        result = self.portrait.copy()
        result[self.area] = np.rint(original + (self.last_face.astype(np.float32) - original) * alpha).astype(np.uint8)
        return result
