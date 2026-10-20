# Audio and state update — 2026-10-19

**Interface follow-up:** The original UI scope below is historical. The approved
Edit Desk GUI has now been implemented; see [Edit Desk notes](EDIT-DESK.md).

## Scope and version preservation

Original local main commit `156bd4c` is preserved by local branch `v1`.
Implementation is on `audio-state-v2`; main remains unchanged. Nothing was pushed
to GitHub. The earlier review compared local code with public HEAD `cf35701f`;
the two additional remote commits changed only README content.

The application keeps its existing layout and stylesheet. Small control/text
changes make the new engine usable: displayed suggested boundaries, an excerpt
duration field, keyboard ordering, accurate import types, errors, and accessibility
labels. Redesign examples remain separate from production.

## Finding ledger

| Review finding | Change / status |
|---|---|
| Dragging did not change exported order | Stable clip IDs; drop commits state; keyboard ordering; same ordered state serialized for rendering. |
| Mono/stereo mixtures crashed | Standard stereo render policy; explicit surround rejection; resampling and finite input validation. |
| Silent LUFS generated NaNs | Finite loudness handling; silence/short-clip diagnostics; bounded per-excerpt and master gain. |
| Output hard-clipped peaks | Uniform sample-peak attenuation with diagnostic and exported-PCM measurements. True-peak limiting remains deferred. |
| Equal-power crossfade was linear | Actual cosine/sine curve, optional linear curve, bounded overlaps. |
| Multipart parser stripped binary tails | Standard-library MIME parser; raw bytes preserved; request/part/boundary validation. |
| CLI basename collision/order loss | Canonical paths; preserve explicit order/repeated files; sort directory expansion only. |
| Best Parts selected one very short loud peak | Multi-feature passage ranking below; silence/transient abstention. |
| Stereo averaging cancelled anti-phase energy | Channel-power envelope; most energetic channel for tonal/rhythm features. |
| Advertised formats failed | Capability-based libsndfile formats; format-specific export subtypes; real round-trip tests. |
| Errors/defaults hid failures and zero values | Structured errors; per-upload reporting; null-aware numeric state; no silent full-song fallback after failed highlight analysis. |
| Invalid cuts silently disappeared | Reject empty, reversed, out-of-source, and non-finite decisions. |
| Automatic analysis could replace intended edits | Persist exact automatic decisions; manual edits lock the cut; render explicit displayed bounds. |
| Server restart lost projects | Atomic disk manifest and browser snapshot; source metadata and selections restored. No v1 manifest existed to migrate. |
| Repeated decoding/analysis and large copies | Memory-mapped decoded cache; hash/version feature cache; shared onset/beat extraction; preallocated final render. |
| Unbounded uploads/work/storage | Duration/channel limits, request/disk/clip budgets, two expensive jobs, explicit removal/cleanup. Full background queue/progress/cancellation deferred. |
| Empty sessions, exposed outputs, unsafe path containment | Generate session on empty upload; ownership checks; Host/Origin restrictions; resolved-path ancestry. Local-only service, not multi-user authentication. |
| Packaging/launcher missing from repo | Package metadata and entrypoints, tracked launcher, compatible requirements and environment snapshot; isolated wheel install smoke check. |
| Accessibility/state coverage sparse | Expanded-state/remove labels, keyboard ordering, pure state tests and isolated HTTP regressions. Full accessibility audit deferred. |
| Existing tests could not establish musical quality | Deterministic adversarial fixtures added; real-song listening benchmark still required. |

## Passage selection

1. Validate and standardize source audio; cache decoding separately from features.
2. Measure channel-power RMS in 400 ms windows every 100 ms. Calculate ungated,
   K-weighted three-second level, centered on those timestamps and truncated at edges.
3. Extract chroma, mel/MFCC timbre, onsets, and beats at 11,025 Hz. Group descriptors
   at 500 ms intervals and compare ordered four-second sequences to nonlocal
   sequences, excluding matches within eight seconds. Blocked distance calculation
   bounds intermediate memory. This is not semantic or tempo-invariant matching.
4. Contrast descriptors before/after each point to estimate structural novelty.
   Use separated novelty peaks as possible section boundaries. Beat snapping uses
   a regularity check that can still accept a wrong/half/double tempo.
5. Generate target-duration windows on a half-second grid and around structural
   anchors. Score sustained level, positive one-second rise followed by energy,
   recurrence contrast, and boundary novelty. Coverage penalizes mostly silent cuts.
6. Initial intent weights, in that feature order: balanced `(.48, .22, .22, .08)`,
   energy `(.85, .05, .03, .07)`, build `(.35, .55, .02, .08)`, hook
   `(.30, .05, .57, .08)`. These are engineering weights, not learned preferences.
7. Snap near a structural change (at most one second or 8% of requested duration)
   or regular beat (200 ms). Reject snaps changing duration over 15%. Return up to
   three candidates with overlap below 40% of the shorter interval, exact times,
   analysis version, and feature reasons.

Default duration is 16 seconds. Seconds are used because meter/downbeats are not
verified. Legacy `before_s`/`after_s` parameters now specify their sum as target
duration; they no longer promise context around a single peak. New callers can
send `duration_s` and `intent` to `/analysis` or `/render`. The browser sends 16 + 0
and uses balanced selection. Scores only compare candidates within one track.

## Librosa and advanced methods

Librosa is already a dependency. It provides audio feature and rhythm tools;
NumPy/SciPy handle scoring, and soundfile handles I/O. Expanding its use is
appropriate before adding heavyweight learned models.

Official background: [librosa features](https://librosa.org/doc/0.11.0/feature.html)
and [structural segmentation](https://librosa.org/doc/0.11.0/auto_examples/plot_segmentation.html).
The installed environment was exercised with librosa 1.0.0; the versioned
references explain the underlying feature families.

Learned section labels, verified downbeats, vocal/stem activity, key-compatible
ordering, and time-stretching are deferred. Evaluate them before introducing an
optional worker/backend. Plex's public
[Sonic Analysis](https://support.plex.tv/articles/sonic-analysis-music/) describes
similarity/discovery; it does not document a universal best-passage timestamp
detector. Similarity and passage selection solve different parts of the workflow.

## Validation and limitations

Automated tests cover transient-versus-sustained selection, silence, anti-phase
stereo, repeated melodies, builds/releases, deterministic diverse candidates,
and stationary K-weighted loudness against pyloudnorm. Rendering tests cover
mixed channels, normalization/peak shape, actual format round trips, exact
cuts/order, and source identity. HTTP tests cover byte integrity, invalid requests,
ownership, ranged playback, cache reuse, and restart state. Node tests cover
ordered decisions, manual bounds, zero values, and persistence.

Browser smoke testing uses generated mono/stereo tones in a temporary work folder:
upload → analyze → reorder → manual trim → render → reload. Packaging was checked
by building a wheel and loading its CLI outside the checkout. Neither establishes
listening quality on real music.

Remaining constraints:

- No real-song listening benchmark yet. A repeated/loud verse can outrank the
  preferred chorus. Compressed masters, rubato, live and stereo-separated music
  remain challenging; boundaries cannot guarantee complete vocal phrases.
- Sample-peak headroom is not true-peak limiting; lossy exports can overshoot
  after decoding. Normalization may fall below the requested LUFS target.
- Jobs are synchronous; first analysis can be slow. No cancel/progress queue yet.
- One process owns the work folder. Two editing tabs can overwrite project edits;
  no multi-client conflict resolution or project browser yet.
- Local bearer session IDs are not a public-hosting authentication system.
- Undo/redo, candidate audition, source waveforms and transition comparison remain
  part of the deferred interface work.

## Listening benchmark next

Use 30–50 locally owned songs across electronic, pop/rock, hip-hop, acoustic,
live, and dynamic instrumental music. Mark multiple acceptable regions and an
intent per song; separate tuning songs from held-out evaluation songs. Compare
v1, sustained-energy baseline, and balanced/build/hook selectors at equal target
durations with loudness-matched blind excerpts.

Record top-three acceptance, manual adjustment time, truncated-phrase rate,
entry/exit quality, transition preference, runtime, and peak memory. Treat user
preference and boundary accuracy as separate outcomes. Only then tune weights
or justify learned structure/stem dependencies. No benchmark scores are claimed.
