"""Validated edit decisions with stable clip identity."""

from dataclasses import dataclass, field, asdict, fields
import math
import uuid
from typing import Optional


def number(value, name, low, high):
    if (
        isinstance(value, bool)
        or not isinstance(value, (int, float))
        or not math.isfinite(value)
    ):
        raise ValueError(f"{name} must be a finite number.")
    if not low <= value <= high:
        raise ValueError(f"{name} must be between {low} and {high}.")
    return float(value)


def ms(value):
    return None if value is None else int(round(value * 1000))


@dataclass
class Clip:
    source: str
    start: Optional[float] = None
    end: Optional[float] = None
    fade_in: float = 0.0
    fade_out: float = 0.0
    gain_db: float = 0.0
    detected_start: Optional[float] = None
    detected_end: Optional[float] = None
    id: str = field(default_factory=lambda: uuid.uuid4().hex)
    locked: bool = False
    analysis_version: Optional[str] = None

    def validate(self):
        if (
            not isinstance(self.source, str)
            or not self.source
            or len(self.source) > 4096
        ):
            raise ValueError("Clip source must be a nonempty string.")
        if not isinstance(self.id, str) or not self.id or len(self.id) > 128:
            raise ValueError("Invalid clip ID.")
        if not isinstance(self.locked, bool):
            raise ValueError("locked must be a boolean.")
        if self.analysis_version is not None and (
            not isinstance(self.analysis_version, str)
            or len(self.analysis_version) > 128
        ):
            raise ValueError("Invalid analysis version.")
        for key in ("start", "end", "detected_start", "detected_end"):
            val = getattr(self, key)
            if val is not None:
                number(val, key, 0, 1200)
        for key in ("fade_in", "fade_out"):
            number(getattr(self, key), key, 0, 1200)
        number(self.gain_db, "gain_db", -60, 24)
        if self.start is not None and self.end is not None and self.end <= self.start:
            raise ValueError("Clip end must be after its start.")
        return self

    def is_explicit(self):
        return self.start is not None or self.end is not None

    def to_dict(self):
        return asdict(self)

    @classmethod
    def from_dict(cls, data):
        if not isinstance(data, dict) or set(data) - {f.name for f in fields(cls)}:
            raise ValueError("Invalid clip fields.")
        try:
            return cls(**data).validate()
        except TypeError as exc:
            raise ValueError("Clip source is required.") from exc


@dataclass
class Collection:
    name: str = "Untitled Mix"
    clips: list[Clip] = field(default_factory=list)

    def add(self, clip):
        self.clips.append(clip)

    def sample_rate(self):
        return 44100

    def to_dict(self):
        return asdict(self)

    @classmethod
    def from_dict(cls, data):
        if not isinstance(data, dict) or not isinstance(data.get("clips", []), list):
            raise ValueError("Expected a collection object with a clips list.")
        if len(data.get("clips", [])) > 100:
            raise ValueError("At most 100 clips are supported.")
        name = data.get("name", "Untitled Mix")
        if not isinstance(name, str) or len(name) > 200:
            raise ValueError("Invalid collection name.")
        clips = [Clip.from_dict(c) for c in data.get("clips", [])]
        if len({c.id for c in clips}) != len(clips):
            raise ValueError("Clip IDs must be unique.")
        return cls(name=name, clips=clips)
