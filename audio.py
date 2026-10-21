"""Validated, bounded soundfile I/O. Render buffers are float32 stereo."""

from __future__ import annotations
from math import gcd
from pathlib import Path
import numpy as np
import soundfile as sf

TARGET_SR = 44100
MAX_DURATION_S = 1200
FORMAT_MAP = {
    ".wav": "WAV",
    ".flac": "FLAC",
    ".ogg": "OGG",
    ".opus": "OGG",
    ".mp3": "MP3",
    ".aiff": "AIFF",
    ".aif": "AIFF",
    ".au": "AU",
    ".caf": "CAF",
    ".w64": "W64",
}
SUPPORTED_EXTENSIONS = {
    ext for ext, fmt in FORMAT_MAP.items() if fmt in sf.available_formats()
}


class AudioError(ValueError):
    """Invalid or unsupported audio, safe to display to a local user."""


def validate(data):
    arr = np.asarray(data, dtype=np.float32)
    if arr.ndim == 1:
        arr = arr[:, None]
    if arr.ndim != 2 or arr.shape[1] not in (1, 2):
        raise AudioError(
            "Only mono and stereo audio are supported; downmix multichannel audio first."
        )
    if not np.isfinite(arr).all():
        raise AudioError("Audio contains non-finite samples.")
    return arr


def stereo(data):
    arr = validate(data)
    return np.repeat(arr, 2, axis=1) if arr.shape[1] == 1 else arr


def read(path, target_sr=TARGET_SR):
    try:
        info = sf.info(path)
        if info.channels not in (1, 2):
            raise AudioError("Only mono and stereo files are supported.")
        if (
            info.frames <= 0
            or info.duration > MAX_DURATION_S
            or not 8000 <= info.samplerate <= 192000
        ):
            raise AudioError(
                f"Audio must be nonempty, at most {MAX_DURATION_S // 60} minutes, and 8–192 kHz."
            )
        data, sr = sf.read(path, dtype="float32", always_2d=True)
        data = validate(data)
        if sr != target_sr:
            data = resample(data, sr, target_sr)
        return np.ascontiguousarray(stereo(data), dtype=np.float32)
    except AudioError:
        raise
    except (RuntimeError, ValueError, OSError) as exc:
        raise AudioError(f"Could not decode {Path(path).name}: {exc}") from exc


def resample(data, sr_in, sr_out):
    from scipy.signal import resample_poly

    if not 8000 <= sr_out <= 192000 or sr_in <= 0:
        raise AudioError("Invalid sample rate.")
    if sr_in == sr_out or len(data) == 0:
        return data
    g = gcd(sr_in, sr_out)
    out = resample_poly(data, sr_out // g, sr_in // g, axis=0)
    return np.ascontiguousarray(
        out[: round(len(data) * sr_out / sr_in)], dtype=np.float32
    )


def peak_safe(data, ceiling_db=-1.0):
    """Uniform attenuation, never hard clipping. This is sample-peak protection."""
    arr = validate(data)
    peak = float(np.max(np.abs(arr))) if arr.size else 0.0
    ceiling = 10 ** (ceiling_db / 20)
    return arr * min(1.0, ceiling / peak) if peak else arr.copy()


def output_subtype(path):
    ext = Path(path).suffix.lower()
    fmt = FORMAT_MAP.get(ext)
    subtype = (
        "OPUS"
        if ext == ".opus"
        else "VORBIS"
        if ext == ".ogg"
        else "MPEG_LAYER_III"
        if ext == ".mp3"
        else "PCM_16"
    )
    if not fmt or not sf.check_format(fmt, subtype):
        raise AudioError(f"Unsupported export format: {ext}")
    return fmt, subtype


def write(path, data, sr=TARGET_SR, subtype=None):
    fmt, default = output_subtype(path)
    subtype = subtype or default
    if not sf.check_format(fmt, subtype):
        raise AudioError(f"{fmt} does not support {subtype}.")
    sf.write(path, peak_safe(data), sr, format=fmt, subtype=subtype)


def export_formats():
    """Only advertise encoders supported by the installed libsndfile."""
    available = []
    for ext, label in [("wav", "WAV — recommended"), ("flac", "FLAC — lossless, smaller"),
                       ("mp3", "MP3 — compressed"), ("ogg", "OGG Vorbis — compressed"),
                       ("aiff", "AIFF — uncompressed")]:
        try:
            output_subtype("mix." + ext)
        except AudioError:
            continue
        available.append(dict(id=ext, label=label))
    return available


def duration_s(data, sr=TARGET_SR):
    return len(data) / float(sr) if data is not None else 0.0


def to_int16(data):
    return (peak_safe(data) * 32767).astype(np.int16)


def mono(data):
    """Use the most energetic channel for tonal/rhythm features; avoid cancellation."""
    arr = validate(data)
    if not len(arr):
        return np.empty(0, np.float32)
    channel = int(np.argmax(np.mean(arr.astype(np.float64) ** 2, axis=0)))
    return arr[:, channel]


def energy_envelope(data, sr, hop_s=0.1, frame_s=0.4):
    """Centered channel-power RMS, with frame centers at i * hop_s."""
    arr = validate(data)
    if not len(arr):
        return np.empty(0), np.empty(0)
    power = np.mean(np.square(arr, dtype=np.float64), axis=1)
    cumulative = np.r_[0.0, np.cumsum(power)]
    centers = np.arange(0, len(arr), max(1, round(hop_s * sr)))
    half = max(1, round(frame_s * sr / 2))
    left, right = np.maximum(0, centers - half), np.minimum(len(arr), centers + half)
    rms = np.sqrt((cumulative[right] - cumulative[left]) / (right - left))
    return centers / sr, rms


def trim_silence_edges(data, sr=TARGET_SR, threshold_db=-40.0, pad_ms=100):
    times, rms = energy_envelope(data, sr, 0.01, 0.025)
    active = np.flatnonzero(rms >= 10 ** (threshold_db / 20))
    if not active.size:
        return 0, len(data)
    pad = round(pad_ms * sr / 1000)
    return max(0, round(times[active[0]] * sr) - pad), min(
        len(data), round((times[active[-1]] + 0.01) * sr) + pad
    )
