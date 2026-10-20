"""Disk-backed source metadata, analysis cache and session ownership.

Only this process should own a work directory. Original user files are never edited.
"""

from __future__ import annotations
import copy
import hashlib
import json
from pathlib import Path
import threading
import time
import uuid
import numpy as np
from . import audio, analysis, metadata

MAX_SESSION_BYTES = 1024**3
MAX_STORAGE_BYTES = 4 * 1024**3
MAX_SOURCES = 100


def atomic_json(path, value):
    tmp = path.with_name(path.name + "." + uuid.uuid4().hex + ".tmp")
    try:
        tmp.write_text(json.dumps(value, allow_nan=False), encoding="utf-8")
        tmp.replace(path)
    finally:
        tmp.unlink(missing_ok=True)


class Store:
    def __init__(self, root):
        self.root = Path(root)
        self.uploads = self.root / "uploads"
        self.outputs = self.root / "outputs"
        self.cache = self.root / "cache"
        for path in (self.uploads, self.outputs, self.cache):
            path.mkdir(parents=True, exist_ok=True)
        self.path = self.root / "state.json"
        self.lock = threading.RLock()
        self.state = (
            json.loads(self.path.read_text())
            if self.path.exists()
            else {"sessions": {}, "outputs": {}}
        )
        if not isinstance(self.state.get("sessions"), dict) or not isinstance(
            self.state.get("outputs"), dict
        ):
            raise ValueError(
                "Invalid project storage manifest; restore it before continuing."
            )

    def save(self):
        atomic_json(self.path, self.state)

    def session(self, sid):
        return self.state["sessions"].setdefault(sid, {"uploads": {}, "project": None})

    def disk_bytes(self):
        return sum(
            p.stat().st_size
            for folder in (self.uploads, self.outputs, self.cache)
            for p in folder.iterdir()
            if p.is_file()
        )

    def add(self, sid, name, raw):
        digest = hashlib.sha256(raw).hexdigest()
        suffix = Path(name).suffix.lower()
        if suffix not in audio.SUPPORTED_EXTENSIONS:
            raise ValueError(
                f"Unsupported import type {suffix}; use WAV, FLAC, MP3, OGG or another listed libsndfile format."
            )
        with self.lock:
            session = self.session(sid)
            if (
                len(session["uploads"]) >= MAX_SOURCES
                or sum(x["size"] for x in session["uploads"].values()) + len(raw)
                > MAX_SESSION_BYTES
            ):
                raise ValueError(
                    "Session upload quota exceeded; remove unused sources."
                )
            decoded = self.cache / f"{digest}-44100-stereo.npy"
            original = self.uploads / f"{digest}{suffix}"
            created = []
            uid = None
            try:
                if not original.exists():
                    if self.disk_bytes() + len(raw) > MAX_STORAGE_BYTES:
                        raise ValueError(
                            "Local storage quota exceeded; remove unused sources or clean old outputs."
                        )
                    original.write_bytes(raw)
                    created.append(original)
                if not decoded.exists():
                    arr = audio.read(original)
                    if self.disk_bytes() + arr.nbytes > MAX_STORAGE_BYTES:
                        raise ValueError(
                            "Decoded audio would exceed the local storage quota."
                        )
                    created.append(decoded)
                    np.save(decoded, arr, allow_pickle=False)
                arr = np.load(decoded, mmap_mode="r", allow_pickle=False)
                uid = uuid.uuid4().hex
                record = dict(
                    id=uid,
                    name=name,
                    size=len(raw),
                    duration_s=len(arr) / audio.TARGET_SR,
                    hash=digest,
                    file=original.name,
                    decoded=decoded.name,
                    created_at=time.time(),
                )
                session["uploads"][uid] = record
                self.save()
                return self.public_source(record)
            except Exception:
                if uid is not None:
                    session["uploads"].pop(uid, None)
                for path in created:
                    path.unlink(missing_ok=True)
                raise

    def source(self, sid, uid):
        with self.lock:
            record = self.state["sessions"].get(sid, {}).get("uploads", {}).get(uid)
            if not record:
                raise KeyError("Unknown upload in this session.")
            return copy.deepcopy(record)

    def data(self, sid, uid):
        record = self.source(sid, uid)
        return np.load(
            self.cache / record["decoded"], mmap_mode="r", allow_pickle=False
        )

    def features(self, sid, uid):
        record = self.source(sid, uid)
        path = self.cache / f"{record['hash']}-{analysis.ANALYSIS_VERSION}.json"
        with self.lock:
            if path.exists():
                return json.loads(path.read_text())
        # Job concurrency is bounded by the server. Cache writes are atomic.
        result = analysis.extract_features(self.data(sid, uid))
        with self.lock:
            if self.disk_bytes() + len(json.dumps(result)) <= MAX_STORAGE_BYTES:
                atomic_json(path, result)
        return result

    def media_metadata(self, record):
        """Also lazily backfill existing uploads from earlier app versions."""
        key = f"{record['hash']}-{metadata.VERSION}"
        path = self.cache / (key + ".json")
        with self.lock:
            if path.exists():
                return json.loads(path.read_text())
            info, cover = metadata.read(self.uploads / record["file"])
            if cover and self.disk_bytes() + len(cover) + 4096 <= MAX_STORAGE_BYTES:
                target = self.cache / (key + ".jpg")
                tmp = target.with_suffix(".tmp")
                try:
                    tmp.write_bytes(cover)
                    tmp.replace(target)
                finally:
                    tmp.unlink(missing_ok=True)
            else:
                info["artwork"] = False
            if self.disk_bytes() + 4096 <= MAX_STORAGE_BYTES:
                atomic_json(path, info)
            return info

    def public_source(self, record):
        return {
            **{k: v for k, v in record.items() if k not in ("file", "decoded", "hash")},
            **self.media_metadata(record),
        }

    def artwork(self, sid, uid):
        record = self.source(sid, uid)
        if not self.media_metadata(record)["artwork"]:
            raise KeyError("No embedded cover for this track.")
        return self.cache / f"{record['hash']}-{metadata.VERSION}.jpg"

    def waveform(self, sid, uid):
        record = self.source(sid, uid)
        path = self.cache / f"{record['hash']}-waveform-v1.json"
        with self.lock:
            if path.exists():
                return json.loads(path.read_text())
            data = self.data(sid, uid)
            count = min(2400, len(data))
            edges = np.linspace(0, len(data), count + 1, dtype=int)
            # Per-channel absolute peak avoids cancellation; each chunk bounds memory.
            peaks = [
                round(float(np.max(np.abs(data[a:b]))), 5)
                for a, b in zip(edges[:-1], edges[1:])
            ]
            value = dict(duration_s=record["duration_s"], peaks=peaks)
            if self.disk_bytes() + 64_000 <= MAX_STORAGE_BYTES:
                atomic_json(path, value)
            return value

    def project(self, sid):
        with self.lock:
            session = self.state["sessions"].get(sid, {"uploads": {}, "project": None})
            uploads = [self.public_source(record) for record in session["uploads"].values()]
            return dict(project=copy.deepcopy(session["project"]), uploads=uploads)

    def save_project(self, sid, project):
        with self.lock:
            self.session(sid)["project"] = copy.deepcopy(project)
            self.save()

    def remove(self, sid, uid):
        with self.lock:
            record = self.source(sid, uid)
            session = self.session(sid)
            del session["uploads"][uid]
            if session["project"]:
                session["project"]["clips"] = [
                    c for c in session["project"]["clips"] if c["source"] != uid
                ]
            self.save()
            # Shared content is retained until its last reference is removed.
            records = [
                r
                for s in self.state["sessions"].values()
                for r in s["uploads"].values()
            ]
            if not any(r["file"] == record["file"] for r in records):
                (self.uploads / record["file"]).unlink(missing_ok=True)
            if not any(r["hash"] == record["hash"] for r in records):
                for path in self.cache.glob(record["hash"] + "-*"):
                    path.unlink(missing_ok=True)

    def add_output(self, sid, name):
        with self.lock:
            self.state["outputs"][name] = dict(session=sid, created_at=time.time())
            self.save()

    def owns_output(self, sid, name):
        with self.lock:
            return (
                bool(sid) and self.state["outputs"].get(name, {}).get("session") == sid
            )

    def cleanup(self, sid, older_than_s=7 * 86400):
        """Remove only this session's managed exports older than seven days."""
        with self.lock:
            old = [
                name
                for name, r in self.state["outputs"].items()
                if r["session"] == sid and r["created_at"] < time.time() - older_than_s
            ]
            for name in old:
                (self.outputs / name).unlink(missing_ok=True)
                del self.state["outputs"][name]
            self.save()
            return len(old)
