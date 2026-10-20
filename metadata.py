"""Read embedded tags and produce bounded, inert cover thumbnails.

Source files are never modified, and linked artwork is never fetched.
"""

import base64
import io
import warnings

import mutagen
from mutagen.flac import Picture
from PIL import Image, ImageOps

MAX_ART_BYTES = 8 * 1024 * 1024
MAX_ART_PIXELS = 20_000_000
VERSION = "media-v1"


def thumbnail(raw):
    if not isinstance(raw, bytes) or not raw or len(raw) > MAX_ART_BYTES:
        return None
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            with Image.open(io.BytesIO(raw)) as image:
                if image.width * image.height > MAX_ART_PIXELS:
                    return None
                image.thumbnail((320, 320))
                image = ImageOps.exif_transpose(image).convert("RGB")
                result = io.BytesIO()
                image.save(result, format="JPEG", quality=85)
                return result.getvalue()
    except (OSError, ValueError, Image.DecompressionBombError,
            Image.DecompressionBombWarning):
        return None


def read(path):
    result = {"title": "", "artist": "", "album": "", "artwork": False}
    try:
        media = mutagen.File(path)
        if media is None:
            return result, None
        tags = media.tags or {}
        for field, keys in {
            "title": ("TIT2", "title", "\xa9nam"),
            "artist": ("TPE1", "artist", "\xa9ART"),
            "album": ("TALB", "album", "\xa9alb"),
        }.items():
            for key in keys:
                # Vorbis rejects non-ASCII MP4 keys even during a dictionary lookup.
                try:
                    value = tags.get(key)
                except (ValueError, KeyError):
                    continue
                if value:
                    value = getattr(value, "text", value)
                    if isinstance(value, (list, tuple)):
                        value = value[0] if value else ""
                    result[field] = str(value).strip()[:300]
                    break
        pictures = list(getattr(media, "pictures", []))
        if hasattr(tags, "getall"):
            pictures.extend(tags.getall("APIC"))
        for encoded in tags.get("metadata_block_picture", [])[:16]:
            if len(encoded) <= MAX_ART_BYTES * 4 // 3 + 4096:
                try:
                    pictures.append(Picture(base64.b64decode(encoded, validate=True)))
                except (ValueError, mutagen.MutagenError):
                    continue
        # Front cover first; if corrupt, try another embedded image.
        pictures.sort(key=lambda p: getattr(p, "type", 0) != 3)
        candidates = [p.data for p in pictures[:16]]
        candidates.extend(tags.get("covr", [])[:16])
        for raw in candidates:
            cover = thumbnail(raw)
            if cover:
                result["artwork"] = True
                return result, cover
    except Exception:
        # Damaged/unsupported tags must not prevent otherwise playable audio import.
        pass
    return result, None
