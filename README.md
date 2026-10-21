# Music Mashup

Pick the parts you want from several songs, arrange them, and turn them into one
continuous mix. Music Mashup runs locally in your browser, with automatic passage
suggestions, direct waveform editing, crossfades, and downloadable audio.

## Desktop and mobile

![Music Mashup desktop editor](docs/images/desktop.jpg)

<details>
<summary>Mobile view</summary>

<img src="docs/images/mobile.jpg" alt="Music Mashup mobile editor with track library, waveform handles, queue, and export controls" width="390" />

</details>

## Run locally

Requires Python 3.10 or newer. From the repository directory:

```bash
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -e '.[test]'
python -m musicmashup
```

On Windows, activate with `.venv\Scripts\activate` instead. The app opens at
[http://127.0.0.1:8000/](http://127.0.0.1:8000/).

On macOS/Linux, `./launch.sh` uses the repository's existing virtual environment.
Use `./launch.sh --port 8001 --no-browser` to choose a different port without
opening a browser. No cloud service, ffmpeg executable, or downloaded model
weights are required.

## Build a mix

1. **Browse, then import.** Use **1. Browse songs** in the Track Library, then
   **2. Import songs**. Selected-file counts show what is ready to import. Valid
   tracks enter the library and queue; embedded artwork, title, artist, and album
   are read locally. Tracks without artwork get a colored placeholder.
2. **Select a snippet.** Click a track in either panel. Choose **Balanced**,
   **Energy**, **Build → release**, or **Repeated passage** for an automatic
   suggestion. **Find another passage** offers an alternative when available.
3. **Adjust the waveform directly.** Drag either end handle to trim, drag inside
   the selection to move it without changing its length, or drag outside it to
   draw a new range. Both the full-track overview and detailed waveform are
   editable. Numeric Start/End/Length fields and sliders remain available.
4. **Preview.** **Play excerpt** plays the selected source range, with a moving
   playhead on both waveforms. The waveform uses the track's color: the solid
   body shows average energy and the thin outline shows peaks. Striped edges
   show the overlap with neighboring excerpts.
5. **Arrange the tracks.** Drag cards in either the Track Library or Mix Queue;
   both orders update together. On touch screens, drag the **⠿ grip**. The **↑ ↓**
   buttons also work with touch and keyboard. **Auto-queue all** adds missing
   tracks in library order without duplicating existing entries.
6. **Set the transitions.** **Crossfade for all tracks** changes every join.
   Individual fades and gain are under **Track fades & gain**. Set loudness
   normalization in **Mix options**, then choose **Render mashup**.
7. **Name and save.** Under **Save your mix**, enter a name and select a download
   format. **WAV is recommended**; FLAC, MP3, OGG Vorbis, and AIFF are offered when
   supported by your local encoder. Renaming or switching download formats does
   not require rendering the mix again.

Manual edits update the queued excerpt and the exact cut used for rendering.
**Escape** cancels an active drag. Focus a waveform handle and press **← / →** to
adjust by 0.1 seconds; **Shift** changes the step to 1 second and **Alt/Option**
to 0.01 seconds. **Home / End** move the handle to its valid limit. A new automatic
suggestion intentionally replaces that track's manual cut.

Removing a queue card keeps its source in the library. Removing a library track
also removes its queued excerpts. Existing projects may contain multiple excerpts
from one source: library reordering moves those excerpts together, while queue
reordering preserves individual excerpts and orders the library by first appearance.
Unqueued tracks stay available without being added by a reorder.

The source preview plays the original audio. Render the mashup to hear fades,
crossfades, gain, and normalization. Browser preview timing is approximate;
export uses explicit sample-based cut decisions. Later audio edits mark the
previous render as out of date. Undo/redo is not yet available.

## How automatic suggestions work

The analysis combines four kinds of evidence:

- **Sustained loudness:** channel-power RMS and three-second K-weighted loudness.
- **Rise and release:** increasing energy followed by a sustained payoff.
- **Repetition:** similar ordered pitch/timbre sequences in distant song sections.
- **Musical boundaries:** estimated structural changes and beats near the cut ends.

Librosa supplies spectral, chroma, onset, and beat measurements. The four modes
weight those measurements differently and offer up to three distinct candidates.
The default request is 16 seconds; boundary alignment can change that duration
by up to 15%. The default length applies to new/unresolved selections, not existing
manual cuts.

These are suggestions, not a guaranteed chorus or favorite lyric detector.
Repetition can be a verse, estimated beats are not verified downbeats, and scores
only rank candidates within a song. Tempo matching, key matching, and lyric
recognition are not implemented. You can always adjust a suggestion manually.

## Formats and limits

| | Supported behavior |
|---|---|
| Import | WAV, FLAC, MP3, OGG/Opus, AIFF, AU, CAF, W64, depending on libsndfile |
| Download | WAV, FLAC, MP3, OGG Vorbis, AIFF, depending on available encoders |
| Audio | Mono/stereo sources, decoded to 44.1 kHz stereo; WAV master uses PCM16 |
| Transitions | Equal-power crossfades, capped at half of each neighboring excerpt |
| Loudness | Optional LUFS normalization and −1 dBFS sample-peak headroom |
| Project limits | 100 tracks/excerpts; 20 minutes per source and total selected audio |
| Upload/storage | 200 MB per upload request, 1 GB of compressed sources per session, 4 GB managed storage |

AAC/M4A, WMA, and surround input are not supported. Lossy exports are encoded
from the rendered WAV master, so decoded peaks can differ slightly from the WAV.
Sample-peak protection is not true-peak limiting; preserving headroom can prevent
reaching the requested LUFS value. Two expensive HTTP jobs can run concurrently;
additional requests receive a busy response.

## Local projects and privacy

Songs, artwork, analysis, and rendering stay on your computer. The gitignored
`work/` directory stores uploaded copies, decoded caches, project state, and
exports. Original files are not modified. Embedded cover images are read from
metadata; linked artwork is not fetched.

Projects survive server restarts. The browser stores the session reference,
selected track, and unqueued draft edits; ordered queued cuts and library order
are also saved on the server. Back up `work/` and preserve browser storage to
retain access. There is no project-picker/recovery UI yet. Use one server process
per work directory and one editing tab per project.

The server binds to localhost and checks session ownership for media access.
It is intended for local use, not public or multi-user hosting. See
[Edit Desk implementation notes](docs/EDIT-DESK.md) for state and media details.

## Command line

```bash
musicmashup-cli first.wav second.flac first.wav -o mix.wav \
  --detect highlight --duration 16 --intent balanced \
  --crossfade 0.5 --curve equal_power --normalize --decisions cuts.json
```

The module form is `python -m musicmashup.cli`. Explicit input order and repeated
files are preserved. Intent choices are `balanced`, `energy`, `build`, and `hook`.
`--decisions` writes the selected cuts to JSON. Detection also supports `off`,
`silence` (edge trimming), and `beat` (first/last beat trimming).

## Development and tests

After the editable install:

```bash
python -m pytest -q
node --test tests/test_state.cjs
```

Tests cover audio rendering, formats, ownership, persistence, waveform energy,
manual boundaries, drag-range limits, and synchronized ordering. Browser checks
cover direct manipulation, playback, responsive layout, and downloads. These
checks do not replace a listening assessment of suggested passages.

`pyproject.toml` declares compatible dependencies. `requirements-lock.txt` records
the tested macOS/Python 3.14 environment; exact versions may vary by platform.

## License

MIT — see [LICENSE](LICENSE).
