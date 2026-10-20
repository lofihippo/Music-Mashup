// Existing interface, with stable clip IDs and durable edit decisions.
const $ = (sel) => document.querySelector(sel);
const state = {
  session: localStorage.getItem("mm_session") || "",
  files: [],
  clips: [],
  busy: false,
  revision: 0,
  analysisVersion: null,
};
const core = window.MMState;
const defaults = {
  detect: "highlight",
  before_s: 16,
  after_s: 0,
  crossfade_s: 0.5,
  normalize: true,
  target_lufs: -16,
};
let saveTimer,
  saveChain = Promise.resolve();
const id = () => crypto.randomUUID();

function sessionId() {
  if (!state.session) {
    state.session = id();
    localStorage.setItem("mm_session", state.session);
  }
  return state.session;
}
function setStatus(msg, kind = "") {
  $("#status").textContent = msg;
  $("#status").className = "status " + kind;
}
async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { "X-Session-Id": sessionId(), ...options.headers },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}
const post = (path, body) =>
  api(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
function settings() {
  const numeric = (selector, fallback) =>
    $(selector).value === "" ? fallback : Number($(selector).value);
  return {
    detect: $("#detect").value,
    before_s: numeric("#beforeS", 16),
    after_s: numeric("#afterS", 0),
    crossfade_s: numeric("#crossfade", 0.5),
    normalize: $("#normalize").checked,
    target_lufs: numeric("#targetLufs", -16),
  };
}
function restoreSettings(values) {
  const s = { ...defaults, ...values };
  for (const [selector, key] of [
    ["#detect", "detect"],
    ["#beforeS", "before_s"],
    ["#afterS", "after_s"],
    ["#crossfade", "crossfade_s"],
    ["#targetLufs", "target_lufs"],
  ])
    $(selector).value = s[key];
  $("#normalize").checked = s.normalize;
}
function snapshot() {
  return {
    name: "My Mix",
    clips: state.clips.map(core.serializable),
    settings: settings(),
  };
}
function persist() {
  state.revision++;
  const local = { ...snapshot(), files: state.files, session: state.session };
  try {
    localStorage.setItem("mm_project_v2", JSON.stringify(local));
  } catch (e) {
    setStatus("Local save failed: " + e.message, "error");
  }
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => saveNow().catch(() => {}), 300);
}
function saveNow() {
  clearTimeout(saveTimer);
  const project = snapshot();
  // A focused numeric field may not emit change before Render disables it.
  // Keep the reload snapshot identical to the project being sent to disk.
  try {
    localStorage.setItem(
      "mm_project_v2",
      JSON.stringify({
        ...project,
        files: state.files,
        session: state.session,
      }),
    );
  } catch (e) {
    setStatus("Local save failed: " + e.message, "error");
  }
  // Serialize saves so a slow older request cannot overwrite a newer edit.
  saveChain = saveChain.catch(() => {}).then(() => post("/project", project));
  return saveChain.catch((e) => {
    setStatus("Project save failed: " + e.message, "error");
    throw e;
  });
}
function setBusy(value) {
  state.busy = value;
  $("#uploadBtn").disabled = value;
  $("#renderBtn").disabled = value;
  for (const el of document.querySelectorAll(
    "#clipList input,#clipList button,#uploadList button,#detect,#beforeS,#afterS,#crossfade,#normalize,#targetLufs",
  ))
    el.disabled = value || el.dataset.edge === "true";
}

$("#uploadBtn").addEventListener("click", async () => {
  if (state.busy || !$("#files").files.length) return;
  setBusy(true);
  setStatus("Uploading and checking audio…");
  try {
    const body = new FormData();
    for (const f of $("#files").files) body.append("files", f, f.name);
    const result = await api("/upload", { method: "POST", body });
    state.session = result.session;
    localStorage.setItem("mm_session", state.session);
    const errors = [];
    for (const item of result.uploads) {
      if (item.error) {
        errors.push(`${item.name}: ${item.error}`);
        continue;
      }
      state.files.push(item);
      state.clips.push({
        id: id(),
        source: item.id,
        name: item.name,
        start: null,
        end: null,
        fade_in: 0,
        fade_out: 0,
        gain_db: 0,
        detected_start: null,
        detected_end: null,
        locked: false,
        duration_s: item.duration_s,
      });
    }
    renderUi();
    await analyzeAll();
    persist();
    if (errors.length) setStatus(errors.join(" | "), "error");
  } catch (e) {
    setStatus("Upload error: " + e.message, "error");
  } finally {
    setBusy(false);
  }
});

async function analyzeAll() {
  const s = settings(),
    cache = new Map(),
    errors = [];
  if (s.detect === "off") {
    renderUi();
    return;
  }
  setStatus("Analyzing passages…");
  for (const c of state.clips) {
    // Committed automatic decisions survive restart/reload; manual edits are never replaced.
    if (
      c.locked ||
      c.start != null ||
      c.end != null ||
      (c.detected_start != null && c.analysis_version === state.analysisVersion)
    )
      continue;
    try {
      if (!cache.has(c.source))
        cache.set(
          c.source,
          await post("/analysis", {
            id: c.source,
            before_s: s.before_s,
            after_s: s.after_s,
          }),
        );
      const info = cache.get(c.source);
      core.applyAnalysis(c, info);
      const f = state.files.find((f) => f.id === c.source);
      if (f) {
        f.duration_s = info.duration_s;
        f.bpm = info.bpm;
      }
      if (!info.highlight) errors.push(`${c.name}: ${info.warnings.join(" ")}`);
    } catch (e) {
      c.analysis_error = e.message;
      errors.push(`${c.name}: ${e.message}`);
    }
  }
  renderUi();
  setStatus(
    errors.length
      ? errors.join(" | ")
      : "Analysis complete. Proposed cuts are shown in the existing Start/End fields.",
    errors.length ? "error" : "ok",
  );
}
function renderUi() {
  renderUploads();
  renderClips();
  setBusy(state.busy);
}
function renderUploads() {
  const ul = $("#uploadList");
  ul.replaceChildren();
  for (const f of state.files) {
    const li = document.createElement("li"),
      name = document.createElement("span"),
      meta = document.createElement("span");
    name.textContent = f.name;
    meta.className = "meta";
    meta.textContent = ` · ${(f.duration_s || 0).toFixed(1)}s`;
    const rm = button("×", `Remove source ${f.name}`, async () => {
      if (state.busy) return;
      try {
        await post("/remove", { id: f.id });
        state.files = state.files.filter((x) => x.id !== f.id);
        state.clips = state.clips.filter((c) => c.source !== f.id);
        persist();
        renderUi();
      } catch (e) {
        setStatus(e.message, "error");
      }
    });
    rm.className = "danger";
    li.append(name, meta, rm);
    ul.append(li);
  }
}
function button(text, label, action) {
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = text;
  b.setAttribute("aria-label", label);
  b.addEventListener("click", action);
  return b;
}
function renderClips() {
  const ul = $("#clipList");
  ul.replaceChildren();
  $("#clipsEmpty").hidden = state.clips.length > 0;
  state.clips.forEach((clip, index) => {
    const li = document.createElement("li");
    li.draggable = true;
    li.dataset.id = clip.id;
    const head = document.createElement("div");
    head.className = "clip-head";
    const drag = document.createElement("span");
    drag.className = "drag";
    drag.textContent = "⠿";
    drag.setAttribute("aria-hidden", "true");
    const file = document.createElement("span");
    file.className = "filename";
    file.textContent = clip.name || clip.source;
    const meta = document.createElement("span");
    meta.className = "meta";
    meta.textContent = `${(clip.duration_s || 0).toFixed(1)}s${clip.bpm ? " · " + clip.bpm.toFixed(1) + " BPM" : ""}${clip.locked ? " · Manual" : " · Auto"}`;
    const up = button("↑", `Move ${clip.name} up`, () =>
      moveClip(clip.id, state.clips[index - 1]?.id),
    );
    up.disabled = index === 0;
    up.dataset.edge = String(index === 0);
    const down = button("↓", `Move ${clip.name} down`, () =>
      moveClip(clip.id, state.clips[index + 2]?.id || null),
    );
    down.disabled = index === state.clips.length - 1;
    down.dataset.edge = String(index === state.clips.length - 1);
    const rm = button("×", `Remove clip ${clip.name}`, () => {
      state.clips = state.clips.filter((c) => c.id !== clip.id);
      persist();
      renderClips();
    });
    rm.className = "danger";
    head.append(drag, file, meta, up, down, rm);
    const fields = document.createElement("div");
    fields.className = "clip-fields";
    for (const [label, key, step] of [
      ["Start", "start", 0.1],
      ["End", "end", 0.1],
      ["Fade in", "fade_in", 0.1],
      ["Fade out", "fade_out", 0.1],
      ["Gain (dB)", "gain_db", 1],
    ]) {
      const wrap = document.createElement("label"),
        input = document.createElement("input");
      wrap.append(label);
      input.type = "number";
      input.step = step;
      input.dataset.key = key;
      const suggested =
        settings().detect === "highlight" && !clip.locked
          ? clip["detected_" + key]
          : null;
      input.value = clip[key] ?? suggested ?? "";
      input.placeholder = "-";
      input.addEventListener("input", () => {
        const value =
          input.value === ""
            ? key === "start" || key === "end"
              ? null
              : 0
            : Number(input.value);
        if (key === "start" || key === "end")
          core.editBoundary(
            clip,
            key,
            value,
            settings().detect === "highlight",
          );
        else clip[key] = value;
        meta.textContent = `${(clip.duration_s || 0).toFixed(1)}s${clip.bpm ? " · " + clip.bpm.toFixed(1) + " BPM" : ""}${clip.locked ? " · Manual" : " · Auto"}`;
        persist();
      });
      wrap.append(input);
      fields.append(wrap);
    }
    li.append(head, fields);
    ul.append(li);
  });
  enableDrag(ul);
}
function moveClip(id, beforeId) {
  if (state.busy) return;
  state.clips = core.move(state.clips, id, beforeId);
  persist();
  renderClips();
}
function enableDrag(ul) {
  let dragged = null;
  ul.querySelectorAll("li[draggable]").forEach((li) => {
    li.addEventListener("dragstart", (e) => {
      if (state.busy) {
        e.preventDefault();
        return;
      }
      dragged = li;
      li.classList.add("dragging");
      e.dataTransfer.setData("text/plain", li.dataset.id);
    });
    li.addEventListener("dragend", () => {
      dragged = null;
      renderClips();
    });
  });
  ul.ondragover = (e) => {
    if (!dragged) return;
    e.preventDefault();
    const after = [...ul.children].find(
      (el) =>
        el !== dragged &&
        e.clientY < el.getBoundingClientRect().top + el.offsetHeight / 2,
    );
    ul.insertBefore(dragged, after || null);
  };
  ul.ondrop = (e) => {
    if (!dragged) return;
    e.preventDefault();
    const ids = [...ul.children].map((el) => el.dataset.id);
    const byId = new Map(state.clips.map((c) => [c.id, c]));
    state.clips = ids.map((id) => byId.get(id));
    persist();
    dragged = null;
    renderClips();
  };
}
for (const card of document.querySelectorAll(".collapsible")) {
  const head = card.querySelector(".collapsible-head"),
    body = card.querySelector(".collapsible-body");
  const open = body.id !== "sec2";
  body.classList.toggle("collapsed", !open);
  card.classList.toggle("open", open);
  head.setAttribute("aria-expanded", String(open));
  head.setAttribute("aria-controls", body.id);
  head.addEventListener("click", () => {
    const open = card.classList.toggle("open");
    body.classList.toggle("collapsed", !open);
    head.setAttribute("aria-expanded", String(open));
  });
}
for (const selector of ["#detect", "#beforeS", "#afterS"])
  $(selector).addEventListener("change", async () => {
    if (state.busy) return;
    setBusy(true);
    try {
      for (const c of state.clips)
        if (!c.locked && c.start == null && c.end == null) {
          c.detected_start = null;
          c.detected_end = null;
        }
      await analyzeAll();
      persist();
    } finally {
      setBusy(false);
    }
  });
for (const selector of ["#crossfade", "#normalize", "#targetLufs"])
  $(selector).addEventListener("input", persist);
$("#renderBtn").addEventListener("click", async () => {
  if (state.busy || !state.clips.length) return;
  setBusy(true);
  setStatus("Rendering committed cuts…");
  try {
    const s = settings(),
      clips = state.clips.map((c) => core.decision(c, s.detect));
    await saveNow();
    const meta = await post("/render", { name: "My Mix", ...s, clips });
    const url =
      "/audio/" +
      encodeURIComponent(meta.file) +
      "?session=" +
      encodeURIComponent(sessionId());
    $("#player").src = url;
    $("#download").href = url;
    $("#resultCard").hidden = false;
    setStatus(
      `Rendered ${meta.duration_s.toFixed(2)}s. ${meta.warnings.join(" ")}`,
      "ok",
    );
  } catch (e) {
    setStatus("Render error: " + e.message, "error");
  } finally {
    setBusy(false);
  }
});

async function init() {
  sessionId();
  setBusy(true);
  try {
    const health = await api("/api/health");
    $("#files").accept = health.import_extensions.join(",");
    state.analysisVersion = health.analysis_version;
    const remote = await api("/project");
    let local = null;
    try {
      local = JSON.parse(localStorage.getItem("mm_project_v2"));
    } catch {}
    const project = local?.session === state.session ? local : remote.project;
    state.files = remote.uploads;
    const bySource = new Map(state.files.map((f) => [f.id, f]));
    state.clips = (project?.clips || [])
      .filter((c) => bySource.has(c.source))
      .map((c) => ({
        ...c,
        name: bySource.get(c.source).name,
        duration_s: bySource.get(c.source).duration_s,
      }));
    // An upload can complete before its project save; recover those sources on next open.
    for (const f of state.files)
      if (!project && !state.clips.some((c) => c.source === f.id))
        state.clips.push({
          id: id(),
          source: f.id,
          name: f.name,
          start: null,
          end: null,
          fade_in: 0,
          fade_out: 0,
          gain_db: 0,
          detected_start: null,
          detected_end: null,
          locked: false,
          duration_s: f.duration_s,
        });
    restoreSettings(project?.settings);
    renderUi();
    if (state.clips.length) {
      await analyzeAll();
      persist();
    }
  } catch (e) {
    setStatus("Could not restore project: " + e.message, "error");
  } finally {
    setBusy(false);
  }
}
init();
