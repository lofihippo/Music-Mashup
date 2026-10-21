"""Compact peak/RMS envelopes and channel-safe spectral color for the editor."""

import numpy as np

VERSION = "waveform-v2"


def extract(data, sr=44100):
    # Enough detail for excerpt zooms without returning individual audio samples.
    count = min(12000, max(1, len(data) // 256))
    edges = np.linspace(0, len(data), count + 1, dtype=int)
    peaks, rms, bands = [], [], []
    windows = {}
    for a, b in zip(edges[:-1], edges[1:]):
        chunk = np.asarray(data[a:b], dtype=np.float64)
        peaks.append(round(float(np.max(np.abs(chunk))), 5))
        rms.append(round(float(np.sqrt(np.mean(chunk ** 2))), 5))
        n = len(chunk)
        if n not in windows:
            frequencies = np.fft.rfftfreq(n, 1 / sr)
            windows[n] = (np.hanning(n), [frequencies < 250,
                                         (frequencies >= 250) & (frequencies < 4000),
                                         frequencies >= 4000])
        window, masks = windows[n]
        # Sum channel power after the FFT: opposite-phase stereo cannot cancel.
        spectrum = np.sum(np.abs(np.fft.rfft(chunk * window[:, None], axis=0)) ** 2, axis=1)
        power = np.array([np.sum(spectrum[mask]) for mask in masks])
        weights = np.sqrt(power)
        weights /= max(float(weights.sum()), 1e-12)
        bands.append(np.round(weights, 4).tolist())
    return dict(duration_s=len(data) / sr, peaks=peaks, rms=rms, bands=bands,
                band_edges_hz=[250, 4000], version=VERSION)
