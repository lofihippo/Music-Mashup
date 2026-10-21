"""Export ownership/roundtrips and waveform energy evidence."""

import io
import json
import urllib.error

import numpy as np
import pytest
import soundfile as sf

from musicmashup import waveform
from tests.test_api_regressions import get, post
from tests.test_server import _tone_wav, _upload


def test_download_formats_roundtrip_and_ownership(server_client):
    uid = _upload(server_client, _tone_wav(), sid="s")["uploads"][0]["id"]
    rendered = post(server_client, "/render", {"clips": [{"source": uid}], "detect": "off"})
    with get(server_client, "/api/health") as response:
        formats = json.loads(response.read())["export_formats"]
    assert formats[0]["id"] == "wav"
    for fmt in formats:
        payload = {"file": rendered["file"], "format": fmt["id"]}
        export = post(server_client, "/export", payload)
        assert export["file"].endswith("." + fmt["id"])
        assert post(server_client, "/export", payload) == export
        with get(server_client, "/audio/" + export["file"]) as response:
            assert response.headers["Content-Type"].startswith("audio/")
            samples, sr = sf.read(io.BytesIO(response.read()), always_2d=True)
        assert sr == 44100 and samples.shape[1] == 2
        assert len(samples) / sr == pytest.approx(1, abs=.03)
        assert np.isfinite(samples).all() and np.max(np.abs(samples)) > .1
        with pytest.raises(urllib.error.HTTPError) as exc:
            get(server_client, "/audio/" + export["file"], sid="other")
        assert exc.value.code == 404
        with pytest.raises(urllib.error.HTTPError) as exc:
            post(server_client, "/export", payload, sid="other")
        assert exc.value.code == 404
    for fmt in ("../wav", "aac", ["wav"]):
        with pytest.raises(urllib.error.HTTPError) as exc:
            post(server_client, "/export", {"file": rendered["file"], "format": fmt})
        assert exc.value.code == 400
    if any(f["id"] == "mp3" for f in formats):
        with pytest.raises(urllib.error.HTTPError) as exc:
            post(server_client, "/export", {"file": rendered["file"].replace(".wav", ".mp3"), "format": "flac"})
        assert exc.value.code == 400


def test_waveform_keeps_antiphase_energy_and_quiet_sections():
    sr = 44100
    t = np.arange(sr) / sr
    signal = np.concatenate([level*np.sin(2*np.pi*440*t) for level in (.1,.4,.2,0)])
    data = np.column_stack([signal, -signal]).astype(np.float32)
    result = waveform.extract(data, sr)
    peaks, rms = (np.array(result[k]) for k in ("peaks", "rms"))
    n = len(peaks)
    assert len(rms) == n
    for part, level in enumerate((.1,.4,.2,0)):
        section = slice(round((part+.2)*n/4), round((part+.8)*n/4))
        assert rms[section].mean() == pytest.approx(level / np.sqrt(2), abs=.01)
        assert peaks[section].mean() == pytest.approx(level, abs=.002)
    assert not peaks[round(3.2*n/4):].any()
    assert not rms[round(3.2*n/4):].any()
    assert np.isfinite(rms).all()
