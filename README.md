# Music Mashup

A local tool for selecting passages from songs and joining them into a medley.
Use automatic suggestions or exact in/out times, arrange the excerpts, then
render with crossfades and optional loudness normalization.

The Edit Desk interface combines a Track Library, real source waveforms,
passage settings, and an ordered mix queue. See [implementation notes](docs/IMPLEMENTATION.md)
for the audio/state improvements and [Edit Desk notes](docs/EDIT-DESK.md)
for the interface and embedded artwork support.

## Run locally

From the repository directory, with Python 3.10 or newer:

```bash
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -e '.[test]'
python -m musicmashup
```

On Windows, activate with `.venv\Scripts\activate`. The browser opens at
http://127.0.0.1:8000/. On macOS/Linux, `./launch.sh` also runs the repository's
virtual environment from any working directory. The launcher requires that
environment to exist. Use `--port 8001 --no-browser` to change startup behavior.

`pyproject.toml` declares compatible dependency ranges. `requirements-lock.txt`
records the tested macOS/Python 3.14 environment; it is a reproducibility snapshot,
not a promise that those exact versions support every Python/platform.
No cloud service, ffmpeg executable, or downloaded model weights are required.

## Editing

1. **1. Browse songs**, then **2. Import songs** in the Track Library. Import stays
   disabled until files are selected. Valid imports enter the library and queue. Embedded cover art,
   title, artist, and album are read locally; missing artwork uses a colorful fallback.
2. Select a track in **Track Library**, or select an excerpt in **Mix Queue**.
   The overview shows where its cut falls in the song; the larger waveform shows
   the kept range and neighboring audio. Color follows bass/mid/treble content;
   the solid envelope shows RMS energy and the thin outline shows peaks.
   During playback a synchronized playhead follows the source on both views.
3. Select **Balanced**, **Energy**, **Build → release**, or **Repeated passage**
   to request a new suggestion. **Find another passage** chooses an alternative
   when available. These actions intentionally replace the selected cut.
4. Adjust **Start**, **End**, or **Excerpt length** for a manual cut. Changes
   immediately update the waveform and queued excerpt. **Use whole track** selects
   the complete source. **Play excerpt** auditions the source between the chosen
   boundaries (browser preview is not the normalized/faded final render).
5. Drag queue cards onto another card's left/right half, or use their up/down
   buttons. Remove an excerpt with its queue ×; its source stays in the library.
   **Auto-queue all** appends missing tracks once and keeps existing edits/order.
6. **Crossfade for all tracks** controls every join. The visible overlap and mix
   length account for the cap at half of each adjacent clip. Zero disables overlap.
   Individual fades and gain are under **Track fades & gain**.
7. Set normalization in **Mix options**, then **Render mashup**. Under **Save your mix**,
   enter the mix name and choose WAV (recommended), FLAC, MP3, OGG, or AIFF.
   Available formats depend on the local encoder. Renaming does not require rendering again.
   Editing afterward marks the previous export as out of date.

Automatic bounds are committed for rendering so export uses the times shown.
The default excerpt setting applies to new/unresolved automatic selections;
it does not overwrite existing cuts. Undo/redo remains deferred.

Project/source metadata survives server restarts in `work/state.json`. The browser
keeps the session ID and a local edit snapshot. Clearing browser storage loses
that session reference; there is not yet a project-picker/recovery UI. Use one
server process per work directory and one editing tab per project.
Unqueued draft edits and selected-track preferences are kept in this browser;
queued edit decisions are also saved on the server. Existing v2 browser projects
are migrated when first opened in Edit Desk. Source preview support depends on
the browser's audio codecs; rendering still uses the server's supported formats.

## How Best Parts works

Analysis operates on decoded audio, not pixels of a waveform display:

- **Sustained loudness:** combine channel-power RMS and K-weighted three-second
  loudness, favoring passages that stay energetic rather than isolated peaks.
- **Rise and release:** reward increasing level followed by sustained energy.
- **Repetition:** compare ordered pitch/timbre sequences against distant parts
  of the song; repeating harmonic/timbral patterns can suggest hooks.
- **Musical boundaries:** estimate structural changes and beats, then gently
  move nearby endpoints onto those estimates.

Features are normalized within each song. Candidate windows default to 16 seconds;
boundary adjustment can alter their duration by up to 15%. Up to three sufficiently
different candidates include reasons, feature scores, exact bounds, and an analysis
version. Silence/isolated clicks can yield no candidate, requiring manual bounds
or Off. Scores rank candidates within a song; they are not probabilities.

Librosa is the Python music-analysis library already used by this project. This
version uses its spectral, chroma, onset, and beat features more extensively.
It supplies measurements, not a universal definition of a song's best part.
Repetition can be a verse; estimated beats are not verified downbeats. No semantic
chorus model, lyric recognition, tempo matching, or key matching is implemented.
The heuristic weights still need a listening benchmark across real music.

## CLI

```bash
musicmashup-cli first.wav second.flac first.wav -o mix.wav \
  --detect highlight --duration 16 --intent balanced \
  --crossfade 0.5 --curve equal_power --normalize --decisions cuts.json
```

The module form is `python -m musicmashup.cli`. Explicit file order and repetitions
are preserved; only directory contents are sorted. Canonical paths avoid collisions
between equal filenames in different folders. Intent options are `balanced`,
`energy`, `build`, and `hook`. `--decisions` writes exact selected cuts as JSON.
The CLI also supports `off`, `silence` (edge trimming), and `beat` (first/last beat
trimming); those latter modes do not perform phrase-aware highlight selection.

## Audio policy and limits

- Decode once to float32 stereo at 44.1 kHz for the web app. Mono is duplicated;
  surround, empty, non-finite, and invalid audio is rejected explicitly.
- Inputs: WAV, FLAC, MP3, OGG/Opus, AIFF, AU, CAF, and W64 when supported by the
  installed libsndfile build. `/api/health` reports the actual extension list.
  AAC/M4A and WMA are not supported by this pipeline.
- Web renders use a stereo PCM16 WAV master for preview. Downloads can be WAV,
  FLAC, MP3, OGG Vorbis, or AIFF when supported by libsndfile. Compressed exports
  are encoded from that master, so their decoded peaks can differ from the WAV.
  CLI formats are also checked for the correct codec and subtype before processing.
- Cosine/sine equal-power crossfades, or CLI/API linear crossfades. Overlap is
  capped at half each adjacent excerpt to avoid triple overlaps. Cuts get 2 ms
  de-click ramps even when explicit fades are zero.
- Optional per-excerpt integrated-LUFS leveling followed by master adjustment;
  gain is bounded. Silent/sub-400 ms excerpts skip unmeasurable adjustment with
  a diagnostic. Uniform attenuation provides -1 dBFS **sample-peak** headroom.
  This is not true-peak limiting; headroom may prevent reaching the LUFS target.
  Render responses report loudness and sample peak measured from exported PCM.
- Maximum 100 clips/sources per session, 20 minutes per source, and 20 minutes
  total selected audio. Upload requests: 200 MB; session compressed uploads:
  1 GB; managed storage: 4 GB. CLI decoded-source budget: 512 MB. Two expensive
  HTTP jobs may run concurrently; extra jobs return 503.

Processing is synchronous and bounded, with memory-mapped decoded files,
content-hash/versioned feature caches, and a preallocated render buffer. Large
tracks can still use substantial memory and take time on first analysis.

## Storage and local access

`work/` holds original uploads, decoded/cache data, project state, and outputs.
It is gitignored. Removing a source clears its clips and deletes cached content
only when the last managed reference is removed. `POST /cleanup` with the session
header removes that session's managed exports older than seven days. There is
no scheduled cleanup or legacy-v1 file migration; old untracked uploads are left
alone. Back up `work/` together with the browser's session reference if needed.

The server binds locally, checks Host/Origin, and requires session ownership for
audio/source access. Session IDs are local bearer capabilities, not user accounts.
This stdlib development server is not intended for public or multi-user hosting.

## Tests

After the editable install:

```bash
python -m pytest -q
node --test tests/test_state.cjs
```

Without installing the package, from this repository:

```bash
PYTHONPATH=.. .venv/bin/python -m pytest -q
```

Tests cover audio formats/channels, peak safety, normalization, source/order
identity, binary uploads, ownership, persistence, cache reuse, manual locks,
and deterministic synthetic passage fixtures. They do not establish listening
quality on real songs. See the evaluation plan in the implementation notes.

## License

MIT — see [LICENSE](LICENSE).
