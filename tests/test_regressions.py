"""Behavioral regressions from the v1 review."""

import numpy as np
import pytest
import soundfile as sf
from musicmashup import audio, splice, analysis, cli
from musicmashup.model import Clip, Collection
from musicmashup.storage import Store
from tests.fixtures import make_tone


@pytest.mark.parametrize("reverse", [False, True])
@pytest.mark.parametrize("crossfade", [0, 0.25])
def test_mixed_channels_render(reverse, crossfade):
    sources = {"mono": make_tone(1, channels=1), "stereo": make_tone(1, channels=2)}
    names = list(sources)
    if reverse:
        names.reverse()
    result = splice.render(
        Collection(clips=[Clip(source=x) for x in names]),
        sources,
        crossfade_s=crossfade,
    )
    assert result.shape == (round((2 - crossfade) * 44100), 2)
    assert np.isfinite(result).all()


def test_silence_normalization_stays_silent():
    zero = np.zeros((44100, 2), np.float32)
    result = splice.render(Collection(clips=[Clip("s")]), {"s": zero}, normalize=True)
    assert np.isfinite(result).all()
    assert not result.any()


def test_loudness_levels_clips_without_clipping():
    a, b = make_tone(2, amplitude=0.08), make_tone(2, amplitude=0.7)
    notes = []
    result = splice.render(
        Collection(clips=[Clip("a"), Clip("b")]),
        {"a": a, "b": b},
        normalize=True,
        diagnostics=notes,
    )
    left, right = result[4410:80000], result[88200 + 4410 : 170000]
    assert abs(splice.loudness(left, 44100) - splice.loudness(right, 44100)) < 0.2
    assert np.abs(result).max() <= 10 ** (-1 / 20) + 1e-6


def test_peak_protection_preserves_shape_and_reports_attenuation():
    source = make_tone(1, amplitude=0.8)
    notes = []
    out = splice.render(
        Collection(clips=[Clip("a", gain_db=24)]), {"a": source}, diagnostics=notes
    )
    assert np.abs(out).max() <= 10 ** (-1 / 20) + 1e-6
    assert np.corrcoef(source[1000:-1000, 0], out[1000:-1000, 0])[0, 1] > 0.9999
    assert any("attenuation" in n for n in notes)


def test_crossfade_power_and_curve_choice():
    a = np.tile([1.0, 0.0], (1001, 1))
    b = np.tile([0.0, 1.0], (1001, 1))
    equal = splice._crossfade(a, b, 1.001, 1000, "equal_power")
    linear = splice._crossfade(a, b, 1.001, 1000, "linear")
    assert np.sum(equal[500] ** 2) == pytest.approx(1, abs=1e-5)
    assert np.sum(linear[500] ** 2) == pytest.approx(0.5, abs=1e-5)


def test_no_nan_export_or_unknown_multichannel(tmp_path):
    with pytest.raises(ValueError, match="non-finite"):
        audio.write(tmp_path / "bad.wav", np.full((20, 2), np.nan))
    with pytest.raises(ValueError, match="mono and stereo"):
        splice.render(Collection(clips=[Clip("a")]), {"a": np.zeros((44100, 6))})


@pytest.mark.parametrize("ext", ["wav", "flac", "ogg", "mp3"])
def test_real_codec_roundtrips(tmp_path, ext):
    path = tmp_path / f"tone.{ext}"
    try:
        audio.output_subtype(path)
    except audio.AudioError:
        pytest.skip("Codec unavailable in installed libsndfile")
    audio.write(path, make_tone(1))
    decoded = audio.read(path)
    assert decoded.shape[1] == 2
    assert abs(len(decoded) / 44100 - 1) < 0.1
    assert np.max(np.abs(decoded)) > 0.1


def test_source_paths_and_argument_order(tmp_path):
    a, b = tmp_path / "a", tmp_path / "b"
    a.mkdir()
    b.mkdir()
    sf.write(a / "song.wav", make_tone(1, amplitude=0.1), 44100)
    sf.write(b / "song.wav", make_tone(1, amplitude=0.6), 44100)
    paths = [b / "song.wav", a / "song.wav", b / "song.wav"]
    assert cli.expand_sources(paths) == paths
    collection, sources = cli.build_playlist(paths)
    assert len(sources) == 2 and len(collection.clips) == 3
    out = splice.render(collection, sources)
    assert np.abs(out[:44100]).max() == pytest.approx(0.6, abs=0.001)
    assert np.abs(out[44100:88200]).max() == pytest.approx(0.1, abs=0.001)
    assert len({c.id for c in collection.clips}) == 3


def test_store_restart_and_shared_source_removal(tmp_path):
    import io

    buf = io.BytesIO()
    sf.write(buf, make_tone(1), 44100, format="WAV")
    store = Store(tmp_path)
    a = store.add("one", "a.wav", buf.getvalue())
    b = store.add("two", "b.wav", buf.getvalue())
    project = Collection(clips=[Clip(a["id"], start=0.1, end=0.8)]).to_dict()
    store.save_project("one", project)
    reopened = Store(tmp_path)
    assert reopened.project("one")["project"] == project
    assert len(reopened.data("one", a["id"])) == 44100
    reopened.remove("one", a["id"])
    assert len(reopened.data("two", b["id"])) == 44100
    with pytest.raises(KeyError):
        reopened.source("one", b["id"])


def test_analysis_cache_and_settings_are_separate(tmp_path, monkeypatch):
    import io

    buf = io.BytesIO()
    sf.write(buf, make_tone(2), 44100, format="WAV")
    store = Store(tmp_path)
    source = store.add("s", "tone.wav", buf.getvalue())
    first = store.features("s", source["id"])

    def unexpected(*args, **kwargs):
        raise AssertionError("Should use persisted features")

    monkeypatch.setattr(analysis, "extract_features", unexpected)
    second = Store(tmp_path).features("s", source["id"])
    assert first == second
    assert analysis.summarize(second, 1)["selection"]["duration_s"] == 1


@pytest.mark.parametrize(
    "fields",
    [
        {"start": float("nan")},
        {"gain_db": float("inf")},
        {"start": -1},
        {"end": 0},
        {"fade_in": None},
        {"gain_db": True},
    ],
)
def test_invalid_edits_rejected(fields):
    with pytest.raises(ValueError):
        splice.render(Collection(clips=[Clip("a", **fields)]), {"a": make_tone(1)})


def test_manual_lock_not_reanalyzed(monkeypatch):
    def unexpected(*a, **kw):
        raise AssertionError("Manual cut was analyzed")

    monkeypatch.setattr(analysis, "highlight_window", unexpected)
    clip = Clip("a", start=0.2, end=0.7, locked=True)
    assert splice.auto_splice_clip(clip, make_tone(1), detect="highlight") == clip
