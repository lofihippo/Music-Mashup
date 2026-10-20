import base64
import io
import json
import urllib.error

import numpy as np
import pytest
import soundfile as sf
from mutagen.flac import FLAC, Picture
from mutagen.id3 import APIC, TIT2, TPE1
from mutagen.oggvorbis import OggVorbis
from mutagen.wave import WAVE
from PIL import Image

from musicmashup import metadata, server
from musicmashup.storage import Store
from tests.test_api_regressions import get
from tests.test_server import _upload, _tone_wav


def picture_bytes(color="red"):
    stream = io.BytesIO()
    Image.new("RGB", (640, 480), color).save(stream, "PNG")
    return stream.getvalue()


def tagged_file(tmp_path, fmt):
    path = tmp_path / ("tagged." + fmt)
    t = np.arange(44100) / 44100
    sf.write(path, .2 * np.sin(t * 440 * 2 * np.pi), 44100)
    raw = picture_bytes()
    if fmt == "wav":
        track = WAVE(path)
        track.add_tags()
        track.tags.add(TIT2(encoding=3, text=["Embedded title"]))
        track.tags.add(TPE1(encoding=3, text=["Test artist"]))
        track.tags.add(APIC(mime="image/png", type=3, data=raw))
    else:
        track = FLAC(path) if fmt == "flac" else OggVorbis(path)
        track["title"] = "Embedded title"
        track["artist"] = "Test artist"
        pic = Picture()
        pic.type, pic.mime, pic.data = 3, "image/png", raw
        if fmt == "flac":
            track.add_picture(pic)
        else:
            track["metadata_block_picture"] = base64.b64encode(pic.write()).decode()
    track.save()
    return path


@pytest.mark.parametrize("fmt", ["wav", "flac", "ogg"])
def test_extract_embedded_art_and_tags_without_changing_source(tmp_path, fmt):
    path = tagged_file(tmp_path, fmt)
    before = path.read_bytes()
    info, cover = metadata.read(path)
    assert info["title"] == "Embedded title"
    assert info["artist"] == "Test artist"
    assert info["artwork"] is True
    with Image.open(io.BytesIO(cover)) as thumb:
        assert thumb.format == "JPEG"
        assert max(thumb.size) <= 320
    assert path.read_bytes() == before


def test_prefer_front_cover_and_skip_bad_cover(tmp_path):
    path = tagged_file(tmp_path, "flac")
    track = FLAC(path)
    back = Picture()
    back.type, back.mime, back.data = 4, "image/png", picture_bytes("blue")
    front = track.pictures[0]
    track.clear_pictures()
    track.add_picture(back)
    track.add_picture(front)
    track.save()
    _, cover = metadata.read(path)
    with Image.open(io.BytesIO(cover)) as image:
        assert image.getpixel((0, 0))[0] > 200
    front.data = b"corrupt"
    track.clear_pictures()
    track.add_picture(front)
    track.add_picture(back)
    track.save()
    assert metadata.read(path)[0]["artwork"]


@pytest.mark.parametrize("raw", [b"bad", b"<svg xmlns='http://www.w3.org/2000/svg'/>",
                                 b"https://example.invalid/cover.jpg",
                                 b"x" * (metadata.MAX_ART_BYTES + 1)])
def test_invalid_linked_or_oversized_art_is_not_served(raw):
    assert metadata.thumbnail(raw) is None


def test_artwork_and_waveform_are_owned_and_survive_restart(server_client, tmp_path, monkeypatch):
    path = tagged_file(tmp_path, "wav")
    file = _upload(server_client, path.read_bytes(), path.name, sid="s")["uploads"][0]
    assert file["title"] == "Embedded title" and file["artwork"]
    uid = file["id"]
    with get(server_client, "/artwork/" + uid) as response:
        assert response.headers["Content-Type"] == "image/jpeg"
        original = response.read()
    with get(server_client, "/waveform/" + uid) as response:
        wave = json.loads(response.read())
    assert wave["duration_s"] == 1
    assert len(wave["peaks"]) <= 2400
    assert max(wave["peaks"]) == pytest.approx(.2, abs=.001)
    for route in ["artwork", "waveform"]:
        with pytest.raises(urllib.error.HTTPError) as exc:
            get(server_client, f"/{route}/{uid}", sid="wrong")
        assert exc.value.code == 404
    monkeypatch.setattr(server, "_store", None)
    with get(server_client, "/artwork/" + uid) as response:
        assert response.read() == original
    with get(server_client, "/project") as response:
        assert json.loads(response.read())["uploads"][0]["artist"] == "Test artist"


def test_no_art_and_antiphase_waveform_and_cache_cleanup(tmp_path):
    store = Store(tmp_path)
    data = np.full((4410, 2), [.4, -.4], dtype=np.float32)
    stream = io.BytesIO()
    sf.write(stream, data, 44100, format="WAV")
    file = store.add("s", "no-art.wav", stream.getvalue())
    assert not file["artwork"]
    assert max(store.waveform("s", file["id"])["peaks"]) == pytest.approx(.4, abs=.001)
    with pytest.raises(KeyError):
        store.artwork("s", file["id"])
    other = store.add("other", "shared.wav", stream.getvalue())
    store.remove("s", file["id"])
    assert store.waveform("other", other["id"])["peaks"]
    store.remove("other", other["id"])
    assert not list(store.cache.iterdir())


def test_existing_upload_metadata_is_backfilled(tmp_path):
    store = Store(tmp_path / "store")
    path = tagged_file(tmp_path, "flac")
    file = store.add("s", path.name, path.read_bytes())
    for cache in store.cache.glob("*-media-v1.*"):
        cache.unlink()
    restored = Store(store.root).project("s")
    assert restored["uploads"][0]["artwork"]
    assert restored["uploads"][0]["id"] == file["id"]
