// Edit Desk: stable clip identities, explicit cut decisions, and local source media.
const $ = selector => document.querySelector(selector);
const core = window.MMState;
const state = {
  session: localStorage.getItem("mm_session") || crypto.randomUUID(),
  files: [], clips: [], drafts: new Map(), selected: null, busy: false,
  waves: new Map(), waveErrors: new Map(), analysisVersion: null,
};
localStorage.setItem("mm_session", state.session);
const defaults = { detect: "highlight", before_s: 16, after_s: 0,
  intent: "balanced", crossfade_s: .5, normalize: true, target_lufs: -16 };
const colors = [
  ["#007d99", "#66d9ed"], ["#b84545", "#ff9d89"], ["#7955b8", "#c5a5ff"],
  ["#217c66", "#74d4ad"], ["#936407", "#edc66c"], ["#316fbc", "#8bbafa"],
  ["#ac407c", "#ed9fc9"], ["#537b25", "#b5d881"],
];
let saveTimer, saveChain = Promise.resolve(), sourceId = null, auditionEnd = null;
let draggedId = null;
const numeric = (selector, fallback) =>
  $(selector).value === "" ? fallback : Number($(selector).value);
const selected = () => state.clips.find(c => c.id === state.selected) ||
  [...state.drafts.values()].find(c => c.id === state.selected);
const source = clip => state.files.find(f => f.id === clip?.source);
const title = file => file?.title || file?.name || "Choose a track";
const time = (value, decimals = 1) => {
  if (!Number.isFinite(value)) return "—";
  const scale = 10 ** decimals, rounded = Math.round(value * scale);
  const minutes = Math.floor(rounded / (60 * scale));
  const seconds = ((rounded % (60 * scale)) / scale).toFixed(decimals);
  return String(minutes).padStart(2, "0") + ":" + seconds.padStart(decimals ? 3 + decimals : 2, "0");
};
const url = (route, name) => `/${route}/${encodeURIComponent(name)}?session=${encodeURIComponent(state.session)}`;
function setStatus(message, kind = "") {
  $("#status").textContent = message; $("#status").className = "status " + kind;
}
async function api(path, options = {}) {
  const response = await fetch(path, { ...options,
    headers: { "X-Session-Id": state.session, ...options.headers } });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}
const post = (path, data) => api(path, { method: "POST",
  headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });
function settings() {
  return { detect: $("#detect").value, before_s: numeric("#beforeS", 16), after_s: 0,
    intent: "balanced", crossfade_s: numeric("#crossfade", .5),
    normalize: $("#normalize").checked, target_lufs: numeric("#targetLufs", -16) };
}
function snapshot() {
  return { name: $("#mixName").value || "My Mix",
    clips: state.clips.map(core.serializable), settings: settings() };
}
function writeLocal() {
  const project = { ...snapshot(), session: state.session,
    ui: { selected: state.selected,
      drafts: [...state.drafts.values()].map(c => ({ ...core.serializable(c), intent: c.intent })),
      intents: Object.fromEntries(state.clips.map(c => [c.id, c.intent || "balanced"])) } };
  try { localStorage.setItem("mm_project_v3", JSON.stringify(project)); }
  catch (e) { setStatus("Browser save failed: " + e.message, "error"); }
}
function persist(mixChanged = true) {
  writeLocal();
  if (mixChanged && !$("#resultCard").hidden) {
    $("#renderDetails").textContent = "This export is from before your latest edits. Render again to update it.";
  }
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => saveNow().catch(() => {}), 300);
}
function saveNow() {
  clearTimeout(saveTimer); writeLocal();
  const value = snapshot();
  saveChain = saveChain.catch(() => {}).then(() => post("/project", value));
  return saveChain.catch(e => { setStatus("Project save failed: " + e.message, "error"); throw e; });
}
function makeClip(file) {
  return { id: crypto.randomUUID(), source: file.id, name: title(file),
    duration_s: file.duration_s, start: null, end: null, detected_start: null,
    detected_end: null, fade_in: 0, fade_out: 0, gain_db: 0, locked: false, intent: "balanced" };
}
function draft(file) {
  if (!state.drafts.has(file.id)) state.drafts.set(file.id, makeClip(file));
  return state.drafts.get(file.id);
}
function range(clip) {
  try { return core.range(clip, settings().detect); } catch { return null; }
}
function timing() {
  try { return core.timing(state.clips, settings().detect, settings().crossfade_s); }
  catch { return null; }
}
function palette(el, file) {
  const index = Math.max(0, state.files.findIndex(f => f.id === file?.id));
  const [light, dark] = colors[index % colors.length];
  el.style.setProperty("--track", `light-dark(${light},${dark})`);
  el.style.setProperty("--art", dark);
}
function cover(el, file) {
  palette(el, file); el.replaceChildren();
  if (file?.artwork) {
    const image = document.createElement("img");
    image.alt = ""; image.loading = "lazy"; image.src = url("artwork", file.id);
    image.addEventListener("error", () => image.remove(), { once: true });
    el.append(image);
  }
}
function node(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text != null) el.textContent = text;
  return el;
}
function button(text, label, action) {
  const el = node("button", "", text); el.type = "button";
  el.setAttribute("aria-label", label); el.addEventListener("click", action); return el;
}
function setBusy(value) { state.busy = value; updateDisabled(); }
function updateDisabled() {
  document.querySelectorAll("button,input,select").forEach(el => {
    el.disabled = state.busy || el.dataset.edge === "true";
  });
  const clip = selected();
  document.querySelectorAll(".controls button,.controls input").forEach(el => {
    el.disabled = state.busy || !clip;
  });
  $("#addBtn").disabled = state.busy || !clip || state.clips.includes(clip) || state.clips.length >= 100;
  $("#renderBtn").disabled = state.busy || !state.clips.length;
  $("#queueAll").disabled = state.busy || !state.files.length;
  $("#previewBtn").disabled = state.busy || !clip || !range(clip);
}
function validInputs() {
  for (const input of document.querySelectorAll("input[type=number]:enabled")) {
    if (!input.checkValidity()) { input.reportValidity(); return false; }
  }
  return !$("#cutError").textContent;
}
function stopAudition() {
  auditionEnd = null; $("#sourcePlayer").pause(); $("#previewBtn").textContent = "Play excerpt";
}
async function choose(clip) {
  stopAudition(); state.selected = clip?.id || null;
  $("#cutError").textContent = "";
  renderUi(); persist(false);
  if (!clip || state.waves.has(clip.source)) return;
  const uid = clip.source;
  $("#waveStatus").textContent = "Loading waveform…";
  try {
    const wave = await api("/waveform/" + encodeURIComponent(uid));
    state.waves.set(uid, wave); state.waveErrors.delete(uid);
  } catch (e) { state.waveErrors.set(uid, e.message); }
  if (selected()?.source === uid) drawWaveforms();
}
function renderLibrary() {
  $("#sourceCount").textContent = `${state.files.length} tracks`;
  $("#libraryEmpty").hidden = state.files.length > 0;
  $("#queueAll").textContent = state.files.length && state.files.every(f => state.clips.some(c => c.source === f.id)) ? "All tracks queued ✓" : "Auto-queue all";
  const list = $("#uploadList"); list.replaceChildren();
  for (const file of state.files) {
    const li = node("li", "library-track"); palette(li, file);
    li.classList.toggle("selected", selected()?.source === file.id);
    const select = button("", `Select ${title(file)}`, () => choose(state.clips.find(c => c.source === file.id) || draft(file)));
    select.className = "track-select"; select.title = [title(file), file.artist, file.name].filter(Boolean).join(" · ");
    select.setAttribute("aria-pressed", String(selected()?.source === file.id));
    const art = node("span", "cover"); cover(art, file);
    const text = node("span", "track-text"); text.append(node("b", "", title(file)),
      node("small", "", [file.artist, state.clips.some(c => c.source === file.id) ? "Queued" : time(file.duration_s, 0)].filter(Boolean).join(" · ")));
    select.append(art, text);
    const remove = button("×", `Remove source ${title(file)}`, async () => {
      if (state.busy) return;
      setBusy(true); stopAudition();
      try {
        await saveNow(); await post("/remove", { id: file.id });
        state.files = state.files.filter(f => f.id !== file.id);
        state.clips = state.clips.filter(c => c.source !== file.id);
        state.drafts.delete(file.id); state.waves.delete(file.id);
        if (!selected()) state.selected = state.clips[0]?.id || (state.files[0] ? draft(state.files[0]).id : null);
        persist(); await choose(selected());
      } catch (e) { setStatus(e.message, "error"); }
      finally { renderUi(); setBusy(false); }
    });
    remove.className = "remove-source"; li.append(select, remove); list.append(li);
  }
}
function renderQueue() {
  const list = $("#clipList"), mix = timing(); list.replaceChildren();
  $("#clipsEmpty").hidden = state.clips.length > 0;
  $("#queueCount").textContent = `${state.clips.length} excerpts`;
  $("#mixLength").textContent = mix ? time(mix.duration) : "Needs a cut";
  $("#transitionCount").textContent = `${Math.max(0, state.clips.length - 1)} transitions${mix?.overlaps.some(n => n + .0001 < settings().crossfade_s) ? " · capped for short clips" : ""}`;
  state.clips.forEach((clip, index) => {
    const file = source(clip), cut = range(clip), li = node("li", "queue-clip");
    palette(li, file); li.draggable = !state.busy; li.dataset.id = clip.id;
    li.classList.toggle("selected", state.selected === clip.id);
    const select = button(`${index + 1}. ${title(file)}`, `Edit queued ${title(file)}`, () => choose(clip));
    select.className = "queue-select"; select.title = title(file);
    const meta = node("div", "queue-meta", cut ? `${time(cut.start)}–${time(cut.end)} · ${cut.length.toFixed(1)}s` : "Choose a passage or set in/out");
    const actions = node("div", "queue-actions");
    actions.append(node("span", "join-label", index < state.clips.length - 1 ? `${(mix?.overlaps[index] ?? 0).toFixed(1)}s overlap` : "End"));
    const up = button("↑", `Move ${title(file)} up`, () => moveClip(clip.id, state.clips[index - 1]?.id));
    up.dataset.edge = String(index === 0);
    const down = button("↓", `Move ${title(file)} down`, () => moveClip(clip.id, state.clips[index + 2]?.id || null));
    down.dataset.edge = String(index === state.clips.length - 1);
    const remove = button("×", `Remove queued ${title(file)}`, () => {
      if (state.busy) return;
      state.drafts.set(clip.source, clip);
      state.clips = state.clips.filter(c => c.id !== clip.id);
      renderUi(); persist();
    });
    actions.append(up, down, remove); li.append(select, meta, actions); list.append(li);
    li.addEventListener("dragstart", e => {
      if (state.busy) { e.preventDefault(); return; }
      draggedId = clip.id; e.dataTransfer.setData("text/plain", clip.id); li.classList.add("dragging");
    });
    li.addEventListener("dragend", () => { draggedId = null; li.classList.remove("dragging"); });
    li.addEventListener("dragover", e => { if (draggedId && !state.busy) e.preventDefault(); });
    li.addEventListener("drop", e => {
      e.preventDefault(); e.stopPropagation();
      if (!draggedId || state.busy) return;
      const box = li.getBoundingClientRect(), after = e.clientX > box.left + box.width / 2;
      moveClip(draggedId, after ? state.clips[index + 1]?.id || null : clip.id);
      draggedId = null;
    });
  });
}
function moveClip(id, before) {
  if (state.busy) return;
  stopAudition(); state.clips = core.move(state.clips, id, before);
  renderUi(); persist();
}
function renderEditor() {
  const clip = selected(), file = source(clip), cut = clip ? range(clip) : null;
  palette($(".editor"), file); cover($("#selectedArt"), file);
  $("#trackTitle").textContent = title(file);
  $("#trackArtist").textContent = [file?.artist, file?.album].filter(Boolean).join(" · ");
  $("#sourcePlayer").hidden = !file;
  $("#sourceInfo").textContent = file ? `${time(file.duration_s, 0)} / ${clip.locked ? "MANUAL CUT" : "AUTOMATIC CUT"}` : "NO TRACK SELECTED";
  if (file?.id !== sourceId) {
    stopAudition(); sourceId = file?.id || null;
    if (sourceId) $("#sourcePlayer").src = url("source", sourceId);
    else { $("#sourcePlayer").removeAttribute("src"); $("#sourcePlayer").load(); }
  }
  const start = cut?.start ?? 0, end = cut?.end ?? Math.min(file?.duration_s || 16, settings().before_s);
  $("#start").value = start; $("#end").value = end;
  $("#excerptLength").value = Number((end - start).toFixed(6));
  $("#excerptLength").min = Math.min(.05, file?.duration_s || .05);
  $("#excerptLength").max = file?.duration_s || 1200;
  $("#start").max = file?.duration_s || 1200; $("#end").max = file?.duration_s || 1200;
  $("#lengthSlider").min = Math.min(.05, file?.duration_s || .05);
  $("#lengthSlider").max = file?.duration_s || 120;
  $("#lengthSlider").value = end - start;
  $("#startSlider").max = Math.max(0, (file?.duration_s || 0) - (end - start));
  $("#startSlider").value = start;
  for (const [selector, key] of [["#fadeIn", "fade_in"], ["#fadeOut", "fade_out"], ["#gain", "gain_db"]])
    $(selector).value = clip?.[key] ?? 0;
  document.querySelectorAll("[data-intent]").forEach(b =>
    b.setAttribute("aria-pressed", String(!!clip && !clip.locked && b.dataset.intent === (clip.intent || "balanced"))));
  $("#addBtn").textContent = clip && state.clips.includes(clip) ? "In queue · edits update automatically" : "Add to queue";
  $("#analysisReason").textContent = clip?.analysis_error || clip?.analysis_warning ||
    (clip?.locked ? "Manual selection" : clip?.reason || (cut ? "Suggested musical passage" : "Choose an intent to find a passage, or set a manual cut."));
  drawWaveforms();
}
function svgNode(tag, attrs) {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
  return el;
}
function drawWaveforms() {
  const clip = selected(), file = source(clip), data = state.waves.get(file?.id), cut = clip ? range(clip) : null;
  $("#rangeLabel").textContent = cut ? `${time(cut.start, 2)} → ${time(cut.end, 2)}` : "— → —";
  $("#durationLabel").textContent = cut ? `${cut.length.toFixed(2)} SEC KEPT` : "NO CUT SELECTED";
  $("#waveStatus").textContent = !file ? "Your waveform will appear here." : state.waveErrors.get(file.id) ? "Waveform unavailable: " + state.waveErrors.get(file.id) : data ? "" : "Loading waveform…";
  const mix = timing(), index = state.clips.indexOf(clip);
  const left = index > 0 ? mix?.overlaps[index - 1] || 0 : 0;
  const right = index >= 0 && index < state.clips.length - 1 ? mix?.overlaps[index] || 0 : 0;
  $("#overlapHint").textContent = index < 0 ? "Add to queue to preview overlaps" : `Overlap: ${left.toFixed(1)}s in / ${right.toFixed(1)}s out`;
  for (const [selector, tickSelector, zoom] of [["#overview", "#overviewTicks", false], ["#waveform", "#zoomTicks", true]]) {
    const svg = $(selector), width = Math.max(1, svg.clientWidth), height = svg.clientHeight;
    svg.setAttribute("viewBox", `0 0 ${width} ${height}`); svg.replaceChildren();
    const duration = file?.duration_s || 0, context = cut ? Math.max(2, Math.min(16, cut.length)) : 0;
    const from = zoom && cut ? Math.max(0, cut.start - context) : 0;
    const to = zoom && cut ? Math.min(duration, cut.end + context) : duration;
    const span = to - from, x = t => span ? (t - from) / span * width : 0;
    svg.setAttribute("aria-label", `${zoom ? "Excerpt" : "Full track"} waveform${cut ? `, keeping ${time(cut.start, 2)} to ${time(cut.end, 2)}` : ", no cut selected"}`);
    if (data && span > 0) {
      const count = Math.max(1, Math.floor(width / 4)), peakMax = Math.max(.001, ...data.peaks);
      for (let i = 0; i < count; i++) {
        const a = from + span * i / count, b = from + span * (i + 1) / count;
        const first = Math.floor(a / duration * data.peaks.length);
        const last = Math.max(first + 1, Math.ceil(b / duration * data.peaks.length));
        let peak = 0; for (let j = first; j < Math.min(last, data.peaks.length); j++) peak = Math.max(peak, data.peaks[j]);
        const h = peak / peakMax * (height - 12), kept = cut && b > cut.start && a < cut.end;
        svg.append(svgNode("rect", { x: i * width / count, y: (height - h) / 2,
          width: Math.max(1, width / count - 1.5), height: h,
          fill: "var(--track)", opacity: kept ? .9 : .22 }));
      }
    }
    if (cut && span > 0) {
      svg.append(svgNode("rect", { x: x(cut.start), y: 0, width: x(cut.end) - x(cut.start),
        height, fill: "var(--track)", opacity: .13 }));
      for (const t of [cut.start, cut.end]) svg.append(svgNode("line", {
        x1: x(t), x2: x(t), y1: 0, y2: height, stroke: "var(--track)", "stroke-width": 2 }));
      if (zoom) {
        const defs = svgNode("defs", {}), pattern = svgNode("pattern", {
          id: "fadePattern", width: 6, height: 6, patternUnits: "userSpaceOnUse", patternTransform: "rotate(35)" });
        pattern.append(svgNode("line", { x1: 0, x2: 0, y1: 0, y2: 6, stroke: "var(--track)", "stroke-width": 2 }));
        defs.append(pattern); svg.append(defs);
        for (const [a, b] of [[cut.start, cut.start + left], [cut.end - right, cut.end]])
          if (b > a) svg.append(svgNode("rect", { x: x(a), y: 0, width: x(b) - x(a), height, fill: "url(#fadePattern)" }));
      }
    }
    const ticks = $(tickSelector); ticks.replaceChildren();
    if (duration) for (let i = 0; i < 5; i++) ticks.append(node("span", "", time(from + span * i / 4, 0)));
  }
}
function renderUi() { renderLibrary(); renderQueue(); renderEditor(); updateDisabled(); }

async function analyze(clip, intent = "balanced", duration = settings().before_s, alternate = false) {
  const info = await post("/analysis", { id: clip.source, duration_s: Math.max(.5, Math.min(120, duration)), intent });
  if (!info.highlight) throw new Error(info.warnings?.join(" ") || "No reliable passage found. Set a manual start and end.");
  const old = range(clip);
  const candidates = info.candidates || [];
  const next = alternate ? candidates.find(c => !old || Math.abs(c.start_s - old.start) > .1) : null;
  // Only replace a manual cut after this explicitly requested analysis succeeds.
  clip.start = clip.end = null; clip.locked = false;
  core.applyAnalysis(clip, { ...info, highlight: next || info.highlight });
  clip.intent = intent; clip.reason = (next || candidates[0])?.reasons?.join(" · ") || "";
}
async function analyzeMissing(clips) {
  const errors = [];
  if (settings().detect === "off") return errors;
  for (const [i, clip] of clips.entries()) {
    if (range(clip)) continue;
    setStatus(`Finding passages… ${i + 1} / ${clips.length}`);
    try { await analyze(clip); }
    catch (e) { clip.analysis_error = e.message; errors.push(`${clip.name}: ${e.message}`); }
  }
  return errors;
}
async function suggest(intent, alternate = false) {
  if (state.busy || !selected() || !validInputs()) return;
  const clip = selected(), duration = Number($("#excerptLength").value);
  stopAudition(); setBusy(true); setStatus("Finding a musical passage…");
  try {
    await analyze(clip, intent, duration, alternate);
    $("#detect").value = "highlight"; $("#cutError").textContent = "";
    renderUi(); persist(); setStatus("Passage selected. The waveform shows the cut used for rendering.");
  } catch (e) { setStatus(e.message, "error"); }
  finally { setBusy(false); }
}
document.querySelectorAll("[data-intent]").forEach(b =>
  b.addEventListener("click", () => suggest(b.dataset.intent)));
$("#suggestBtn").addEventListener("click", () => suggest(selected()?.intent || "balanced", true));
function editCut(kind, input) {
  const clip = selected(), file = source(clip); if (!clip || state.busy) return;
  const old = range(clip) || { start: 0, end: Math.min(file.duration_s, settings().before_s) };
  let start = old.start, end = old.end;
  const value = Number(input.value);
  if (input.value === "" || !Number.isFinite(value)) { $("#cutError").textContent = "Enter a valid number."; return; }
  if (kind === "start") start = value;
  if (kind === "end") end = value;
  if (kind === "length") end = start + value;
  if (kind === "slide") { start = value; end = start + old.end - old.start; }
  if (start < 0 || end <= start || end > file.duration_s + .000001) {
    $("#cutError").textContent = "Keep start before end, within the track."; return;
  }
  stopAudition(); clip.start = start; clip.end = Math.min(end, file.duration_s); clip.locked = true;
  clip.analysis_error = null; clip.analysis_warning = ""; $("#cutError").textContent = "";
  renderUi(); persist();
}
for (const [selector, kind, event] of [["#start", "start", "input"], ["#end", "end", "input"],
  ["#excerptLength", "length", "input"], ["#startSlider", "slide", "input"], ["#lengthSlider", "length", "input"]])
  $(selector).addEventListener(event, e => editCut(kind, e.target));
$("#wholeBtn").addEventListener("click", () => {
  const clip = selected(); if (!clip || state.busy) return;
  clip.start = 0; clip.end = source(clip).duration_s; clip.locked = true;
  clip.analysis_error = null; clip.analysis_warning = ""; $("#cutError").textContent = "";
  stopAudition(); renderUi(); persist();
});
for (const [selector, key] of [["#fadeIn", "fade_in"], ["#fadeOut", "fade_out"], ["#gain", "gain_db"]])
  $(selector).addEventListener("input", e => {
    if (!state.busy && selected() && e.target.checkValidity()) {
      selected()[key] = Number(e.target.value); persist();
    }
  });
$("#addBtn").addEventListener("click", async () => {
  const clip = selected(); if (state.busy || !clip || state.clips.includes(clip) || !validInputs()) return;
  if (state.clips.length >= 100) { setStatus("The queue supports up to 100 excerpts.", "error"); return; }
  state.clips.push(clip); setBusy(true);
  const errors = await analyzeMissing([clip]); renderUi(); persist(); setBusy(false);
  setStatus(errors.join(" | ") || "Added to queue.", errors.length ? "error" : "");
});
$("#queueAll").addEventListener("click", async () => {
  if (state.busy || !validInputs()) return;
  state.clips = core.queueMissing(state.clips, state.files, draft);
  setBusy(true); renderUi();
  const errors = await analyzeMissing(state.clips);
  renderUi(); persist(); setBusy(false);
  setStatus(errors.join(" | ") || "All missing tracks added in library order.", errors.length ? "error" : "");
});
$("#uploadBtn").addEventListener("click", async () => {
  if (state.busy || !$("#files").files.length || !validInputs()) return;
  setBusy(true); setStatus("Importing audio and artwork…");
  try {
    const body = new FormData();
    for (const file of $("#files").files) body.append("files", file, file.name);
    const response = await api("/upload", { method: "POST", body }), added = [], errors = [];
    for (const file of response.uploads) {
      if (file.error) { errors.push(`${file.name}: ${file.error}`); continue; }
      state.files.push(file); const clip = draft(file); added.push(clip);
      if (state.clips.length < 100) state.clips.push(clip);
    }
    $("#files").value = "";
    if (!selected() && added.length) state.selected = added[0].id;
    renderUi(); persist(); await choose(selected());
    errors.push(...await analyzeMissing(added));
    renderUi(); persist();
    setStatus(errors.join(" | ") || `Imported ${added.length} tracks.`, errors.length ? "error" : "");
  } catch (e) { setStatus("Import failed: " + e.message, "error"); }
  finally { setBusy(false); }
});
function updateMix() { renderQueue(); drawWaveforms(); updateDisabled(); persist(); }
$("#crossfade").addEventListener("input", e => {
  if (!e.target.checkValidity()) return;
  $("#crossfadeSlider").value = e.target.value; updateMix();
});
$("#crossfadeSlider").addEventListener("input", e => { $("#crossfade").value = e.target.value; updateMix(); });
for (const selector of ["#normalize", "#targetLufs", "#beforeS", "#mixName"])
  $(selector).addEventListener("change", () => { if (validInputs()) persist(); });
$("#detect").addEventListener("change", async () => {
  if (state.busy) return;
  setBusy(true); const errors = await analyzeMissing(state.clips);
  renderUi(); persist(); setBusy(false); if (errors.length) setStatus(errors.join(" | "), "error");
});
$("#previewBtn").addEventListener("click", async () => {
  const cut = selected() && range(selected()), player = $("#sourcePlayer");
  if (!cut || state.busy) return;
  if (auditionEnd != null && !player.paused) { stopAudition(); return; }
  try {
    player.currentTime = cut.start; auditionEnd = cut.end; await player.play();
    $("#previewBtn").textContent = "Stop excerpt";
  } catch { stopAudition(); setStatus("This browser cannot preview the source format. Rendering to WAV still works.", "error"); }
});
$("#sourcePlayer").addEventListener("timeupdate", () => {
  if (auditionEnd != null && $("#sourcePlayer").currentTime >= auditionEnd) stopAudition();
});
$("#sourcePlayer").addEventListener("pause", () => { auditionEnd = null; $("#previewBtn").textContent = "Play excerpt"; });
$("#renderBtn").addEventListener("click", async () => {
  if (state.busy || !state.clips.length || !validInputs()) return;
  stopAudition(); setBusy(true); setStatus("Rendering selected cuts…");
  try {
    const s = settings(); state.clips.forEach(c => core.range(c, s.detect));
    await saveNow();
    const meta = await post("/render", { name: $("#mixName").value || "My Mix", ...s,
      clips: state.clips.map(c => core.decision(c, s.detect)) });
    $("#player").src = $("#download").href = url("audio", meta.file);
    $("#download").download = ($("#mixName").value || "My Mix") + ".wav";
    $("#resultCard").hidden = false;
    $("#renderDetails").textContent = `${time(meta.duration_s)} · ${meta.warnings.join(" ")}`;
    setStatus(`Rendered ${meta.duration_s.toFixed(2)} seconds.`, "ok");
  } catch (e) { setStatus("Render failed: " + e.message, "error"); }
  finally { setBusy(false); }
});
new ResizeObserver(drawWaveforms).observe($(".editor"));
async function init() {
  setBusy(true);
  try {
    const health = await api("/api/health"); state.analysisVersion = health.analysis_version;
    $("#files").accept = health.import_extensions.join(",");
    const remote = await api("/project");
    let local;
    try { local = JSON.parse(localStorage.getItem("mm_project_v3") || localStorage.getItem("mm_project_v2")); } catch {}
    const project = local?.session === state.session ? local : remote.project;
    state.files = remote.uploads;
    const s = { ...defaults, ...project?.settings };
    for (const [selector, key] of [["#detect", "detect"], ["#beforeS", "before_s"],
      ["#crossfade", "crossfade_s"], ["#targetLufs", "target_lufs"]]) $(selector).value = s[key];
    $("#crossfadeSlider").value = s.crossfade_s; $("#normalize").checked = s.normalize;
    $("#mixName").value = project?.name || "My Mix";
    const hydrate = c => ({ ...c, name: title(state.files.find(f => f.id === c.source)),
      duration_s: state.files.find(f => f.id === c.source).duration_s,
      intent: project?.ui?.intents?.[c.id] || c.intent || "balanced" });
    state.clips = (project?.clips || []).filter(c => source(c)).map(hydrate);
    for (const c of project?.ui?.drafts || []) if (source(c)) state.drafts.set(c.source, hydrate(c));
    // Queued objects take precedence so editing the library edits the actual queue.
    for (const clip of state.clips) state.drafts.set(clip.source, clip);
    if (!project) state.clips = core.queueMissing(state.clips, state.files, draft);
    state.selected = project?.ui?.selected;
    if (!selected()) state.selected = state.clips[0]?.id || (state.files[0] ? draft(state.files[0]).id : null);
    renderUi(); await choose(selected());
    const errors = await analyzeMissing(state.clips);
    renderUi(); persist(false);
    setStatus(errors.join(" | ") || (state.files.length ? "Project restored." : "Ready to import."), errors.length ? "error" : "");
  } catch (e) { setStatus("Could not restore project: " + e.message, "error"); }
  finally { setBusy(false); }
}
init();
