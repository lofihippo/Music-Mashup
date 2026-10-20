"""Musically motivated synthetic cases; real listening evaluation is still needed."""

import numpy as np
import pytest
from musicmashup import analysis
from tests.fixtures import make_tone

SR = 22050


def test_sustained_section_beats_short_transient():
    song = make_tone(24, sr=SR, amplitude=0.01)
    song[2 * SR : 2 * SR + round(0.05 * SR)] = make_tone(0.05, sr=SR, amplitude=0.95)
    song[10 * SR : 18 * SR] = make_tone(8, sr=SR, amplitude=0.4)
    result = analysis.analyze(song, SR, duration_s=6, mode="energy")
    selected = result["candidates"][0]
    assert 8.5 <= selected["start_s"] <= 12.2  # up to 200 ms beat snap
    assert selected["end_s"] >= 15
    assert selected["features"]["coverage"] > 0.9


def test_silence_and_isolated_click_abstain():
    song = np.zeros((8 * SR, 2), np.float32)
    assert analysis.analyze(song, SR)["candidates"] == []
    song[SR] = 0.9
    assert analysis.analyze(song, SR)["candidates"] == []


def test_antiphase_preserves_energy_and_selection():
    song = make_tone(20, sr=SR, amplitude=0.01)
    song[8 * SR : 16 * SR] = make_tone(8, sr=SR, amplitude=0.4)
    inverted = song.copy()
    inverted[:, 1] *= -1
    normal = analysis.analyze(song, SR, 6, "energy")
    anti = analysis.analyze(inverted, SR, 6, "energy")
    assert normal["highlight"] == anti["highlight"]


def test_rise_with_release_is_detected():
    song = make_tone(32, sr=SR, amplitude=0.03)
    build = make_tone(5, sr=SR, amplitude=1) * np.linspace(0.03, 0.4, 5 * SR)[:, None]
    song[16 * SR : 21 * SR] = build
    song[21 * SR : 27 * SR] = make_tone(6, sr=SR, amplitude=0.4)
    result = analysis.analyze(song, SR, 12, "build")
    c = result["candidates"][0]
    assert c["start_s"] < 21 < c["end_s"]
    assert c["features"]["rise_release"] > 0.1
    assert "energy rise with sustained release" in c["reasons"]


def melody(frequencies):
    return np.concatenate(
        [make_tone(1, sr=SR, freq=f, amplitude=0.3) for f in frequencies]
    )


def test_recurrence_and_structural_changes():
    motif = melody([261.6, 329.6, 392.0, 329.6, 261.6, 329.6, 392.0, 523.2])
    middle = melody([180, 190, 205, 220, 240, 255, 277, 300, 310, 340, 355, 375])
    song = np.concatenate(
        [
            make_tone(6, sr=SR, freq=110, amplitude=0.04),
            motif,
            middle,
            motif,
            make_tone(6, sr=SR, freq=110, amplitude=0.04),
        ]
    )
    features = analysis.extract_features(song, SR)
    result = analysis.summarize(features, 8, "hook")
    assert features["section_boundaries"]
    assert any(abs(t - 6) <= 2 for t in features["section_boundaries"])
    assert any(c["features"]["repetition"] > 0.1 for c in result["candidates"])
    assert any(
        4 <= c["start_s"] <= 8 or 24 <= c["start_s"] <= 28 for c in result["candidates"]
    )
    for c in result["candidates"]:
        assert 0 <= c["start_s"] < c["end_s"] <= len(song) / SR
        assert 6.8 <= c["end_s"] - c["start_s"] <= 9.2


def test_candidates_are_diverse_and_deterministic():
    song = np.concatenate(
        [
            make_tone(8, sr=SR, freq=f, amplitude=a)
            for f, a in [(220, 0.1), (440, 0.5), (330, 0.08), (660, 0.45), (220, 0.05)]
        ]
    )
    features = analysis.extract_features(song, SR)
    a = analysis.summarize(features, 6)["candidates"]
    assert a == analysis.summarize(features, 6)["candidates"]
    assert len(a) >= 2
    for i, c in enumerate(a):
        for d in a[i + 1 :]:
            overlap = max(
                0, min(c["end_s"], d["end_s"]) - max(c["start_s"], d["start_s"])
            )
            assert (
                overlap / min(c["end_s"] - c["start_s"], d["end_s"] - d["start_s"])
                < 0.4
            )


def test_no_false_downbeat_claims_and_short_duration_bounds():
    result = analysis.analyze(make_tone(1.2345, sr=SR), SR, 16)
    assert result["highlight"]["end_s"] <= result["duration_s"]
    assert "downbeats" not in result
    assert not result["beat_alignment_available"]


def test_short_term_loudness_matches_stationary_reference():
    import pyloudnorm as pyln

    song = make_tone(8, sr=SR, freq=1000, amplitude=0.2)
    level = analysis.short_term_loudness(song, SR, np.array([4.0]))[0]
    reference = pyln.Meter(SR, filter_class="DeMan").integrated_loudness(song)
    assert level == pytest.approx(reference, abs=0.05)
