"""Local HTTP API with bounded processing, persisted sources and explicit errors."""

from __future__ import annotations
from email.parser import BytesParser
from email.policy import default
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse, parse_qs, unquote
import json
import logging
import mimetypes
import re
import threading
import uuid
import numpy as np
from . import analysis, audio, splice
from .model import Collection, number
from .storage import Store, MAX_STORAGE_BYTES

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
WORK_DIR = BASE_DIR / "work"
UPLOAD_DIR = WORK_DIR / "uploads"
OUTPUT_DIR = WORK_DIR / "outputs"
_sample_rate = audio.TARGET_SR
_store = None
_store_lock = threading.RLock()
_jobs = threading.BoundedSemaphore(2)


class RequestError(ValueError):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


class BadJSONError(RequestError):
    pass


def _get_store():
    global _store
    with _store_lock:
        if _store is None or _store.root != WORK_DIR:
            _store = Store(WORK_DIR)
        return _store


def _ensure_dirs():
    _get_store()


def selection_options(payload):
    before = number(payload.get("before_s", 8.0), "before_s", 0, 120)
    after = number(payload.get("after_s", 8.0), "after_s", 0, 120)
    duration = number(payload.get("duration_s", before + after), "duration_s", 0.5, 120)
    intent = payload.get("intent", "balanced")
    if intent not in analysis.MODES:
        raise ValueError("Unknown selection intent.")
    return duration, intent


class Handler(BaseHTTPRequestHandler):
    server_version = "MusicMashup/0.3"
    MAX_UPLOAD_BYTES = 200 * 1024 * 1024
    MAX_JSON_BYTES = 1024 * 1024

    def setup(self):
        super().setup()
        self.connection.settimeout(30)

    def log_message(self, *args):
        pass

    def _send_json(self, obj, status=200):
        body = json.dumps(obj, allow_nan=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(body)

    def _body(self, limit):
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            raise RequestError("Invalid Content-Length.")
        if length <= 0:
            raise RequestError("A request body is required.")
        if length > limit:
            self.close_connection = True
            raise RequestError("Request too large.", 413)
        raw = self.rfile.read(length)
        if len(raw) != length:
            raise RequestError("Incomplete request body.")
        return raw

    def _read_json(self):
        if self.headers.get_content_type() != "application/json":
            raise BadJSONError("Expected application/json.")
        try:
            obj = json.loads(
                self._body(self.MAX_JSON_BYTES),
                parse_constant=lambda _: (_ for _ in ()).throw(
                    ValueError("Non-finite number")
                ),
            )
        except RequestError:
            raise
        except (ValueError, UnicodeError) as exc:
            raise BadJSONError(f"Invalid JSON: {exc}") from exc
        if not isinstance(obj, dict):
            raise BadJSONError("Expected a JSON object.")
        return obj

    def _session(self, required=True):
        sid = (
            self.headers.get("X-Session-Id")
            or parse_qs(urlparse(self.path).query).get("session", [""])[0]
        )
        if sid and not re.fullmatch(r"[a-zA-Z0-9_-]{1,128}", sid):
            raise RequestError("Invalid session ID.")
        if not sid and required:
            raise RequestError("A session ID is required.", 401)
        return sid

    def _check_origin(self):
        host = self.headers.get("Host", "")
        parsed_host = urlparse("//" + host)
        if parsed_host.hostname not in ("127.0.0.1", "localhost", "::1"):
            raise RequestError("Only local hostnames are accepted.", 403)
        origin = self.headers.get("Origin")
        if origin and urlparse(origin).netloc != host:
            raise RequestError("Cross-origin requests are not allowed.", 403)

    def _dispatch(self, post):
        acquired = False
        try:
            self._check_origin()
            path = unquote(urlparse(self.path).path)
            if post:
                if path in ("/upload", "/analysis", "/render", "/export"):
                    acquired = _jobs.acquire(blocking=False)
                    if not acquired:
                        raise RequestError(
                            "Audio processing is busy; retry shortly.", 503
                        )
                handlers = {
                    "/upload": self._handle_upload,
                    "/analysis": self._handle_analysis,
                    "/render": self._handle_render,
                    "/export": self._handle_export,
                    "/project": self._save_project,
                    "/remove": self._remove,
                    "/cleanup": self._cleanup,
                }
                if path not in handlers:
                    raise RequestError("Not found.", 404)
                handlers[path]()
            else:
                self._get(path)
        except RequestError as exc:
            self._send_json({"error": str(exc)}, exc.status)
        except KeyError as exc:
            self._send_json({"error": str(exc)}, 404)
        except (ValueError, TypeError) as exc:
            self._send_json({"error": str(exc)}, 400)
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            self.close_connection = True
        except Exception:
            logging.exception("Local request failed")
            self._send_json(
                {"error": "Processing failed. See the local server log."}, 500
            )
        finally:
            if acquired:
                _jobs.release()

    def do_POST(self):
        self._dispatch(True)

    def do_GET(self):
        self._dispatch(False)

    def _get(self, path):
        if path == "/api/health":
            self._send_json(
                dict(
                    ok=True,
                    analysis_available=analysis.has_analysis(),
                    sample_rate=_sample_rate,
                    backend="numpy/soundfile",
                    analysis_version=analysis.ANALYSIS_VERSION,
                    import_extensions=sorted(audio.SUPPORTED_EXTENSIONS),
                    export_formats=audio.export_formats(),
                )
            )
        elif path == "/project":
            self._send_json(_get_store().project(self._session()))
        elif path.startswith("/waveform/"):
            self._send_json(_get_store().waveform(self._session(), path.removeprefix("/waveform/")))
        elif path.startswith("/artwork/"):
            self._serve_file(
                _get_store().artwork(self._session(), path.removeprefix("/artwork/")),
                "image/jpeg",
            )
        elif path.startswith("/audio/"):
            name = path.removeprefix("/audio/")
            if not _get_store().owns_output(self._session(), name):
                raise RequestError("Unknown output in this session.", 404)
            self._serve_file(OUTPUT_DIR / name, mimetypes.guess_type(name)[0] or "application/octet-stream")
        elif path.startswith("/source/"):
            record = _get_store().source(self._session(), path.removeprefix("/source/"))
            self._serve_file(
                UPLOAD_DIR / record["file"],
                mimetypes.guess_type(record["name"])[0] or "application/octet-stream",
            )
        else:
            rel = (
                "index.html"
                if path in ("/", "/index.html", "/static/index.html")
                else path.lstrip("/")
            )
            candidate = (STATIC_DIR / rel).resolve()
            if not candidate.is_relative_to(STATIC_DIR.resolve()):
                raise RequestError("Not found.", 404)
            self._serve_file(
                candidate,
                mimetypes.guess_type(candidate)[0] or "application/octet-stream",
            )

    def _parse_multipart(self, body, boundary):
        if (
            not boundary
            or len(boundary) > 200
            or b"\r" in boundary
            or b"\n" in boundary
        ):
            raise RequestError("Invalid multipart boundary.")
        message = BytesParser(policy=default).parsebytes(
            b'Content-Type: multipart/form-data; boundary="'
            + boundary
            + b'"\r\nMIME-Version: 1.0\r\n\r\n'
            + body
        )
        if not message.is_multipart() or message.defects:
            raise RequestError("Malformed multipart body.")
        result = []
        for part in message.iter_parts():
            if part.defects or part.is_multipart():
                raise RequestError("Malformed upload part.")
            filename = part.get_filename()
            if filename is not None:
                result.append(
                    (
                        part.get_param("name", header="content-disposition"),
                        filename,
                        part.get_payload(decode=True),
                    )
                )
        if not result or len(result) > 100:
            raise RequestError("Upload between 1 and 100 files.")
        return result

    def _handle_upload(self):
        if self.headers.get_content_type() != "multipart/form-data":
            raise RequestError("Expected multipart upload.")
        boundary = self.headers.get_param("boundary")
        if not boundary:
            raise RequestError("Missing multipart boundary.")
        if not boundary.isascii():
            raise RequestError("Invalid multipart boundary.")
        parts = self._parse_multipart(
            self._body(self.MAX_UPLOAD_BYTES), boundary.encode("ascii")
        )
        sid = self._session(False) or uuid.uuid4().hex
        results = []
        for _, filename, data in parts:
            name = filename.replace("\\", "/").split("/")[-1][:255] or "audio"
            try:
                results.append(_get_store().add(sid, name, data))
            except ValueError as exc:
                results.append(dict(name=name, error=str(exc)))
        self._send_json(dict(uploads=results, session=sid))

    def _handle_analysis(self):
        payload = self._read_json()
        duration, intent = selection_options(payload)
        uid = payload.get("id", "")
        if not isinstance(uid, str):
            raise RequestError("Invalid upload ID.")
        info = analysis.summarize(
            _get_store().features(self._session(), uid), duration, intent
        )
        info["id"] = uid
        self._send_json(info)

    def _validated_project(self, payload, sid):
        collection = Collection.from_dict(payload)
        for clip in collection.clips:
            record = _get_store().source(sid, clip.source)
            start = clip.start if clip.start is not None else 0.0
            end = clip.end if clip.end is not None else record["duration_s"]
            if not 0 <= start < end <= record["duration_s"] + 0.0001:
                raise RequestError(f'Invalid cut for {record["name"]}.')
        settings = payload.get("settings", {})
        if not isinstance(settings, dict):
            raise RequestError("Invalid project settings.")
        # Reject arbitrary/unbounded saved data; only known render settings survive.
        allowed = {
            "detect",
            "before_s",
            "after_s",
            "intent",
            "crossfade_s",
            "normalize",
            "target_lufs",
            "crossfade_curve",
        }
        settings = {k: v for k, v in settings.items() if k in allowed}
        self._render_options(settings)
        return collection, settings

    def _render_options(self, payload):
        duration, intent = selection_options(payload)
        detect = payload.get("detect", "highlight")
        if detect not in ("highlight", "off", "silence", "beat"):
            raise RequestError("Unknown detection mode.")
        normalize = payload.get("normalize", False)
        if not isinstance(normalize, bool):
            raise RequestError("normalize must be a boolean.")
        curve = payload.get("crossfade_curve", "equal_power")
        if curve not in ("equal_power", "linear"):
            raise RequestError("Unknown crossfade curve.")
        return dict(
            duration=duration,
            intent=intent,
            detect=detect,
            normalize=normalize,
            target_lufs=number(
                payload.get("target_lufs", -16.0), "target_lufs", -36, -5
            ),
            crossfade_s=number(payload.get("crossfade_s", 0.5), "crossfade_s", 0, 30),
            crossfade_curve=curve,
        )

    def _save_project(self):
        payload, sid = self._read_json(), self._session()
        collection, settings = self._validated_project(payload, sid)
        value = collection.to_dict()
        value["settings"] = settings
        order = payload.get("library_order", [])
        if (not isinstance(order, list) or len(order) > 100
                or any(not isinstance(uid, str) for uid in order)
                or len(set(order)) != len(order)):
            raise RequestError("Invalid library order.")
        for uid in order:
            _get_store().source(sid, uid)
        value["library_order"] = order
        _get_store().save_project(sid, value)
        self._send_json(dict(ok=True))

    def _handle_render(self):
        payload, sid = self._read_json(), self._session()
        options = self._render_options(payload)
        collection, _ = self._validated_project(payload, sid)
        if not collection.clips:
            raise RequestError("Add at least one clip.")
        sources = {c.source: _get_store().data(sid, c.source) for c in collection.clips}
        for clip in collection.clips:
            if clip.is_explicit() or clip.locked or options["detect"] == "off":
                continue
            if options["detect"] == "highlight":
                info = analysis.summarize(
                    _get_store().features(sid, clip.source),
                    options["duration"],
                    options["intent"],
                )
                win = info["highlight"]
                if not win:
                    raise RequestError(
                        "No reliable passage: set explicit in/out points or use Off."
                    )
                clip.start, clip.end = win["start_s"], win["end_s"]
                clip.analysis_version = analysis.ANALYSIS_VERSION
            else:
                auto = splice.auto_splice_clip(
                    clip, sources[clip.source], detect=options["detect"]
                )
                clip.start, clip.end = auto.detected_start, auto.detected_end
            clip.detected_start, clip.detected_end = clip.start, clip.end
        diagnostics = []
        out = splice.render(
            collection,
            sources,
            normalize=options["normalize"],
            target_lufs=options["target_lufs"],
            crossfade_s=options["crossfade_s"],
            crossfade_curve=options["crossfade_curve"],
            diagnostics=diagnostics,
        )
        fname = f"mix_{uuid.uuid4().hex}.wav"
        with _get_store().lock:
            # Stereo PCM16 plus a header allowance; serialize quota checks and writes.
            if _get_store().disk_bytes() + len(out) * 4 + 4096 > MAX_STORAGE_BYTES:
                raise RequestError("Local output storage quota exceeded.")
            try:
                audio.write(OUTPUT_DIR / fname, out)
                _get_store().add_output(sid, fname)
            except Exception:
                (OUTPUT_DIR / fname).unlink(missing_ok=True)
                raise
        # Measure decoded exported PCM, not just the pre-quantization buffer.
        import soundfile as sf

        actual, _ = sf.read(OUTPUT_DIR / fname, dtype="float32", always_2d=True)
        measured = splice.loudness(actual, _sample_rate) if splice.pyln else None
        self._send_json(
            dict(
                name=collection.name,
                file=fname,
                duration_s=len(out) / _sample_rate,
                channels=2,
                clips=[c.to_dict() for c in collection.clips],
                warnings=sorted(set(diagnostics)),
                measured_lufs=measured,
                sample_peak_dbfs=float(
                    20 * np.log10(max(float(np.max(np.abs(actual))), 1e-12))
                ),
                analysis_version=analysis.ANALYSIS_VERSION,
            )
        )

    def _handle_export(self):
        payload, sid = self._read_json(), self._session()
        name, fmt = payload.get("file"), payload.get("format", "wav")
        if not isinstance(name, str) or not _get_store().owns_output(sid, name):
            raise RequestError("Unknown output in this session.", 404)
        if not isinstance(fmt, str) or fmt not in {f["id"] for f in audio.export_formats()}:
            raise RequestError("Unsupported export format.")
        # Always encode from the rendered lossless master, never another lossy export.
        if Path(name).suffix != ".wav":
            raise RequestError("Export requires the rendered WAV master.")
        if fmt == "wav":
            self._send_json(dict(file=name, format=fmt))
            return
        target = f"{Path(name).stem}.{fmt}"
        with _get_store().lock:
            if not _get_store().owns_output(sid, target) or not (OUTPUT_DIR / target).exists():
                data = audio.read(OUTPUT_DIR / name)
                if _get_store().disk_bytes() + data.nbytes + 65536 > MAX_STORAGE_BYTES:
                    raise RequestError("Local output storage quota exceeded.")
                try:
                    audio.write(OUTPUT_DIR / target, data)
                    if _get_store().disk_bytes() > MAX_STORAGE_BYTES:
                        raise RequestError("Local output storage quota exceeded.")
                    _get_store().add_output(sid, target)
                except Exception:
                    (OUTPUT_DIR / target).unlink(missing_ok=True)
                    raise
        self._send_json(dict(file=target, format=fmt))

    def _remove(self):
        payload = self._read_json()
        uid = payload.get("id")
        if not isinstance(uid, str):
            raise RequestError("Invalid source ID.")
        _get_store().remove(self._session(), uid)
        self._send_json(dict(ok=True))

    def _cleanup(self):
        self._read_json()
        self._send_json(dict(removed_outputs=_get_store().cleanup(self._session())))

    def _serve_file(self, path, ctype):
        if not path.is_file():
            raise RequestError("Not found.", 404)
        size = path.stat().st_size
        start, end, status = 0, size - 1, 200
        requested = self.headers.get("Range")
        if requested:
            match = re.fullmatch(r"bytes=(\d*)-(\d*)", requested)
            if not match or not any(match.groups()):
                raise RequestError("Invalid range.", 416)
            a, b = match.groups()
            if a:
                start, end = int(a), min(int(b), size - 1) if b else size - 1
            else:
                start = max(0, size - int(b))
            if start > end or start >= size:
                raise RequestError("Range outside file.", 416)
            status = 206
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(end - start + 1))
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        if status == 206:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.end_headers()
        with path.open("rb") as stream:
            stream.seek(start)
            remaining = end - start + 1
            while remaining > 0:
                block = stream.read(min(65536, remaining))
                if not block:
                    break
                self.wfile.write(block)
                remaining -= len(block)


def run(host="127.0.0.1", port=8000, open_browser=True):
    if host not in ("127.0.0.1", "localhost", "::1"):
        raise ValueError("This version is local-only; use 127.0.0.1.")
    _ensure_dirs()
    httpd = ThreadingHTTPServer((host, port), Handler)
    url = f"http://{host}:{port}/"
    print(f"Music Mashup: {url}")
    if open_browser:
        import webbrowser

        webbrowser.open(url)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()


def main():
    import argparse

    p = argparse.ArgumentParser(description="Music Mashup local web app")
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=8000)
    p.add_argument("--no-browser", action="store_true")
    args = p.parse_args()
    run(args.host, args.port, not args.no_browser)


if __name__ == "__main__":
    main()
