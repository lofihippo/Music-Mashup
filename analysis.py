"""Interpretable passage selection: energy, build/release, recurrence and boundaries.

Scores rank candidates within one track; they are not calibrated probabilities.
No model weights, cloud calls, chorus labels or inferred downbeats are used.
"""

from __future__ import annotations
import numpy as np
from scipy.ndimage import uniform_filter1d
from scipy.signal import find_peaks
from scipy.spatial.distance import cdist
from . import audio
from .model import number

ANALYSIS_VERSION = "passages-2.0"
MODES = ("balanced", "energy", "build", "hook")


def has_analysis():
    try:
        import librosa

        return hasattr(librosa, "feature")
    except ImportError:
        return False


def audio_mono(data):
    return audio.mono(data)


def detect_silence(data, sr, threshold_db=-40.0, min_silence_ms=500):
    times, rms = audio.energy_envelope(data, sr, 0.01, 0.025)
    silent = np.r_[False, rms < 10 ** (threshold_db / 20), False]
    edges = np.flatnonzero(np.diff(silent.astype(int)))
    dur = audio.duration_s(data, sr)
    spans = [
        (float(times[a]), min(dur, float(b * 0.01)))
        for a, b in zip(edges[::2], edges[1::2])
    ]
    return [(a, b) for a, b in spans if (b - a) * 1000 >= min_silence_ms]


def _unit_columns(x):
    return x / np.maximum(np.linalg.norm(x, axis=0, keepdims=True), 1e-9)


def short_term_loudness(data, sr, times):
    """Ungated, K-weighted 3-second level (centered, truncated at track edges).

    Uses pyloudnorm's DeMan filter implementation. Values at edges or on tracks
    shorter than three seconds are estimates, not full 3-second measurements.
    """
    from pyloudnorm.iirfilter import IIRfilter

    shelf = IIRfilter(
        3.99984385397, 0.7071752369554193, 1681.9744509555319, sr, "high_shelf_DeMan"
    )
    highpass = IIRfilter(
        0.0, 0.5003270373253953, 38.13547087613982, sr, "high_pass_DeMan"
    )
    power = np.zeros(len(data), dtype=np.float64)
    for channel in audio.validate(data).T:
        filtered = highpass.apply_filter(shelf.apply_filter(channel.astype(np.float64)))
        power += filtered**2
    cumulative = np.r_[0.0, np.cumsum(power)]
    centers = np.round(times * sr).astype(int)
    left, right = (
        np.maximum(0, centers - round(1.5 * sr)),
        np.minimum(len(data), centers + round(1.5 * sr)),
    )
    mean = (cumulative[right] - cumulative[left]) / np.maximum(1, right - left)
    return -0.691 + 10 * np.log10(np.maximum(mean, 1e-24))


def _structural_features(y, sr, times):
    import librosa

    hop = 512
    spectrum = np.abs(librosa.stft(y, n_fft=2048, hop_length=hop)) ** 2
    chroma = librosa.feature.chroma_stft(S=spectrum, sr=sr, hop_length=hop, tuning=0)
    mel = librosa.feature.melspectrogram(S=spectrum, sr=sr, n_mels=40)
    logmel = librosa.power_to_db(mel, ref=np.max)
    mfcc = librosa.feature.mfcc(S=logmel, n_mfcc=13)[1:]
    # Equalize descriptor scales within this track, while retaining chroma geometry.
    mfcc = (mfcc - np.mean(mfcc, axis=1, keepdims=True)) / np.maximum(
        np.std(mfcc, axis=1, keepdims=True), 1.0
    )
    features = np.vstack([_unit_columns(chroma), 0.5 * _unit_columns(mfcc)])
    frame_t = librosa.frames_to_time(
        np.arange(features.shape[1]), sr=sr, hop_length=hop
    )
    coarse_t = np.arange(0, len(y) / sr, 0.5)
    coarse = np.column_stack(
        [
            np.mean(features[:, (frame_t >= t) & (frame_t < t + 0.5)], axis=1)
            if np.any((frame_t >= t) & (frame_t < t + 0.5))
            else features[:, -1]
            for t in coarse_t
        ]
    )
    # Contextual recurrence: compare ordered 4-second patterns, not isolated frames.
    repetition = np.zeros(len(coarse_t))
    novelty = np.zeros(len(coarse_t))
    if len(coarse_t) >= 16 and float(np.mean(np.std(coarse, axis=1))) > 0.015:
        windows = np.lib.stride_tricks.sliding_window_view(coarse, 8, axis=1)
        embeddings = windows.transpose(1, 0, 2).reshape(windows.shape[1], -1)
        embeddings /= np.maximum(
            np.linalg.norm(embeddings, axis=1, keepdims=True), 1e-9
        )
        # Bounded blocks avoid allocating a full square recurrence matrix.
        for a in range(0, len(embeddings), 128):
            sim = 1 - cdist(embeddings[a : a + 128], embeddings, metric="cosine")
            distance = np.abs(
                np.arange(a, min(a + 128, len(embeddings)))[:, None]
                - np.arange(len(embeddings))
            )
            sim[distance < 16] = 0  # exclude the local +/-8 seconds
            repetition[a : a + len(sim)] = np.maximum(0, np.nan_to_num(sim).max(axis=1))
        repetition = uniform_filter1d(repetition, 5, mode="nearest")
    for i in range(4, len(coarse_t) - 4):
        before = np.mean(coarse[:, i - 4 : i], axis=1)
        after = np.mean(coarse[:, i : i + 4], axis=1)
        novelty[i] = np.linalg.norm(after - before)
    if novelty.max() > 0:
        novelty /= novelty.max()
    peaks, _ = find_peaks(novelty, distance=8, prominence=0.15, height=0.2)
    onset = librosa.onset.onset_strength(S=logmel, sr=sr, hop_length=hop)
    if np.max(onset, initial=0) > 0.01 and len(y) >= sr * 2:
        tempo, beat_frames = librosa.beat.beat_track(
            onset_envelope=onset, sr=sr, hop_length=hop
        )
        beats = librosa.frames_to_time(beat_frames, sr=sr, hop_length=hop)
        bpm = float(np.ravel(tempo)[0]) if np.size(tempo) else None
    else:
        beats, bpm = np.array([]), None
    intervals = np.diff(beats)
    regularity = (
        float(1 - np.std(intervals) / np.mean(intervals))
        if len(intervals) >= 4
        else 0.0
    )
    reliable = regularity > 0.85 and len(beats) >= 8
    return dict(
        repetition=np.interp(times, coarse_t, repetition).tolist(),
        novelty=np.interp(times, coarse_t, novelty).tolist(),
        section_boundaries=[float(t) for t in coarse_t[peaks]],
        beats=[float(t) for t in beats],
        bpm=bpm if bpm and bpm > 0 else None,
        beat_alignment_available=bool(reliable),
    )


def extract_features(data, sr=44100):
    """Extract once; JSON-safe output can be cached independently of candidate settings."""
    data = audio.validate(data)
    dur = audio.duration_s(data, sr)
    times, rms = audio.energy_envelope(data, sr, 0.1, 0.4)
    db = 20 * np.log10(np.maximum(rms, 1e-12))
    result = dict(
        analysis_version=ANALYSIS_VERSION,
        duration_s=dur,
        times=times.tolist(),
        rms=rms.tolist(),
        energy_db=db.tolist(),
        loudness_lufs=db.tolist(),
        beats=[],
        bpm=None,
        repetition=np.zeros(len(times)).tolist(),
        novelty=np.zeros(len(times)).tolist(),
        section_boundaries=[],
        beat_alignment_available=False,
        available=has_analysis(),
        warnings=[],
        silence_spans=detect_silence(data, sr),
    )
    if dur < 1 or not rms.size or rms.max() < 1e-5:
        result["warnings"].append("Too short or silent for passage selection.")
        return result
    try:
        result["loudness_lufs"] = short_term_loudness(data, sr, times).tolist()
    except ImportError:
        result["warnings"].append(
            "K-weighted loudness unavailable: using channel-power energy."
        )
    if not result["available"]:
        result["warnings"].append("Librosa unavailable: energy-only analysis.")
        return result
    y = audio.resample(audio.mono(data), sr, 11025)
    result.update(_structural_features(y, 11025, times))
    return result


def _snap(value, boundaries, beats, dur, tolerance):
    if value <= 0.05 or value >= dur - 0.05:
        return float(np.clip(value, 0, dur)), "track edge"
    for points, label, limit in (
        (boundaries, "structural change", tolerance),
        (beats, "beat", min(0.2, tolerance)),
    ):
        if len(points):
            closest = min(points, key=lambda t: abs(t - value))
            if abs(closest - value) <= limit:
                return float(closest), label
    return float(value), "time"


def select_candidates(features, duration_s=16.0, mode="balanced", limit=3):
    """Rank diverse windows using sustained level, rise/release and recurrence."""
    number(duration_s, "duration_s", 0.5, 120)
    if mode not in MODES:
        raise ValueError(f"Unknown selection mode: {mode}")
    dur = features["duration_s"]
    times, rms = np.array(features["times"]), np.array(features["rms"])
    if dur < 1 or not rms.size or rms.max() < 1e-5:
        return []
    length = min(duration_s, dur)
    db = np.array(features["energy_db"])
    active = rms > max(1e-5, rms.max() * 0.05)
    if np.sum(active) * 0.1 < min(0.5, length * 0.25):
        return []
    lo, hi = np.percentile(db[active], [10, 95])
    energy = np.clip((db - lo) / max(hi - lo, 6), 0, 1)
    # Flat, active songs still have valid energy, but no claimed semantic hook.
    if hi - lo < 1:
        energy = active.astype(float) * 0.5
    level = np.array(features.get("loudness_lufs", features["energy_db"]))
    low_level, high_level = np.percentile(level[active], [10, 95])
    if high_level - low_level > 1:
        energy = 0.5 * energy + 0.5 * np.clip(
            (level - low_level) / max(high_level - low_level, 6), 0, 1
        )
    recurrence = np.array(features["repetition"])
    novelty = np.array(features["novelty"])
    boundaries = features["section_boundaries"]
    beats = features["beats"] if features["beat_alignment_available"] else []
    starts = np.unique(
        np.clip(
            np.r_[
                np.arange(0, max(0, dur - length) + 0.01, 0.5),
                dur - length,
                boundaries,
                np.array(boundaries) - length * 0.5,
            ],
            0,
            max(0, dur - length),
        )
    )
    ranked = []
    weights = {
        "balanced": (0.48, 0.22, 0.22, 0.08),
        "energy": (0.85, 0.05, 0.03, 0.07),
        "build": (0.35, 0.55, 0.02, 0.08),
        "hook": (0.30, 0.05, 0.57, 0.08),
    }[mode]
    for start in starts:
        end = start + length
        a, b = np.searchsorted(times, [start, end])
        b = max(a + 1, min(b, len(times)))
        e = energy[a:b]
        coverage = float(np.mean(active[a:b]))
        sustained = float(0.6 * np.mean(e) + 0.4 * np.quantile(e, 0.3))
        # Compare adjacent one-second means inside the window; reward release that lasts.
        smooth = uniform_filter1d(db[a:b], min(10, b - a), mode="nearest")
        rise = 0.0
        for j in range(10, len(smooth) - 10, 5):
            delta = (np.mean(smooth[j : j + 10]) - np.mean(smooth[j - 10 : j])) / 12
            release = float(np.mean(energy[a + j : min(b, a + j + 20)]))
            rise = max(rise, float(np.clip(delta, 0, 1)) * release)
        repetition = float(np.mean(recurrence[a:b]))
        # Repetition must have contrast to count as evidence, not constant ambience.
        repetition *= min(1.0, float(np.std(recurrence)) * 8)
        boundary = float(max(novelty[a], novelty[min(b, len(novelty) - 1)]))
        score = float(np.dot(weights, [sustained, rise, repetition, boundary]))
        score = score * coverage - max(0.0, 0.5 - coverage)
        s, s_kind = _snap(start, boundaries, beats, dur, min(1.0, length * 0.08))
        t, t_kind = _snap(end, boundaries, beats, dur, min(1.0, length * 0.08))
        if not 0.85 * length <= t - s <= 1.15 * length:
            s, t, s_kind, t_kind = float(start), float(end), "time", "time"
        reasons = ["sustained energy"]
        if rise > 0.12:
            reasons.append("energy rise with sustained release")
        if repetition > 0.15:
            reasons.append("repeating harmonic/timbral pattern")
        if s_kind != "time" or t_kind != "time":
            reasons.append("boundary alignment")
        ranked.append(
            dict(
                start_s=round(s, 3),
                end_s=min(round(t, 3), dur),
                score=round(score, 5),
                mode=mode,
                reasons=reasons,
                boundary_types=[s_kind, t_kind],
                features=dict(
                    sustained=round(sustained, 4),
                    rise_release=round(rise, 4),
                    repetition=round(repetition, 4),
                    coverage=round(coverage, 4),
                ),
                analysis_version=ANALYSIS_VERSION,
            )
        )
    ranked.sort(key=lambda c: (-c["score"], c["start_s"]))
    chosen = []
    for candidate in ranked:
        if candidate["features"]["coverage"] < 0.35:
            continue

        def overlap(other):
            shared = max(
                0,
                min(candidate["end_s"], other["end_s"])
                - max(candidate["start_s"], other["start_s"]),
            )
            return shared / min(
                candidate["end_s"] - candidate["start_s"],
                other["end_s"] - other["start_s"],
            )

        if all(overlap(c) < 0.4 for c in chosen):
            candidate["id"] = (
                f"{mode}:{candidate['start_s']:.3f}:{candidate['end_s']:.3f}"
            )
            chosen.append(candidate)
        if len(chosen) >= limit:
            break
    return chosen


def summarize(features, duration_s=16.0, mode="balanced"):
    candidates = select_candidates(features, duration_s, mode)
    result = {
        k: v
        for k, v in features.items()
        if k
        not in ("times", "rms", "energy_db", "loudness_lufs", "novelty", "repetition")
    }
    result["candidates"] = candidates
    result["highlight"] = (
        {k: candidates[0][k] for k in ("start_s", "end_s")} if candidates else None
    )
    result["selection"] = dict(duration_s=duration_s, mode=mode)
    result["uncertainty"] = (
        "Heuristic candidates; beats are not verified downbeats and repetition is not a chorus label."
    )
    if not candidates:
        result["warnings"] = result["warnings"] + [
            "No reliable passage; set explicit in/out points."
        ]
    return result


def analyze(data, sr=44100, duration_s=16.0, mode="balanced"):
    return summarize(extract_features(data, sr), duration_s, mode)


def detect_beats(data, sr, bpm=None):
    return extract_features(data, sr)["beats"]


def estimate_bpm(data, sr):
    return extract_features(data, sr)["bpm"]


def best_peaks(data, sr, n=1, min_gap_s=5.0, **kwargs):
    """Compatibility helper: sustained 1-second energy peaks, rejecting silence."""
    times, rms = audio.energy_envelope(data, sr, 0.1, 1.0)
    if not rms.size or rms.max() < 1e-5:
        return []
    peaks, _ = find_peaks(rms, distance=max(1, round(min_gap_s / 0.1)))
    if not peaks.size:
        peaks = np.array([np.argmax(rms)])
    selected = sorted(peaks, key=lambda i: (-rms[i], i))[: max(1, n)]
    return sorted(float(times[i]) for i in selected)


def highlight_window(
    data, sr, before_s=8.0, after_s=8.0, min_gap_s=5.0, mode="balanced"
):
    number(before_s, "before_s", 0, 120)
    number(after_s, "after_s", 0, 120)
    result = analyze(data, sr, duration_s=before_s + after_s, mode=mode)
    h = result["highlight"]
    return (h["start_s"], h["end_s"]) if h else None
