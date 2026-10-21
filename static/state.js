// Pure edit-state operations shared by the browser and Node regression tests.
(function (root) {
  const api = {
    libraryOrder(files, clips) {
      const ids = [...new Set(clips.map(c => c.source))];
      return [...ids.map(id => files.find(f => f.id === id)).filter(Boolean),
        ...files.filter(f => !ids.includes(f.id))];
    },
    moveSource(files, clips, id, beforeId) {
      const ordered = api.move(files, id, beforeId);
      if (ordered.every((f,i) => f.id === files[i].id)) return {files:ordered,clips:clips.slice()};
      // All excerpts of a source move together; retain their identities and cuts.
      return {files: ordered, clips: api.orderedClips(ordered,clips)};
    },
    orderedClips(files, clips) {
      const rank = new Map(files.map((f, i) => [f.id, i]));
      return clips.slice().sort((a,b) => rank.get(a.source)-rank.get(b.source));
    },
    dragRange(original, kind, anchor, position, duration) {
      const min = Math.min(.05, duration), clamp = (n,a,b) => Math.max(a,Math.min(b,n));
      const point = clamp(position,0,duration);
      let start = original.start, end = original.end;
      if (kind === "start") start = clamp(point,0,end-min);
      else if (kind === "end") end = clamp(point,start+min,duration);
      else if (kind === "move") {
        start = clamp(original.start + point-anchor,0,duration-(original.end-original.start));
        end = start + original.end-original.start;
      } else if (kind === "draw") {
        start = Math.min(clamp(anchor,0,duration),point); end = Math.max(clamp(anchor,0,duration),point);
        if (end-start < min) { end = Math.min(duration,start+min); start = Math.max(0,end-min); }
      } else throw new Error("Unknown waveform gesture.");
      return {start,end,length:end-start};
    },
    queueMissing(clips, sources, createClip) {
      const seen = new Set(clips.map(c => c.source));
      const result = clips.slice();
      for (const source of sources) {
        if (!seen.has(source.id) && result.length < 100) {
          result.push(createClip(source));
          seen.add(source.id);
        }
      }
      return result;
    },
    range(clip, detect = "highlight") {
      const d = api.decision(clip, detect);
      const start = d.start ?? 0, end = d.end ?? clip.duration_s;
      if (!Number.isFinite(start) || !Number.isFinite(end) ||
          start < 0 || end <= start || end > clip.duration_s + 0.0001)
        throw new Error("Choose a valid start and end within the track.");
      return { start, end, length: end - start };
    },
    timing(clips, detect, crossfade, sampleRate = 44100) {
      const lengths = clips.map(c => {
        const r = api.range(c, detect);
        return Math.round(r.end * sampleRate) - Math.round(r.start * sampleRate);
      });
      const overlaps = lengths.slice(1).map((length, i) => {
        const n = Math.min(Math.round(crossfade * sampleRate),
          Math.floor(lengths[i] / 2), Math.floor(length / 2));
        return n > 1 ? n : 0;
      });
      return {
        overlaps: overlaps.map(n => n / sampleRate),
        duration: (lengths.reduce((a, b) => a + b, 0) -
          overlaps.reduce((a, b) => a + b, 0)) / sampleRate,
      };
    },
    editBoundary(clip, key, value, useAutomatic = true) {
      if (
        useAutomatic &&
        !clip.locked &&
        clip.start == null &&
        clip.end == null
      ) {
        clip.start = clip.detected_start;
        clip.end = clip.detected_end;
      }
      clip[key] = value;
      clip.locked = clip.start != null || clip.end != null;
    },
    move(clips, id, beforeId) {
      const item = clips.find((c) => c.id === id);
      if (!item || id === beforeId) return clips.slice();
      const rest = clips.filter((c) => c.id !== id);
      const index =
        beforeId == null
          ? rest.length
          : rest.findIndex((c) => c.id === beforeId);
      if (index < 0) return clips.slice();
      rest.splice(index, 0, item);
      return rest;
    },
    applyAnalysis(clip, info) {
      clip.duration_s = info.duration_s;
      clip.bpm = info.bpm;
      clip.candidates = info.candidates || [];
      clip.analysis_error = null;
      if (!clip.locked && clip.start == null && clip.end == null) {
        clip.detected_start = info.highlight?.start_s ?? null;
        clip.detected_end = info.highlight?.end_s ?? null;
        clip.analysis_version = info.analysis_version;
      }
      clip.analysis_warning = info.warnings?.join(" ") || "";
    },
    decision(clip, detect) {
      const explicit = clip.locked || clip.start != null || clip.end != null;
      const auto = detect === "highlight" && !explicit;
      if (
        auto &&
        (clip.analysis_error ||
          clip.detected_start == null ||
          clip.detected_end == null)
      ) {
        throw new Error(
          `No usable automatic cut for ${clip.name || clip.source}; set in/out or select Off.`,
        );
      }
      return {
        id: clip.id,
        source: clip.source,
        start: auto ? clip.detected_start : clip.start,
        end: auto ? clip.detected_end : clip.end,
        gain_db: clip.gain_db ?? 0,
        fade_in: clip.fade_in ?? 0,
        fade_out: clip.fade_out ?? 0,
        detected_start: clip.detected_start,
        detected_end: clip.detected_end,
        locked: !!clip.locked,
        analysis_version: clip.analysis_version || null,
      };
    },
    serializable(clip) {
      return {
        id: clip.id,
        source: clip.source,
        start: clip.start,
        end: clip.end,
        fade_in: clip.fade_in ?? 0,
        fade_out: clip.fade_out ?? 0,
        gain_db: clip.gain_db ?? 0,
        detected_start: clip.detected_start,
        detected_end: clip.detected_end,
        locked: !!clip.locked,
        analysis_version: clip.analysis_version || null,
      };
    },
  };
  if (typeof module !== "undefined") module.exports = api;
  else root.MMState = api;
})(typeof window !== "undefined" ? window : globalThis);
