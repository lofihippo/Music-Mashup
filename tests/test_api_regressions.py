import json
import urllib.request
import urllib.error
import pytest
from musicmashup import server, analysis
from tests.test_server import _upload, _tone_wav


def post(host, path, data, sid="s"):
    req = urllib.request.Request(
        host + path,
        data=json.dumps(data).encode(),
        method="POST",
        headers={"Content-Type": "application/json", "X-Session-Id": sid},
    )
    with urllib.request.urlopen(req) as response:
        return json.loads(response.read())


def get(host, path, sid="s", headers=None):
    req = urllib.request.Request(
        host + path, headers={"X-Session-Id": sid, **(headers or {})}
    )
    return urllib.request.urlopen(req)


def test_binary_multipart_integrity():
    handler = object.__new__(server.Handler)
    raw = b"valid binary\r\n\r\n"
    body = (
        b'--BOUND\r\nContent-Disposition: form-data; name="files"; filename="a.wav"\r\n\r\n'
        + raw
        + b"\r\n--BOUND--\r\n"
    )
    assert handler._parse_multipart(body, b"BOUND")[0][2] == raw


@pytest.mark.parametrize(
    "path,data",
    [
        ("/analysis", []),
        ("/render", []),
        ("/render", {"clips": [{}]}),
        ("/render", {"clips": [], "crossfade_s": "bad"}),
        ("/render", {"clips": [], "normalize": "false"}),
        ("/analysis", {"id": "missing", "duration_s": float("nan")}),
    ],
)
def test_invalid_requests_return_json_errors(server_client, path, data):
    with pytest.raises(urllib.error.HTTPError) as exc:
        post(server_client, path, data)
    assert exc.value.code == 400
    assert json.loads(exc.value.read())["error"]


def test_missing_multipart_boundary_and_bad_audio(server_client):
    request = urllib.request.Request(
        server_client + "/upload",
        data=b"bad",
        headers={"Content-Type": "multipart/form-data"},
    )
    with pytest.raises(urllib.error.HTTPError) as exc:
        urllib.request.urlopen(request)
    assert exc.value.code == 400
    result = _upload(server_client, b"not audio", "bad.mp3", sid="s")
    assert "error" in result["uploads"][0]
    assert "id" not in result["uploads"][0]


def test_empty_session_upload_generates_isolated_identity(server_client):
    result = _upload(server_client, _tone_wav(), sid="")
    assert len(result["session"]) == 32
    with pytest.raises(urllib.error.HTTPError) as exc:
        post(server_client, "/analysis", {"id": result["uploads"][0]["id"]}, sid="")
    assert exc.value.code == 401


def test_output_ownership_range_and_saved_decisions(server_client):
    uid = _upload(server_client, _tone_wav(), sid="s")["uploads"][0]["id"]
    clip = {"source": uid, "id": "clip-a", "start": 0.2, "end": 0.8, "locked": True}
    result = post(
        server_client,
        "/render",
        {"clips": [clip], "detect": "highlight", "normalize": True},
    )
    assert result["clips"][0]["start"] == 0.2
    assert result["duration_s"] == pytest.approx(0.6)
    assert result["measured_lufs"] is not None
    with pytest.raises(urllib.error.HTTPError) as exc:
        get(server_client, "/audio/" + result["file"], sid="wrong")
    assert exc.value.code == 404
    with get(
        server_client, "/audio/" + result["file"], headers={"Range": "bytes=0-43"}
    ) as response:
        assert response.status == 206
        assert response.read()[:4] == b"RIFF"


def test_projects_and_analysis_survive_server_store_restart(server_client, monkeypatch):
    uid = _upload(server_client, _tone_wav(), sid="s")["uploads"][0]["id"]
    project = {
        "name": "Saved mix",
        "clips": [{"source": uid, "id": "a", "start": 0.1, "end": 0.9, "locked": True}],
        "settings": {"before_s": 16, "after_s": 0, "normalize": True},
    }
    post(server_client, "/project", project)
    first = post(server_client, "/analysis", {"id": uid})
    monkeypatch.setattr(server, "_store", None)

    def unexpected(*a, **kw):
        raise AssertionError("Should load cached analysis")

    monkeypatch.setattr(analysis, "extract_features", unexpected)
    assert post(server_client, "/analysis", {"id": uid}) == first
    with get(server_client, "/project") as response:
        restored = json.loads(response.read())
    assert restored["project"]["clips"][0]["start"] == 0.1
    assert restored["project"]["clips"][0]["locked"] is True
    assert restored["uploads"][0]["id"] == uid


def test_manual_decisions_never_trigger_analysis(server_client, monkeypatch):
    uid = _upload(server_client, _tone_wav(), sid="s")["uploads"][0]["id"]

    def unexpected(*a, **kw):
        raise AssertionError("Explicit render should not analyze")

    monkeypatch.setattr(analysis, "extract_features", unexpected)
    result = post(
        server_client,
        "/render",
        {"clips": [{"source": uid, "start": 0, "end": 0.5}], "detect": "highlight"},
    )
    assert result["duration_s"] == pytest.approx(0.5)


def test_invalid_bounds_are_not_silently_skipped(server_client):
    uid = _upload(server_client, _tone_wav(), sid="s")["uploads"][0]["id"]
    for bounds in (
        {"start": 0.8, "end": 0.2},
        {"start": 0, "end": 3},
        {"start": 0, "end": 0},
    ):
        with pytest.raises(urllib.error.HTTPError) as exc:
            post(server_client, "/render", {"clips": [{"source": uid, **bounds}]})
        assert exc.value.code == 400


def test_cross_origin_and_static_sibling_denied(server_client, tmp_path, monkeypatch):
    with pytest.raises(urllib.error.HTTPError) as exc:
        get(
            server_client,
            "/api/health",
            headers={"Origin": "https://unrelated.invalid"},
        )
    assert exc.value.code == 403
    static = tmp_path / "static"
    static.mkdir()
    sibling = tmp_path / "static_backup"
    sibling.mkdir()
    (sibling / "example.txt").write_text("test fixture only")
    monkeypatch.setattr(server, "STATIC_DIR", static)
    with pytest.raises(urllib.error.HTTPError) as exc:
        get(server_client, "/%2e%2e/static_backup/example.txt")
    assert exc.value.code == 404


def test_processing_capacity_returns_busy(server_client):
    server._jobs.acquire()
    server._jobs.acquire()
    try:
        with pytest.raises(urllib.error.HTTPError) as exc:
            post(server_client, "/analysis", {"id": "x"})
        assert exc.value.code == 503
    finally:
        server._jobs.release()
        server._jobs.release()


def test_library_order_persists_and_rejects_foreign_sources(server_client, monkeypatch):
    a = _upload(server_client, _tone_wav(), sid="s")["uploads"][0]["id"]
    b = _upload(server_client, _tone_wav(), sid="s")["uploads"][0]["id"]
    foreign = _upload(server_client, _tone_wav(), sid="other")["uploads"][0]["id"]
    post(server_client, "/project", {"clips": [], "library_order": [b,a]})
    monkeypatch.setattr(server, "_store", None)
    with get(server_client, "/project") as response:
        assert json.loads(response.read())["project"]["library_order"] == [b,a]
    for order, status in [([foreign],404),([a,a],400),([{}],400),("wrong",400)]:
        with pytest.raises(urllib.error.HTTPError) as exc:
            post(server_client, "/project", {"clips": [], "library_order": order})
        assert exc.value.code == status
