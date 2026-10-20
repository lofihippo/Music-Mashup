# Edit Desk implementation

The approved Edit Desk design is the app's GUI. Track Crate is renamed **Track
Library**. The silver/graphite palette follows system appearance, with stable
track colors, a library on the left, waveform editor in the center, settings on
the right, and the mix queue below. Smaller screens reflow the panels.

## Audio and state

- Real waveforms are bounded peak envelopes from the decoded stereo cache.
  Channel peaks are combined without averaging away anti-phase audio. Overview
  and zoom use the same data; waveform height is relative to the source peak.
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

Validated locally: 84 Python tests, 8 Node state tests, and a wheel containing
the new media module and GUI assets. Browser smoke checks used generated tagged
and untagged FLAC files: import, artwork/fallback, intent analysis, live manual
trimming, queue removal/re-addition, duplicate prevention, keyboard reordering,
zero-overlap WAV rendering, reload persistence, excerpt playback, and 375/900px
responsive layouts. The test project was isolated from the user's work folder.
