"""Stereo rendering from explicit edit decisions, with bounded gain and headroom."""

from __future__ import annotations
import copy
import numpy as np
from .model import number
from . import audio, analysis

try:
    import pyloudnorm as pyln
except ImportError:
    pyln = None


def _slice_array(data, sr, start, end):
    n = len(data)
    start_i = round(start * sr) if start is not None else 0
    end_i = round(end * sr) if end is not None else n
    if not 0 <= start_i < end_i <= n:
        raise ValueError("Clip bounds must select nonempty audio inside the source.")
    return data[start_i:end_i]


def _apply_gain_fade(chunk, sr, clip):
    out = chunk.astype(np.float32, copy=True) * (10 ** (clip.gain_db / 20))
    # Short de-click ramps protect hard cuts; explicit longer fades take precedence.
    for seconds, incoming in (
        (max(0.002, clip.fade_in), True),
        (max(0.002, clip.fade_out), False),
    ):
        n = min(round(seconds * sr), len(out) // 2)
        if n > 0:
            ramp = np.linspace(0, 1, n, dtype=np.float32)[:, None]
            if incoming:
                out[:n] *= ramp
            else:
                out[-n:] *= ramp[::-1]
    return out


def _fade_gains(n, curve):
    t = np.linspace(0, 1, n, dtype=np.float32)
    if curve == "equal_power":
        return np.cos(t * np.pi / 2)[:, None], np.sin(t * np.pi / 2)[:, None]
    if curve == "linear":
        return (1 - t)[:, None], t[:, None]
    raise ValueError("Crossfade curve must be equal_power or linear.")


def _crossfade(a, b, xfade, sr, curve="equal_power"):
    a, b = audio.stereo(a), audio.stereo(b)
    n = min(round(xfade * sr), len(a), len(b))
    if n <= 1:
        return np.concatenate([a, b])
    outgoing, incoming = _fade_gains(n, curve)
    return np.concatenate([a[:-n], a[-n:] * outgoing + b[:n] * incoming, b[n:]])


def loudness(data, sr):
    if pyln is None:
        raise ValueError("Loudness normalization requires pyloudnorm.")
    if len(data) < round(0.4 * sr) or not np.any(data):
        return None
    value = float(pyln.Meter(sr).integrated_loudness(data))
    return value if np.isfinite(value) else None


def _normalize(data, sr, target_lufs, diagnostics=None):
    arr = audio.validate(data)
    value = loudness(arr, sr)
    if value is None:
        if diagnostics is not None:
            diagnostics.append(
                "Silent or shorter than 400 ms: loudness adjustment skipped."
            )
        return arr.copy()
    gain = np.clip(target_lufs - value, -60, 12)
    return arr * (10 ** (gain / 20))


def render(
    collection,
    sources,
    *,
    sr=44100,
    normalize=False,
    target_lufs=-16.0,
    crossfade_s=0.0,
    crossfade_curve="equal_power",
    diagnostics=None,
):
    number(sr, "sample rate", 8000, 192000)
    number(target_lufs, "target_lufs", -36, -5)
    number(crossfade_s, "crossfade_s", 0, 30)
    if crossfade_curve not in ("equal_power", "linear"):
        raise ValueError("Invalid crossfade curve.")
    if normalize and pyln is None:
        raise ValueError("Loudness normalization requires pyloudnorm.")
    if not isinstance(sources, dict):
        sources = list(sources)
        if len(sources) != len(collection.clips):
            raise ValueError("One source array per clip is required.")
        if len({c.source for c in collection.clips}) != len(collection.clips):
            raise ValueError("Use a source dictionary for repeated source IDs.")
        sources = {c.source: a for c, a in zip(collection.clips, sources)}
    if len(collection.clips) > 100:
        raise ValueError("At most 100 clips are supported.")
    # Validate the allocation budget before copying any selected audio.
    selected_samples = 0
    for clip in collection.clips:
        clip.validate()
        if clip.source not in sources:
            raise KeyError(f"Source {clip.source!r} not loaded")
        selected_samples += len(
            _slice_array(sources[clip.source], sr, clip.start, clip.end)
        )
    if selected_samples > 1200 * sr:
        raise ValueError("Selected excerpts are limited to 20 minutes in total.")
    chunks = []
    for clip in collection.clips:
        clip.validate()
        if clip.source not in sources:
            raise KeyError(f"Source {clip.source!r} not loaded")
        chunk = audio.stereo(
            _slice_array(sources[clip.source], sr, clip.start, clip.end)
        )
        if normalize:
            chunk = _normalize(chunk, sr, target_lufs, diagnostics)
        chunks.append(_apply_gain_fade(chunk, sr, clip))
    if not chunks:
        return np.zeros((0, 2), np.float32)
    # Each overlap consumes at most half of each neighbor: no triple overlaps.
    overlaps = [
        max(0, min(round(crossfade_s * sr), len(a) // 2, len(b) // 2))
        for a, b in zip(chunks, chunks[1:])
    ]
    overlaps = [n if n > 1 else 0 for n in overlaps]
    total = sum(map(len, chunks)) - sum(overlaps)
    out = np.zeros((total, 2), np.float32)
    cursor = 0
    for i, chunk in enumerate(chunks):
        left = overlaps[i - 1] if i else 0
        right = overlaps[i] if i < len(overlaps) else 0
        if left:
            _, fade = _fade_gains(left, crossfade_curve)
            chunk[:left] *= fade
        if right:
            fade, _ = _fade_gains(right, crossfade_curve)
            chunk[-right:] *= fade
        cursor -= left
        out[cursor : cursor + len(chunk)] += chunk
        cursor += len(chunk)
    if normalize:
        out = _normalize(out, sr, target_lufs, diagnostics)
    peak = float(np.max(np.abs(out)))
    if peak > 10 ** (-1 / 20) and diagnostics is not None:
        diagnostics.append(
            "Uniform attenuation applied for -1 dBFS sample-peak headroom; LUFS target may not be reached."
        )
    return audio.peak_safe(out).astype(np.float32)


# Kept for external callers of the old engine name.
overload = render


def auto_splice_clip(
    clip,
    data,
    *,
    sr=44100,
    detect="off",
    bpm=None,
    min_silence_ms=500,
    before_s=8.0,
    after_s=8.0,
    mode="balanced",
):
    out = copy.deepcopy(clip)
    if out.locked or out.is_explicit() or detect == "off":
        return out
    if detect == "silence":
        a, b = audio.trim_silence_edges(data, sr)
        out.detected_start, out.detected_end = a / sr, b / sr
    elif detect == "beat":
        beats = analysis.detect_beats(data, sr, bpm)
        if len(beats) >= 2:
            out.detected_start, out.detected_end = beats[0], beats[-1]
    elif detect == "highlight":
        win = analysis.highlight_window(data, sr, before_s, after_s, mode=mode)
        if win:
            out.detected_start, out.detected_end = win
            out.analysis_version = analysis.ANALYSIS_VERSION
    else:
        raise ValueError("Unknown detection mode.")
    return out
