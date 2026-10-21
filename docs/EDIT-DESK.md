# Edit Desk implementation

The approved Edit Desk design is the app's GUI. Track Crate is renamed **Track
Library**. The silver/graphite palette follows system appearance, with stable
track colors, a library on the left, waveform editor in the center, settings on
the right, and the mix queue below. Smaller screens reflow the panels.

## Audio and state

- Real waveforms use up to 12,000 peak/RMS bins from the decoded stereo cache.
  A solid RMS body reveals sustained energy beneath a thin peak outline. Both
  views use the track's stable color and the same source-relative scale. Channel
  power preserves opposite-phase stereo. The versioned cache backfills older
  sources on demand. Frequency colors and their FFT calculations were removed.
  These envelopes are not semantic verse/chorus labels.
- Pointer gestures trim either boundary, move a selection, or draw a new range.
  The edited view freezes its time scale during the gesture. Pointer cancellation
  and Escape restore the original cut; successful edits become manual decisions.
  Handles expose keyboard-accessible sliders with fine/coarse adjustment.
- Pointer-based card reordering works in the library and queue. Touch uses the
  grip so ordinary swipes can still scroll. Arrow buttons provide an alternative.
  Library order is saved on the server and in the browser snapshot. Queue order
  determines library first appearance; a library move groups that source's clips.
  Unqueued sources do not become queued just by moving them.
- Both waveform views outline the selected snippet and track the native audio
  playhead. Animation frames update playback position, with media events as a
  fallback; the source player seeks to the selected endpoint when audition ends.
- The visible range comes from the same `MMState.decision` used by render.
  Queue duration/overlap calculations use sample counts and the renderer's
  half-neighbor cap. Fractional-sample rounding can differ by one sample at exact
  half-sample boundaries between JavaScript and Python.
- Intent buttons invoke the existing analysis API. Manual selections are replaced
  only by an explicit successful suggestion request. Failed suggestions keep the
  existing cut. Sliders and numeric fields create locked manual cuts.
- Auto-queue all appends missing sources in library order, preserves queue order
  and existing objects, and does not add duplicates. Existing repeated clips
  from older projects remain individually editable via their queue cards.
- Project saves remain serialized. v2 snapshots migrate to v3. Server projects
  contain the ordered render decisions; browser snapshots additionally store
  unqueued drafts, selected clip, and intent preferences.
- Source audition uses native browser audio, bounded by the selected start/end.
  It does not preview per-clip gain, fades, normalization, or the crossfade mix;
  render the WAV to hear those. Native media events make the audition stop
  approximate rather than sample accurate. Unsupported browser codecs can still
  be rendered by the backend.

## Import and download

Matching numbered Browse/Import buttons live in the Track Library. Selection
count and disabled Import state make the two-step flow explicit. The settings
panel is named Select the snippet. Mix name lives next to download options below
the mix settings, and name-only edits do not invalidate rendered audio.

WAV remains the preview master and recommended download. `/api/health` lists
supported WAV, FLAC, MP3, OGG Vorbis, and AIFF encoders. `/export` accepts only an
owned WAV master and an allowed format, encodes under the processing/storage
limits, and reuses the resulting file for repeat downloads. Output ownership,
MIME types, and range responses apply to every format. Lossy decoding may change
peaks slightly; the source WAV is preserved. No external encoding service is used.

## Embedded artwork

[Mutagen](https://mutagen.readthedocs.io/en/latest/) reads ID3 APIC (including
MP3/WAV/AIFF), FLAC picture blocks, Ogg/Vorbis picture comments, and MP4 cover
tags when the audio format itself is supported by the decoder. Front covers
are preferred. Title, artist, and album tags populate track labels.

Pillow decodes embedded images only, limits input to 8 MiB and 20 million pixels,
and writes a JPEG thumbnail up to 320×320. No linked images are fetched, no tag
text is inserted as HTML, and original audio files are never modified. Missing,
corrupt, oversized, or unsupported art falls back to the colored tile.

Metadata and artwork are cached by source content hash. Older uploads are
backfilled on project load. `/artwork/<source-id>` and `/waveform/<source-id>`
require source ownership using the same session mechanism as source audio.
Shared caches are removed when their last source reference is removed.

## Validation

Python tests cover ID3/WAV, FLAC and Ogg extraction, unchanged originals, cover
preference, corrupt/oversized/linked artwork, thumbnail limits, ownership,
restart/backfill, anti-phase waveforms and shared-cache cleanup. State tests
cover queue idempotency, preserved edits/order, actual overlap caps, zero overlap,
and consistent waveform/export decisions. Real-song subjective passage quality
still needs the listening benchmark described in the earlier implementation notes.

Initial implementation validated with 84 Python tests, 8 Node state tests, and a wheel containing
the new media module and GUI assets. Browser smoke checks used generated tagged
and untagged FLAC files: import, artwork/fallback, intent analysis, live manual
trimming, queue removal/re-addition, duplicate prevention, keyboard reordering,
zero-overlap WAV rendering, reload persistence, excerpt playback, and 375/900px
responsive layouts. The test project was isolated from the user's work folder.

Waveform/download follow-up: 86 Python tests and 8 Node tests pass, including
all advertised encoders, foreign-session denial, invalid formats, and waveform
RMS checks using opposite-phase tones and silence. Browser checks with
No Money and All My Friends verified Browse→Import, real covers, synchronized
playheads, a 0.5-second snippet stopping at its endpoint, rendering, and a named
MP3 download that decoded as 30.3 seconds of 44.1 kHz stereo. Desktop and 375px
layouts were inspected in a separate project.

Current interaction update: 87 Python tests and 10 Node tests pass. Browser checks
verified start/end dragging, whole-selection movement, drawing a new overview
range, keyboard endpoint adjustment, pointer reordering from either list, and
preserved cuts/order after reload. Desktop/mobile screenshots in `docs/images/`
show the current app. Test audio remains local and is not included in the repo.
