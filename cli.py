"""Command-line passage selection and deterministic rendering."""

import argparse
import json
from pathlib import Path
from . import audio, analysis, splice
from .model import Clip, Collection


def expand_sources(paths):
    files = []
    for value in paths:
        path = Path(value)
        if path.is_dir():
            files.extend(
                sorted(
                    p
                    for p in path.iterdir()
                    if p.suffix.lower() in audio.SUPPORTED_EXTENSIONS
                )
            )
        else:
            files.append(path)
    return files


def build_playlist(paths, *, mode="off", sr=44100, duration_s=16.0, intent="balanced"):
    collection = Collection(name="Auto Mix")
    sources = {}
    for path in paths:
        key = str(Path(path).resolve())
        if key not in sources:
            import soundfile as sf

            info = sf.info(key)
            estimated = round(info.duration * sr) * 2 * 4
            if sum(a.nbytes for a in sources.values()) + estimated > 512 * 1024**2:
                raise ValueError(
                    "CLI decoded-source budget is 512 MB; split this collection into smaller batches."
                )
            sources[key] = audio.read(key, sr)
        arr = sources[key]
        clip = Clip(source=key)
        if mode == "highlight":
            info = analysis.analyze(arr, sr, duration_s, intent)
            if not info["highlight"]:
                raise ValueError(
                    f"No reliable passage in {Path(path).name}; use --detect off for manual/full-file rendering."
                )
            clip.start, clip.end = (
                info["highlight"]["start_s"],
                info["highlight"]["end_s"],
            )
            clip.detected_start, clip.detected_end = clip.start, clip.end
            clip.analysis_version = analysis.ANALYSIS_VERSION
        elif mode != "off":
            auto = splice.auto_splice_clip(clip, arr, sr=sr, detect=mode)
            clip.start, clip.end = auto.detected_start, auto.detected_end
        collection.add(clip)
    return collection, sources


def main(argv=None):
    p = argparse.ArgumentParser(
        description="Select musical passages and splice a song series."
    )
    p.add_argument("sources", nargs="+")
    p.add_argument("-o", "--output", default="mashup.wav")
    p.add_argument(
        "--detect", choices=["highlight", "off", "silence", "beat"], default="highlight"
    )
    p.add_argument("--intent", choices=analysis.MODES, default="balanced")
    p.add_argument(
        "--duration", type=float, default=16.0, help="Target passage seconds (.5–120)."
    )
    p.add_argument("--crossfade", type=float, default=0.5)
    p.add_argument("--curve", choices=["equal_power", "linear"], default="equal_power")
    p.add_argument("--normalize", action="store_true")
    p.add_argument("--target-lufs", type=float, default=-16.0)
    p.add_argument("--sr", type=int, default=44100)
    p.add_argument("--decisions", help="Save exact chosen edits as JSON.")
    args = p.parse_args(argv)
    try:
        audio.output_subtype(args.output)
        paths = expand_sources(args.sources)
        if not paths:
            raise ValueError("No audio files found.")
        collection, sources = build_playlist(
            paths,
            mode=args.detect,
            sr=args.sr,
            duration_s=args.duration,
            intent=args.intent,
        )
        messages = []
        out = splice.render(
            collection,
            sources,
            sr=args.sr,
            normalize=args.normalize,
            target_lufs=args.target_lufs,
            crossfade_s=args.crossfade,
            crossfade_curve=args.curve,
            diagnostics=messages,
        )
        audio.write(args.output, out, args.sr)
        if args.decisions:
            Path(args.decisions).write_text(
                json.dumps(collection.to_dict(), indent=2) + "\n"
            )
        for message in sorted(set(messages)):
            print(f"Note: {message}")
        print(
            f"Wrote {args.output} ({len(out)/args.sr:.2f}s, {len(collection.clips)} clips)"
        )
        return 0
    except (ValueError, KeyError, OSError) as exc:
        p.exit(2, f"Error: {exc}\n")


if __name__ == "__main__":
    raise SystemExit(main())
