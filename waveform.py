"""Compact channel-safe peak/RMS envelopes for the waveform editor."""

import numpy as np

VERSION = "waveform-v3"


def extract(data, sr=44100):
    # Enough detail for excerpt zooms without returning individual audio samples.
    count = min(12000, max(1, len(data) // 256))
    edges = np.linspace(0, len(data), count + 1, dtype=int)
    peaks, rms = [], []
    for a, b in zip(edges[:-1], edges[1:]):
        chunk = np.asarray(data[a:b], dtype=np.float64)
        peaks.append(round(float(np.max(np.abs(chunk))), 5))
        # Channel power preserves opposite-phase stereo.
        rms.append(round(float(np.sqrt(np.mean(chunk ** 2))), 5))
    return dict(duration_s=len(data) / sr, peaks=peaks, rms=rms, version=VERSION)
