const test = require("node:test");
const assert = require("node:assert/strict");
const state = require("../static/state.js");
const clip = () => ({
  id: "clip-a",
  source: "a",
  start: null,
  end: null,
  detected_start: 10,
  detected_end: 26,
  fade_in: 0,
  fade_out: 0,
  gain_db: 0,
  locked: false,
});
test("reordering changes serialized export order and retains identities", () => {
  const a = clip(),
    b = { ...clip(), id: "clip-b", source: "b" },
    c = { ...clip(), id: "clip-c", source: "c" };
  const reordered = state.move([a, b, c], "clip-c", "clip-a");
  assert.deepEqual(
    reordered.map((c) => state.decision(c, "highlight").source),
    ["c", "a", "b"],
  );
  assert.equal(reordered[1], a);
  assert.deepEqual(
    state.move(reordered, "clip-c", null).map((c) => c.id),
    ["clip-a", "clip-b", "clip-c"],
  );
});
test("editing one visible automatic boundary preserves the other visible boundary", () => {
  const c = clip();
  state.editBoundary(c, "start", 12);
  assert.equal(c.end, 26);
  assert.equal(c.locked, true);
  state.applyAnalysis(c, {
    duration_s: 180,
    highlight: { start_s: 90, end_s: 106 },
    candidates: [],
    warnings: [],
  });
  assert.equal(state.decision(c, "highlight").start, 12);
  assert.equal(state.decision(c, "highlight").end, 26);
});
test("zero boundaries survive and failed analysis cannot silently export full song", () => {
  const c = clip();
  state.editBoundary(c, "start", 0);
  assert.equal(state.decision(c, "highlight").start, 0);
  const broken = { ...clip(), detected_start: null, detected_end: null };
  assert.throws(() => state.decision(broken, "highlight"), /No usable/);
  assert.equal(state.decision(broken, "off").start, null);
});
test("persisted decisions preserve exact automatic bounds and manual locks", () => {
  const c = clip();
  c.locked = true;
  c.start = 5;
  c.end = 20;
  const restored = JSON.parse(JSON.stringify(state.serializable(c)));
  assert.deepEqual(
    state.decision(restored, "highlight"),
    state.decision(c, "highlight"),
  );
});
test("manual edits with detection off do not commit hidden automatic bounds", () => {
  const c = clip();
  state.editBoundary(c, "start", 2, false);
  assert.equal(c.start, 2);
  assert.equal(c.end, null);
  assert.equal(state.decision(c, "off").end, null);
});
test("auto queue appends missing sources once without changing edits or order", () => {
  const a = {...clip(), start: 0, end: 2, locked: true};
  const sources = [{id:"b"}, {id:"a"}, {id:"c"}, {id:"b"}];
  const create = f => ({...clip(), id:"clip-"+f.id, source:f.id});
  const all = state.queueMissing([a], sources, create);
  assert.deepEqual(all.map(c => c.source), ["a", "b", "c"]);
  assert.equal(all[0], a);
  assert.deepEqual(state.queueMissing(all, sources, create), all);
});
test("queue duration and overlaps reflect half-shorter clipping and zero overlap", () => {
  const a = {...clip(), duration_s: 30, start: 0, end: 10, locked: true};
  const b = {...a, id:"b", start: 2, end: 4};
  assert.deepEqual(state.timing([a,b], "highlight", 4), {duration:11, overlaps:[1]});
  assert.deepEqual(state.timing([a,b], "highlight", 0), {duration:12, overlaps:[0]});
  assert.throws(() => state.range({...a, end:31}), /valid start/);
});
test("waveform range uses the same automatic/manual decisions as export", () => {
  const c = {...clip(), duration_s: 180};
  assert.deepEqual(state.range(c), {start:10, end:26, length:16});
  state.editBoundary(c, "start", 0);
  assert.deepEqual(state.range(c), {start:0, end:26, length:26});
});

test("library reordering moves queued sources and preserves cuts and duplicates", () => {
  const files = ["a","b","c","d"].map(id => ({id}));
  const a = {...clip(), start:5,end:9,locked:true}, a2={...a,id:"a2"};
  const b={...a,id:"b",source:"b"}, c={...a,id:"c",source:"c"};
  const result = state.moveSource(files,[a,b,a2,c],"c","a");
  assert.deepEqual(result.files.map(f=>f.id),["c","a","b","d"]);
  assert.deepEqual(result.clips,[c,a,a2,b]);
  assert.equal(result.clips[1],a);
  assert.deepEqual(state.moveSource(files,[a,b,a2,c],"a","a").clips,[a,b,a2,c]);
  const queue = state.move(result.clips,"b","c");
  assert.deepEqual(state.libraryOrder(result.files,queue).map(f=>f.id),["b","c","a","d"]);
  assert.equal(state.decision(queue[2],"highlight").start,5);
});
test("waveform gestures clamp edges, preserve move length, and draw both directions", () => {
  const original={start:10,end:26};
  assert.deepEqual(state.dragRange(original,"start",10,-5,180),{start:0,end:26,length:26});
  assert.equal(state.dragRange(original,"start",10,100,180).start,25.95);
  assert.equal(state.dragRange(original,"end",26,5,180).end,10.05);
  assert.deepEqual(state.dragRange(original,"move",18,179,180),{start:164,end:180,length:16});
  assert.deepEqual(state.dragRange(original,"move",18,-100,180),{start:0,end:16,length:16});
  assert.deepEqual(state.dragRange(original,"draw",90,70,180),{start:70,end:90,length:20});
  assert.deepEqual(state.dragRange(original,"draw",70,90,180),{start:70,end:90,length:20});
  const tiny=state.dragRange({start:0,end:.02},"draw",.02,.02,.02);
  assert.deepEqual(tiny,{start:0,end:.02,length:.02});
});
