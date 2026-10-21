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
let listDrag = null, suppressClickUntil = 0, renderedMaster = null, waveDrag = null, waveFrame = null;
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
    clips: state.clips.map(core.serializable), library_order: state.files.map(f => f.id), settings: settings() };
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
  const index = [...(file?.id || "")].reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 0);
  const [light, dark] = colors[index % colors.length];
  el.style.setProperty("--track", `light-dark(${light},${dark})`);
  el.style.setProperty("--art", dark);
}
function cover(el, file) {
  palette(el, file); el.replaceChildren();
  if (file?.artwork) {
    const image = document.createElement("img");
    image.alt = ""; image.draggable = false; image.loading = "lazy"; image.src = url("artwork", file.id);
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
  document.querySelectorAll(".library-track,.queue-clip").forEach(el => { el.draggable = false; });
  document.querySelectorAll(".cut-handle").forEach(el => {
    el.setAttribute("tabindex", state.busy ? -1 : 0);
    el.setAttribute("aria-disabled", String(state.busy));
  });
  document.querySelectorAll("button,input,select").forEach(el => {
    el.disabled = state.busy || el.dataset.edge === "true";
  });
  $("#uploadBtn").disabled = state.busy || !$("#files").files.length;
  $("#download").disabled = state.busy || !renderedMaster;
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
  for (const [index, file] of state.files.entries()) {
    const li = node("li", "library-track"); li.dataset.id=file.id; palette(li, file);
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
    remove.className = "remove-source";
    const actions = node("div", "library-actions");
    const up = button("↑", `Move library ${title(file)} up`, () => moveLibrary(file.id, state.files[index-1]?.id));
    up.dataset.edge = String(index === 0);
    const down = button("↓", `Move library ${title(file)} down`, () => moveLibrary(file.id, state.files[index+2]?.id || null));
    down.dataset.edge = String(index === state.files.length-1);
    const places = state.clips.flatMap((c,i) => c.source === file.id ? [i+1] : []);
    actions.append(reorderGrip(),node("span","",places.length ? `Queue ${places.join(", ")}` : "Not queued"),up,down);
    li.append(select, remove, actions); list.append(li);
    enableReorder(li, "library", file.id, index);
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
    palette(li, file); li.dataset.id = clip.id;
    li.classList.toggle("selected", state.selected === clip.id);
    const select = button(`${index + 1}. ${title(file)}`, `Edit queued ${title(file)}`, () => choose(clip));
    select.className = "queue-select"; select.title = title(file);
    const meta = node("div", "queue-meta", cut ? `${time(cut.start)}–${time(cut.end)} · ${cut.length.toFixed(1)}s` : "Choose a passage or set in/out");
    const actions = node("div", "queue-actions");
    actions.append(reorderGrip(),node("span", "join-label", index < state.clips.length - 1 ? `${(mix?.overlaps[index] ?? 0).toFixed(1)}s overlap` : "End"));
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
    enableReorder(li, "queue", clip.id, index);
  });
}
function clearDropHints() {
  document.querySelectorAll(".drop-before,.drop-after").forEach(el => el.classList.remove("drop-before","drop-after"));
}
function dropAfter(li, event, kind) {
  const box = li.getBoundingClientRect();
  const singleColumn = kind === "library" || getComputedStyle(li.parentElement).gridTemplateColumns.split(" ").length === 1;
  return singleColumn ? event.clientY > box.top + box.height/2 : event.clientX > box.left + box.width/2;
}
function reorderGrip() {
  const grip=node("span","reorder-grip","⠿"); grip.title="Drag to reorder; use the arrow buttons for keyboard control";
  grip.setAttribute("aria-hidden","true"); return grip;
}
function enableReorder(li, kind, id, index) {
  li.draggable=false;
  li.addEventListener("dragstart",e => e.preventDefault());
  li.addEventListener("pointerdown",e => {
    if (state.busy || e.button !== 0 || listDrag || waveDrag) return;
    const grip=e.target.closest(".reorder-grip");
    if (e.pointerType !== "mouse" && !grip) return;
    if (!grip && e.target.closest("button:not(.track-select):not(.queue-select),input,select")) return;
    listDrag={li,kind,id,index,pointerId:e.pointerId,startX:e.clientX,startY:e.clientY,active:false,target:null};
  });
}
function cancelListDrag() {
  if (!listDrag) return;
  const drag=listDrag; listDrag=null;
  if (drag.li.hasPointerCapture(drag.pointerId)) drag.li.releasePointerCapture(drag.pointerId);
  drag.li.classList.remove("dragging"); clearDropHints();
}
document.addEventListener("pointermove",e => {
  const drag=listDrag; if (!drag || e.pointerId !== drag.pointerId) return;
  if (!drag.active && Math.hypot(e.clientX-drag.startX,e.clientY-drag.startY) < 6) return;
  if (!drag.active) { drag.active=true; stopAudition(); drag.li.setPointerCapture(e.pointerId); drag.li.classList.add("dragging"); }
  e.preventDefault(); clearDropHints();
  const selector=drag.kind === "library" ? ".library-track" : ".queue-clip";
  const target=document.elementFromPoint(e.clientX,e.clientY)?.closest(selector);
  drag.target=target; drag.after=target ? dropAfter(target,e,drag.kind) : false;
  if (target && target !== drag.li) target.classList.add(drag.after ? "drop-after" : "drop-before");
}, {passive:false});
document.addEventListener("pointerup",e => {
  const drag=listDrag; if (!drag || e.pointerId !== drag.pointerId) return;
  const items=drag.kind === "library" ? state.files : state.clips;
  const targetIndex=items.findIndex(item => item.id === drag.target?.dataset.id);
  const before=drag.after ? items[targetIndex+1]?.id || null : drag.target?.dataset.id;
  cancelListDrag();
  if (drag.active) suppressClickUntil=performance.now()+250;
  if (!drag.active || !drag.target || drag.target === drag.li) return;
  if (drag.kind === "library") moveLibrary(drag.id,before); else moveClip(drag.id,before);
});
document.addEventListener("pointercancel",cancelListDrag);
document.addEventListener("click",e => {
  if (performance.now() < suppressClickUntil && e.target.closest("#uploadList,#clipList")) { e.preventDefault(); e.stopPropagation(); }
},true);
window.addEventListener("blur",cancelListDrag);
function moveLibrary(id, before) {
  if (state.busy) return;
  stopAudition();
  const result = core.moveSource(state.files,state.clips,id,before);
  state.files=result.files; state.clips=result.clips;
  renderUi(); persist(); setStatus("Track Library and Mix Queue order updated.");
}
function moveClip(id, before) {
  if (state.busy) return;
  stopAudition(); state.clips = core.move(state.clips, id, before);
  state.files = core.libraryOrder(state.files,state.clips);
  renderUi(); persist(); setStatus("Mix Queue and Track Library order updated.");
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
  $("#overlapHint").textContent = index < 0 ? "Add to queue to preview overlaps" : `Striped overlap: ${left.toFixed(1)}s in / ${right.toFixed(1)}s out`;
  for (const [selector, tickSelector, zoom] of [["#overview", "#overviewTicks", false], ["#waveform", "#zoomTicks", true]]) {
    const svg = $(selector), width = Math.max(1, svg.clientWidth), height = svg.clientHeight;
    svg.setAttribute("viewBox", `0 0 ${width} ${height}`); svg.replaceChildren();
    const duration = file?.duration_s || 0, context = cut ? Math.max(2, Math.min(16, cut.length * .35)) : 0;
    const from = waveDrag?.svg === svg ? waveDrag.from : zoom && cut ? Math.max(0, cut.start - context) : 0;
    const to = waveDrag?.svg === svg ? waveDrag.to : zoom && cut ? Math.min(duration, cut.end + context) : duration;
    const span = to - from, x = t => span ? (t - from) / span * width : 0;
    svg.dataset.from = from; svg.dataset.to = to; svg.dataset.width = width;
    svg.setAttribute("aria-label", `${zoom ? "Snippet detail" : "Full track"} waveform${cut ? `, keeping ${time(cut.start, 2)} to ${time(cut.end, 2)}` : ", no cut selected"}`);
    const defs = svgNode("defs", {}); svg.append(defs);
    // Thin reference lines make quiet sections and the center line easier to read.
    for (const ratio of [.25, .5, .75]) svg.append(svgNode("line", {x1: 0, x2: width,
      y1: height * ratio, y2: height * ratio, stroke: "var(--line)", opacity: .25}));
    if (data && span > 0) {
      const count = Math.max(2, Math.ceil(width)), peakMax = Math.max(.001, ...data.peaks);
      const outer = [], inner = [];
      for (let i = 0; i < count; i++) {
        const a = from + span * i / count, b = from + span * (i + 1) / count;
        const first = Math.min(data.peaks.length - 1, Math.floor(a / duration * data.peaks.length));
        const last = Math.min(data.peaks.length, Math.max(first + 1, Math.ceil(b / duration * data.peaks.length)));
        let peak = 0, energy = 0;
        for (let j = first; j < last; j++) {
          peak = Math.max(peak, data.peaks[j]); energy += (data.rms?.[j] ?? data.peaks[j] * .65) ** 2;
        }
        const xx = i * width / (count - 1), scale = (height - 20) / (2 * peakMax);
        outer.push([xx, peak * scale]); inner.push([xx, Math.sqrt(energy / (last - first)) * scale]);

      }
      const envelope = points => "M" + points.map(([xx, h]) => `${xx.toFixed(2)},${(height/2-h).toFixed(2)}`).join(" L") +
        " L" + [...points].reverse().map(([xx, h]) => `${xx.toFixed(2)},${(height/2+h).toFixed(2)}`).join(" L") + " Z";
      svg.append(svgNode("path", {d: envelope(outer), fill: "var(--track)", "fill-opacity": .24,
        stroke: "var(--track)", "stroke-width": .65, "stroke-opacity": .8}));
      svg.append(svgNode("path", {d: envelope(inner), fill: "var(--track)"}));
    }
    if (cut && span > 0) {
      for (const [a,b] of [[from,cut.start],[cut.end,to]]) if (b > a)
        svg.append(svgNode("rect", {x:x(a), y:0, width:x(b)-x(a), height, fill:"var(--wave)", opacity:.58}));
      svg.append(svgNode("rect", {x:x(cut.start), y:1, width:x(cut.end)-x(cut.start), height:height-2,
        class:"cut-body", "data-cut":"move", fill:"var(--track)", "fill-opacity":.06, stroke:"var(--track)", "stroke-width":2}));
      if (zoom) {
        const pattern = svgNode("pattern", {id:"fadePattern", width:6, height:6, patternUnits:"userSpaceOnUse", patternTransform:"rotate(35)"});
        pattern.append(svgNode("line", {x1:0,x2:0,y1:0,y2:6,stroke:"var(--track)","stroke-width":2}));
        defs.append(pattern);
        for (const [a,b] of [[cut.start,cut.start+left],[cut.end-right,cut.end]]) if (b > a)
          svg.append(svgNode("rect", {x:x(a),y:0,width:x(b)-x(a),height,fill:"url(#fadePattern)",opacity:.5}));
        for (const [t,label,anchor] of [[cut.start,"IN","start"],[cut.end,"OUT","end"]]) {
          const text = svgNode("text", {x:x(t)+(anchor === "start" ? 5 : -5), y:13, fill:"var(--text)",
            "font-size":10,"font-weight":700,"text-anchor":anchor}); text.textContent=label; svg.append(text);
        }
      }
    }
    const progress = svgNode("rect", {class:"played-region",x:0,y:0,width:0,height,fill:"var(--accent)",opacity:.15});
    const head = svgNode("g", {class:"playhead",visibility:"hidden"});
    head.append(svgNode("line", {x1:0,x2:0,y1:0,y2:height,stroke:"var(--wave)","stroke-width":5}),
      svgNode("line", {x1:0,x2:0,y1:0,y2:height,stroke:"var(--text)","stroke-width":2}),
      svgNode("path", {d:"M-5,0 L5,0 L0,7 Z",fill:"var(--text)"}));
    progress.setAttribute("pointer-events","none"); svg.append(progress,head);
    if (cut && span > 0) for (const key of ["start","end"]) {
      const handle = svgNode("g", {class:"cut-handle", "data-cut":key, tabindex:state.busy ? -1 : 0,
        role:"slider", "aria-label":`${zoom ? "Snippet" : "Overview"} ${key}`, "aria-orientation":"horizontal",
        "aria-valuemin":key === "start" ? 0 : cut.start+Math.min(.05,duration),
        "aria-valuemax":key === "end" ? duration : cut.end-Math.min(.05,duration),
        "aria-valuenow":cut[key], "aria-valuetext":time(cut[key],2)});
      const xx=x(cut[key]);
      handle.append(svgNode("rect", {x:xx-12,y:0,width:24,height,fill:"transparent"}),
        svgNode("rect", {class:"handle-grip",x:xx-4,y:height*.5-14,width:8,height:28,rx:2,fill:"var(--track)",stroke:"var(--wave)","stroke-width":1}),
        svgNode("line", {x1:xx,x2:xx,y1:height*.5-7,y2:height*.5+7,stroke:"var(--wave)","pointer-events":"none"}));
      svg.append(handle);
    }
    const ticks = $(tickSelector); ticks.replaceChildren();
    if (duration) for (let i=0;i<5;i++) ticks.append(node("span","",time(from+span*i/4,0)));
  }
  drawPlayhead();
}
function applyWaveCut(clip, cut) {
  clip.start=cut.start; clip.end=cut.end; clip.locked=true;
  clip.analysis_error=null; clip.analysis_warning=""; $("#cutError").textContent="";
}
function updateWaveDrag(clientX) {
  const drag=waveDrag; if (!drag) return;
  if (!drag.changed && Math.abs(clientX-drag.clientX) < 3) return;
  drag.changed=true;
  const point=drag.from+(clientX-drag.box.left)/drag.box.width*(drag.to-drag.from);
  applyWaveCut(drag.clip,core.dragRange(drag.original,drag.kind,drag.anchor,point,drag.duration));
  renderEditor(); renderQueue(); updateDisabled();
}
function finishWaveDrag(cancelled=false) {
  const drag=waveDrag; if (!drag) return;
  cancelAnimationFrame(waveFrame); waveFrame=null;
  if (cancelled) Object.assign(drag.clip,drag.saved);
  waveDrag=null;
  if (drag.svg.hasPointerCapture(drag.pointerId)) drag.svg.releasePointerCapture(drag.pointerId);
  drag.svg.classList.remove("wave-dragging");
  renderUi();
  if (drag.changed && !cancelled) {
    persist(); setStatus("Manual snippet updated. Preview and export use this range.");
  }
}
for (const svg of [$("#overview"),$("#waveform")]) {
  svg.addEventListener("pointerdown", e => {
    if (e.button !== 0 || state.busy || waveDrag) return;
    const clip=selected(), file=source(clip); if (!file) return;
    const from=Number(svg.dataset.from),to=Number(svg.dataset.to),box=svg.getBoundingClientRect();
    if (!(to>from) || !box.width) return;
    const original=range(clip) || {start:0,end:Math.min(file.duration_s,settings().before_s)};
    const anchor=from+(e.clientX-box.left)/box.width*(to-from);
    let kind=e.target.closest("[data-cut]")?.dataset.cut;
    if (kind === "start" || kind === "end") kind=Math.abs(anchor-original.start) < Math.abs(anchor-original.end) ? "start" : "end";
    if (!kind) kind=anchor>original.start && anchor<original.end ? "move" : "draw";
    stopAudition(); e.preventDefault();
    waveDrag={svg,clip,kind,from,to,box,anchor,original,saved:{...clip},duration:file.duration_s,
      clientX:e.clientX,latestX:e.clientX,pointerId:e.pointerId,changed:false};
    svg.setPointerCapture(e.pointerId); svg.classList.add("wave-dragging");
  });
  svg.addEventListener("pointermove", e => {
    if (waveDrag?.svg !== svg || e.pointerId !== waveDrag.pointerId) return;
    waveDrag.latestX=e.clientX;
    if (waveFrame == null) waveFrame=requestAnimationFrame(() => {
      waveFrame=null; if (waveDrag) updateWaveDrag(waveDrag.latestX);
    });
  });
  svg.addEventListener("pointerup", e => {
    if (waveDrag?.svg !== svg || e.pointerId !== waveDrag.pointerId) return;
    updateWaveDrag(e.clientX); finishWaveDrag();
  });
  svg.addEventListener("pointercancel", () => { if (waveDrag?.svg === svg) finishWaveDrag(true); });
  svg.addEventListener("lostpointercapture", () => { if (waveDrag?.svg === svg) finishWaveDrag(true); });
  svg.addEventListener("keydown", e => {
    const key=e.target.closest(".cut-handle")?.dataset.cut;
    if (!key || state.busy || !["ArrowLeft","ArrowRight","Home","End"].includes(e.key)) return;
    const clip=selected(), cut=range(clip), duration=source(clip).duration_s;
    e.preventDefault(); stopAudition();
    const step=e.shiftKey ? 1 : e.altKey ? .01 : .1;
    const point=e.key === "Home" ? 0 : e.key === "End" ? duration : cut[key]+(e.key === "ArrowLeft" ? -step : step);
    applyWaveCut(clip,core.dragRange(cut,key,cut[key],point,duration));
    renderUi(); persist(); svg.querySelector(`[data-cut="${key}"]`).focus();
  });
}
window.addEventListener("keydown", e => { if (e.key === "Escape") { if (waveDrag) { e.preventDefault(); finishWaveDrag(true); } cancelListDrag(); } });

let playbackFrame = null;
function drawPlayhead() {
  const player = $("#sourcePlayer"), cut = selected() && range(selected()), position = player.currentTime || 0;
  for (const svg of [$("#overview"),$("#waveform")]) {
    const from = Number(svg.dataset.from), to = Number(svg.dataset.to), width = Number(svg.dataset.width);
    const head = svg.querySelector(".playhead"), progress = svg.querySelector(".played-region");
    if (!head || !(to > from)) continue;
    head.setAttribute("visibility", sourceId && position >= from && position <= to ? "visible" : "hidden");
    head.setAttribute("transform", `translate(${(position-from)/(to-from)*width},0)`);
    const start = cut ? Math.max(from,cut.start) : from;
    const end = Math.max(start,Math.min(position,cut ? cut.end : to,to));
    progress.setAttribute("x", (start-from)/(to-from)*width);
    progress.setAttribute("width", Math.max(0,(end-start)/(to-from)*width));
  }
  $("#playbackPosition").textContent = sourceId ? `${player.paused ? "Paused" : auditionEnd != null ? "Playing snippet" : "Playing source"} · ${time(position,2)}${cut && position >= cut.start && position <= cut.end ? ` · snippet ${time(position-cut.start,2)} / ${time(cut.length,2)}` : ""}` : "Play excerpt to follow the playhead on both waveforms.";
}
function animatePlayback() {
  cancelAnimationFrame(playbackFrame);
  const player = $("#sourcePlayer");
  if (auditionEnd != null && player.currentTime >= auditionEnd) {
    const end = auditionEnd; stopAudition(); player.currentTime = end;
  }
  drawPlayhead();
  if (!player.paused) playbackFrame = requestAnimationFrame(animatePlayback);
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
  state.clips.push(clip); state.clips = core.orderedClips(state.files,state.clips); setBusy(true);
  const errors = await analyzeMissing([clip]); renderUi(); persist(); setBusy(false);
  setStatus(errors.join(" | ") || "Added to queue.", errors.length ? "error" : "");
});
$("#queueAll").addEventListener("click", async () => {
  if (state.busy || !validInputs()) return;
  state.clips = core.queueMissing(state.clips, state.files, draft);
  state.clips = core.orderedClips(state.files,state.clips);
  setBusy(true); renderUi();
  const errors = await analyzeMissing(state.clips);
  renderUi(); persist(); setBusy(false);
  setStatus(errors.join(" | ") || "All missing tracks added in library order.", errors.length ? "error" : "");
});
function updateImportSelection() {
  const files = [...$("#files").files];
  $("#importHint").textContent = files.length ? `${files.length} song${files.length === 1 ? "" : "s"} selected — click Import songs to add them.` : "Browse for songs, then import your selection.";
  $("#importHint").title = files.map(f => f.name).join("\n");
  $(".import-controls").classList.toggle("ready", files.length > 0);
  updateDisabled();
}
$("#browseBtn").addEventListener("click", () => $("#files").click());
$("#files").addEventListener("change", updateImportSelection);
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
    $("#files").value = ""; updateImportSelection();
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
for (const selector of ["#normalize", "#targetLufs", "#beforeS"])
  $(selector).addEventListener("change", () => { if (validInputs()) persist(); });
$("#mixName").addEventListener("input", () => persist(false));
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
  animatePlayback();
});
$("#sourcePlayer").addEventListener("pause", () => { auditionEnd = null; $("#previewBtn").textContent = "Play excerpt"; cancelAnimationFrame(playbackFrame); drawPlayhead(); });
$("#sourcePlayer").addEventListener("play", animatePlayback);
$("#sourcePlayer").addEventListener("seeked", drawPlayhead);
$("#renderBtn").addEventListener("click", async () => {
  if (state.busy || !state.clips.length || !validInputs()) return;
  stopAudition(); setBusy(true); setStatus("Rendering selected cuts…");
  try {
    const s = settings(); state.clips.forEach(c => core.range(c, s.detect));
    await saveNow();
    const meta = await post("/render", { name: $("#mixName").value || "My Mix", ...s,
      clips: state.clips.map(c => core.decision(c, s.detect)) });
    renderedMaster = meta.file;
    $("#player").src = url("audio", meta.file);
    $("#exportHint").textContent = "Choose a name and format, then download your mix. Compressed formats may vary slightly from the WAV preview.";
    $("#resultCard").hidden = false;
    $("#renderDetails").textContent = `${time(meta.duration_s)} · ${meta.warnings.join(" ")}`;
    setStatus(`Rendered ${meta.duration_s.toFixed(2)} seconds.`, "ok");
  } catch (e) { setStatus("Render failed: " + e.message, "error"); }
  finally { setBusy(false); }
});
$("#exportFormat").addEventListener("change", () => {
  $("#download").textContent = "Download " + $("#exportFormat").value.toUpperCase();
});
$("#download").addEventListener("click", async () => {
  if (!renderedMaster || state.busy) return;
  const format = $("#exportFormat").value;
  setBusy(true); setStatus(`Preparing ${format.toUpperCase()} download…`);
  try {
    const result = await post("/export", {file: renderedMaster, format});
    const link = document.createElement("a");
    link.href = url("audio", result.file);
    link.download = ($("#mixName").value.trim() || "My Mix").replace(/[\/\\:*?"<>|]/g, "_") + "." + format;
    document.body.append(link); link.click(); link.remove();
    setStatus(`${format.toUpperCase()} download ready.`, "ok");
  } catch (e) { setStatus("Export failed: " + e.message, "error"); }
  finally { setBusy(false); }
});
new ResizeObserver(drawWaveforms).observe($(".editor"));
async function init() {
  setBusy(true);
  try {
    const health = await api("/api/health"); state.analysisVersion = health.analysis_version;
    $("#files").accept = health.import_extensions.join(",");
    $("#exportFormat").replaceChildren(...(health.export_formats || [{id:"wav",label:"WAV — recommended"}]).map(f => {
      const option = node("option", "", f.label); option.value = f.id; return option;
    }));
    const remote = await api("/project");
    let local;
    try { local = JSON.parse(localStorage.getItem("mm_project_v3") || localStorage.getItem("mm_project_v2")); } catch {}
    const project = local?.session === state.session ? local : remote.project;
    const order = project?.library_order || [];
    state.files = [...order.map(id => remote.uploads.find(f => f.id === id)).filter(Boolean),
      ...remote.uploads.filter(f => !order.includes(f.id))];
    const s = { ...defaults, ...project?.settings };
    for (const [selector, key] of [["#detect", "detect"], ["#beforeS", "before_s"],
      ["#crossfade", "crossfade_s"], ["#targetLufs", "target_lufs"]]) $(selector).value = s[key];
    $("#crossfadeSlider").value = s.crossfade_s; $("#normalize").checked = s.normalize;
    $("#mixName").value = project?.name || "My Mix";
    const hydrate = c => ({ ...c, name: title(state.files.find(f => f.id === c.source)),
      duration_s: state.files.find(f => f.id === c.source).duration_s,
      intent: project?.ui?.intents?.[c.id] || c.intent || "balanced" });
    state.clips = (project?.clips || []).filter(c => source(c)).map(hydrate);
    if (!project?.library_order?.length) state.files = core.libraryOrder(state.files,state.clips);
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
