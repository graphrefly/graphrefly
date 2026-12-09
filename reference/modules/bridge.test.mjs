import test from "node:test";
import assert from "node:assert/strict";
import { createGraph } from "../kernel/kernel.mjs";
import { frameSink, frameSource, wireEdgeGroupIn, wireEdgeGroupOut } from "./bridge.mjs";

const enc = (v) => new TextEncoder().encode(JSON.stringify(v));
const dec = (b) => JSON.parse(new TextDecoder().decode(b));

// An in-memory channel the test delivers by hand: send queues a frame, flush delivers queued frames
// to the receiving end, hand delivers a frame the test built.
function channel() {
  let deliver = null;
  const queue = [];
  return {
    queue,
    send: (f) => queue.push(f),
    open: (d) => { deliver = d; return () => { deliver = null; }; },
    flush(n = queue.length) { for (const f of queue.splice(0, n)) deliver(f); },
    hand: (f) => deliver(f),
    get open_() { return deliver !== null; },
  };
}

// Counts a node function's runs and keeps what each run saw.
function counted(fn) {
  const runs = [];
  const wrapped = (ctx) => { runs.push(ctx.deps.map((d) => (d.has ? dec(d.value) : undefined))); fn(ctx); };
  wrapped.runs = runs;
  return wrapped;
}
const mapNode = (f) => (ctx) => { if (ctx.deps[0].waves.some((w) => w.length)) ctx.down([["DATA", enc(f(dec(ctx.deps[0].value)))]]); };
const dataOf = (msgs) => msgs.filter((m) => m[0] === "DATA").map((m) => m[1]);

// C-1: A and D in g1, B and C in g2; ga carries a from g1 to g2, gbc carries b and c back.
function crossGraphDiamond() {
  const c1 = channel(); // ga's frames, g1 -> g2
  const c2 = channel(); // gbc's frames, g2 -> g1
  const g1 = createGraph();
  const g2 = createGraph();
  g1.state("A", enc(1));
  wireEdgeGroupOut(g1, "ga", { group: "ga", edges: { a: "A" } });
  frameSource(g2, "ga.frames", c1.open);
  const ga = wireEdgeGroupIn(g2, "ga.in", { group: "ga", frames: "ga.frames", edges: ["a"] });
  g2.node("B", [ga.inbound.a], counted(mapNode((a) => a * 10)));
  g2.node("C", [ga.inbound.a], counted(mapNode((a) => a * 100)));
  wireEdgeGroupOut(g2, "gbc", { group: "gbc", edges: { b: "B", c: "C" } });
  frameSource(g1, "gbc.frames", c2.open);
  const gbc = wireEdgeGroupIn(g1, "gbc.in", { group: "gbc", frames: "gbc.frames", edges: ["b", "c"] });
  const dFn = counted((ctx) => {
    const [b, c] = ctx.deps;
    if (b.has && c.has) ctx.down([["DATA", enc(`${dec(b.value)}:${dec(c.value)}`)]]);
  });
  g1.node("D", [gbc.inbound.b, gbc.inbound.c], dFn);
  const dArrays = [];
  g1.subscribe("sd", "D", (msgs) => dArrays.push(dataOf(msgs).map(dec)));
  g2.subscribe("t2", "gbc", frameSink(c2.send));
  g1.subscribe("t1", "ga", frameSink(c1.send));
  return { g1, g2, c1, c2, dFn, dArrays };
}

test("C-1: each write of A is one cause each way, and D runs once on legs of the same A", () => {
  const { g1, c1, c2, dFn, dArrays } = crossGraphDiamond();
  c1.flush();
  assert.equal(c2.queue.length, 2, "gbc's first cause (no values yet) and the cause for A's first value");
  assert.deepEqual(c2.queue[1].edges.map((e) => e.edge), ["b", "c"], "one cause carries both legs");
  c2.flush();
  assert.deepEqual(dArrays.at(-1), ["10:100"], "D starts on B's and C's values over A's first value");
  const runs = dFn.runs.length;

  g1.set("A", enc(2));
  c1.flush();
  assert.equal(c2.queue.length, 1, "one g2 wave, one gbc cause");
  c2.flush();
  assert.equal(dFn.runs.length, runs + 1, "D runs once");
  assert.deepEqual(dFn.runs.at(-1), [20, 200]);
  assert.deepEqual(dArrays.at(-1), ["20:200"], "D's sinks get one array");

  g1.set("A", enc(3)); c1.flush();
  g1.set("A", enc(4)); c1.flush();
  assert.equal(c2.queue.length, 2);
  c2.flush();
  assert.deepEqual(dFn.runs.slice(-2), [[30, 300], [40, 400]], "two held causes, two g1 waves, in order");
  for (const [b, c] of dFn.runs.filter(([b, c]) => b !== undefined && c !== undefined)) {
    assert.equal(c, b * 10, "D never runs on one new and one old leg");
  }
});

// C-1b: a sender with edges x and y, a receiver with fan-in F over inbound x and y.
function oneHop({ xNode } = {}) {
  const ch = channel();
  const s = createGraph();
  const r = createGraph();
  s.state("x", enc("x0"));
  s.state("y", enc("y0"));
  if (xNode) xNode(s);
  wireEdgeGroupOut(s, "out", { group: "g", edges: { x: xNode ? "x2" : "x", y: "y" } });
  frameSource(r, "frames", ch.open);
  const grp = wireEdgeGroupIn(r, "in", { group: "g", frames: "frames", edges: ["x", "y"] });
  const fFn = counted(() => {});
  r.node("F", [grp.inbound.x, grp.inbound.y], fFn);
  const got = { x: [], y: [], issues: [] };
  r.subscribe("sx", grp.inbound.x, (m) => got.x.push(m));
  r.subscribe("sy", grp.inbound.y, (m) => got.y.push(m));
  r.subscribe("si", grp.issues, (m) => got.issues.push(...dataOf(m)));
  r.subscribe("sf", "F");
  s.subscribe("t", "out", frameSink(ch.send));
  return { s, r, ch, grp, fFn, got };
}
const body = (msgs) => msgs.filter((m) => m[0] !== "PENDING").map((m) => (m.length > 1 ? [m[0], dec(m[1])] : m));

test("C-1b: the first cause carries the snapshots; each sender wave is one cause of the edges that sent", () => {
  const { s, ch, fFn, got } = oneHop();
  assert.deepEqual(ch.queue.map((f) => [f.cause, f.edges.map((e) => e.edge)]), [[1, ["x", "y"]]]);
  ch.flush();
  assert.deepEqual(body(got.x.at(-1)), [["DATA", "x0"]]);
  const runs = fFn.runs.length;

  s.set("x", enc("x1"));
  s.set("y", enc("y1"));
  s.batch(() => { s.set("x", enc("x2")); s.set("y", enc("y2")); });
  assert.deepEqual(ch.queue.map((f) => [f.cause, f.edges.map((e) => e.edge)]), [[2, ["x"]], [3, ["y"]], [4, ["x", "y"]]]);
  ch.flush(1);
  assert.deepEqual(body(got.y.at(-1)), [["RESOLVED"]], "an edge the cause does not carry sends nothing");
  assert.equal(fFn.runs.length, runs + 1, "one receiver wave, F runs once");
  ch.flush();
  assert.equal(fFn.runs.length, runs + 3);
  assert.deepEqual(fFn.runs.at(-1), ["x2", "y2"]);
});

test("C-1b: an edge's arrays cross as they were sent, INVALIDATE and COMPLETE included", () => {
  const { s, ch, got } = oneHop({
    xNode: (g) => g.node("x2", ["x"], (ctx) => {
      if (!ctx.deps[0].waves.some((w) => w.length)) return;
      const v = dec(ctx.deps[0].value);
      ctx.down([["DATA", enc(`${v}a`)]]);
      ctx.down([["DATA", enc(`${v}b`)], ["DATA", enc(`${v}c`)]]);
    }),
  });
  ch.flush();
  s.set("x", enc("k"));
  assert.deepEqual(ch.queue.at(-1).edges[0].arrays.map((a) => a.map((m) => dec(m[1]))), [["ka"], ["kb", "kc"]], "two arrays stay two");
  const before = got.x.length;
  ch.flush();
  assert.deepEqual(got.x.slice(before).map(body), [[["DATA", "ka"]], [["DATA", "kb"], ["DATA", "kc"]]]);

  s.invalidate("x");
  s.complete("y");
  const n = got.x.length;
  ch.flush();
  assert.deepEqual(got.x.slice(n).map(body), [[["INVALIDATE"]], [["RESOLVED"]]]);
  assert.deepEqual(body(got.y.at(-1)), [["COMPLETE"]]);
});

test("C-1b: a new session starts the count again and invalidates an edge it has no value for", () => {
  const { s, ch, got } = oneHop();
  ch.flush();
  const first = got.x.length;
  s.unsubscribe("t", "out"); // the outbound node's lifetime, the session, ends
  s.invalidate("x");
  s.subscribe("t", "out", frameSink(ch.send));
  const [frame] = ch.queue;
  assert.equal(frame.cause, 1);
  assert.deepEqual(frame.edges.map((e) => [e.edge, e.arrays[0][0][0]]), [["x", "INVALIDATE"], ["y", "DATA"]]);
  ch.flush();
  assert.deepEqual(body(got.x.at(-1)), [["INVALIDATE"]], "the old session's x is dropped");
  assert.ok(got.x.length > first);
  assert.deepEqual(got.issues, [], "a new session is not a gap or a stale cause");
});

test("C-1b: an ended inbound edge takes nothing more, and a new session's INVALIDATE still lands", () => {
  const { s, ch, got } = oneHop();
  ch.flush();
  s.complete("y");
  ch.flush();
  assert.deepEqual(body(got.y.at(-1)), [["COMPLETE"]]);
  s.unsubscribe("t", "out");
  s.invalidate("x");
  s.subscribe("t", "out", frameSink(ch.send));
  assert.deepEqual(ch.queue[0].edges.map((e) => [e.edge, e.arrays.map((a) => a.map((m) => m[0]))]),
    [["x", [["INVALIDATE"]]], ["y", [["DATA"], ["COMPLETE"]]]], "the first cause repeats y's snapshot and its COMPLETE");
  ch.flush();
  assert.deepEqual(body(got.x.at(-1)), [["INVALIDATE"]], "x's stale value is dropped");
  assert.deepEqual(got.issues, [], "an ended edge's repeated snapshot ending in its terminal is not an issue");
});

test("C-1b: an edge that has no value but has ended gets an INVALIDATE ahead of its COMPLETE", () => {
  const { s, ch, got } = oneHop();
  ch.flush();
  s.unsubscribe("t", "out");
  s.invalidate("x");
  s.complete("x");
  s.subscribe("t", "out", frameSink(ch.send));
  assert.deepEqual(ch.queue[0].edges[0].arrays.map((a) => a.map((m) => m[0])), [["INVALIDATE"], ["COMPLETE"]]);
  ch.flush();
  assert.deepEqual(got.x.slice(-2).map(body), [[["INVALIDATE"]], [["COMPLETE"]]], "x ends without the old value");
});

test("C-1b: stale causes are dropped, a gap is released and reported, bad frames are refused whole", () => {
  const { s, ch, got, fFn } = oneHop();
  ch.flush();
  s.set("x", enc("x1"));
  const sent = ch.queue[0];
  ch.flush();
  const sid = sent.session;
  const xData = () => got.x.flat().filter((m) => m[0] === "DATA").map((m) => dec(m[1]));
  const frame = (cause, edges) => ({ group: "g", session: sid, cause, edges });
  const data = (v) => [[["DATA", enc(v)]]];

  ch.hand(sent);                                     // a duplicate of a released cause
  ch.hand(frame(1, [{ edge: "x", arrays: data("old") }])); // an older cause
  assert.deepEqual(xData(), ["x0", "x1"], "neither is released");
  ch.hand(frame(4, [{ edge: "x", arrays: data("x4") }]));  // two past the last (2)
  assert.deepEqual(fFn.runs.at(-1), ["x4", "y0"], "the cause past the next is released");
  ch.hand(frame(5, [{ edge: "z", arrays: data("z") }]));
  ch.hand(frame(6, [{ edge: "x", arrays: [[["PENDING"]]] }]));
  ch.hand(frame(7, [{ edge: "y", arrays: [[["COMPLETE"]]] }, { edge: "x", arrays: data("x7") }]));
  ch.hand(frame(8, [{ edge: "y", arrays: data("after end") }, { edge: "x", arrays: data("x8") }]));
  ch.hand(frame(9, [{ edge: "x", arrays: [[["COMPLETE"]], ...data("x9")] }]));
  ch.hand({ ...frame(10, [{ edge: "x", arrays: data("other") }]), group: "other" });
  ch.hand(frame(10, [{ edge: "x", arrays: data("x10") }]));
  assert.deepEqual(fFn.runs.at(-1), ["x10", "y0"], "refused frames released nothing, and 10 is no gap");
  assert.ok(xData().includes("x8"), "frame 8 is released without y's arrays, y having ended");
  assert.deepEqual(got.issues.map((i) => [i.kind, i.cause ?? i.from, ...(i.edge ? [i.edge] : [])]), [
    ["stale", 2], ["stale", 1], ["gap", 3], ["refused", 5], ["refused", 6], ["ended", 8, "y"], ["refused", 9],
  ]);
  assert.equal(got.y.flat().some((m) => m[0] === "COMPLETE"), true, "frame 7 was valid: y completed");
  assert.equal(got.x.flat().some((m) => m[0] === "ERROR"), false, "no inbound node fails from an issue");
});

// Fifth QA (2026-11-20). The kernel refuses a message with more than its type carries, so the
// gate does first: such a frame passed the gate and ended its inbound edge with the kernel's ERROR.
test("C-1b: a frame with a message that carries more than its type allows is refused whole", () => {
  const { s, ch, got, fFn } = oneHop();
  ch.flush();
  s.set("x", enc("x1"));
  const sid = ch.queue[0].session;
  ch.flush();
  const frame = (cause, arrays) => ({ group: "g", session: sid, cause, edges: [{ edge: "x", arrays }] });
  ch.hand(frame(3, [[["DATA", enc("a"), 2]]]));
  ch.hand(frame(4, [[["COMPLETE", "why"]]]));
  ch.hand(frame(5, [[["INVALIDATE", 1]]]));
  ch.hand(frame(6, [[["ERROR", enc("e"), "x"]]]));
  ch.hand(frame(7, [[["DATA", 5]]])); // and one whose payload is not bytes
  ch.hand(frame(8, [[["DATA", enc("x7")]]]));
  assert.deepEqual(got.issues.map((i) => [i.kind, i.cause ?? i.from]), [["refused", 3], ["refused", 4], ["refused", 5], ["refused", 6], ["refused", 7]]);
  assert.deepEqual(fFn.runs.at(-1), ["x7", "y0"], "the edge is open and takes the next frame");
  assert.equal(got.x.flat().some((m) => m[0] === "ERROR" || m[0] === "COMPLETE"), false);
});

// The four-repository review of 2026-12-07 (its finding 1): graphrefly-ts and graphrefly-py released
// the well-formed edge of such a frame and ended the other with the kernel's ERROR. Whole means
// whole: the other edges of the frame included, and its number taken.
test("C-1b: a frame in which one edge's message carries more than its type allows releases nothing of its other edges", () => {
  for (const bad of [[["ERROR", enc("e"), "more"]], [["DATA", enc("a"), 2]], [["COMPLETE", "why"]], [["INVALIDATE", 1]]]) {
    const { s, ch, got, fFn } = oneHop();
    ch.flush();
    s.set("x", enc("x1"));
    const sid = ch.queue[0].session;
    ch.flush();
    const sent = () => [...got.x, ...got.y].flat().filter((m) => m[0] !== "START" && m[0] !== "PENDING" && m[0] !== "RESOLVED").length;
    const before = sent();
    const frame = (cause, edges) => ({ group: "g", session: sid, cause, edges });
    const good = { edge: "y", arrays: [[["DATA", enc("y3")]]] };
    ch.hand(frame(3, [{ edge: "x", arrays: [bad] }, good]));
    ch.hand(frame(3, [good])); // the number was taken: the same number again is stale
    assert.deepEqual([sent(), fFn.runs.at(-1)], [before, ["x1", "y0"]], "neither inbound node sent a value or a terminal: both settled unchanged");
    assert.deepEqual(got.issues.map((i) => [i.kind, i.cause ?? i.from]), [["refused", 3], ["stale", 3]]);
    ch.hand(frame(4, [{ edge: "x", arrays: [[["DATA", enc("x4")]]] }, { edge: "y", arrays: [[["DATA", enc("y4")]]] }]));
    assert.deepEqual(fFn.runs.at(-1), ["x4", "y4"], "both edges are open and take the next frame");
  }
});

test("C-1b: a late subscriber to an inbound edge gets what the edge last brought", () => {
  const { s, r, ch, grp } = oneHop();
  ch.flush();
  s.set("y", enc("y1"));
  s.set("x", enc("x1")); // the last cause carries only x
  ch.flush();
  r.unsubscribe("sy", grp.inbound.y);
  r.unsubscribe("sf", "F"); // inbound y deactivates and drops its value
  assert.equal(r.get(grp.inbound.y).active, false);
  const late = [];
  r.subscribe("late", grp.inbound.y, (m) => late.push(m));
  assert.deepEqual(body(late[0]), [["START"], ["DATA", "y1"]]);
});

test("C-1b: a value that is not bytes is a throw of the outbound node, so its ERROR", () => {
  const s = createGraph();
  s.state("x", enc(1));
  wireEdgeGroupOut(s, "out", { group: "g", edges: { x: "x" } });
  const seen = [];
  s.subscribe("t", "out", (m) => seen.push(m));
  s.set("x", 2);
  assert.match(String(seen.flat().find((m) => m[0] === "ERROR")?.[1]), /not bytes/);
});

// Found by graphrefly-rs (2026-12-03): R-bridge says that DATA values and ERROR payloads cross as
// bytes and that any other value is a throw of the outbound node, and no scenario or test ended an
// edge with an ERROR. The ERROR a throw produces carries the thrown error's message (R-failure), which
// is no bytes, so a node that throws on an edge ends the outbound node unless the application encodes
// its ERROR before the edge.
test("C-1b: an ERROR whose payload is bytes crosses as its edge's terminal; one whose payload is not, a throw's own included, is a throw of the outbound node", () => {
  // Bytes: the cause carries the ERROR, the receiver's inbound node ends with it, and the session goes on.
  const crossed = oneHop();
  crossed.ch.flush();
  crossed.s.error("x", enc("e"));
  assert.deepEqual(crossed.ch.queue.map((f) => f.edges.map((e) => [e.edge, e.arrays.map((a) => a.map((m) => m[0]))])), [[["x", [["ERROR"]]]]]);
  assert.equal(crossed.s.get("out").ended, null, "the outbound node goes on");
  crossed.ch.flush();
  assert.deepEqual(crossed.got.x.slice(-1).map(body), [[["ERROR", "e"]]], "inbound x ends with the ERROR");
  crossed.s.set("y", enc("y1"));
  assert.deepEqual(crossed.ch.queue.map((f) => f.edges.map((e) => e.edge)), [["y"]], "and y still crosses");

  // Not bytes: no cause is sent, and the outbound node ends with an ERROR of its own.
  const refused = (end, more) => {
    const hop = oneHop(more);
    hop.ch.flush();
    end(hop.s);
    assert.deepEqual(hop.ch.queue, [], "nothing crosses");
    assert.equal(hop.s.get("out").ended?.[0], "ERROR");
    assert.match(String(hop.s.get("out").ended[1]), /sent a ERROR that is not bytes/);
    hop.s.set("y", enc("y1"));
    assert.deepEqual(hop.ch.queue, [], "the session is over: y no longer crosses either");
  };
  refused((s) => s.error("x", "e"));
  // The ERROR of a throw: x2 throws at its second value.
  refused((s) => s.set("x", enc("x1")), { xNode: (s) => s.node("x2", ["x"], (ctx) => {
    if (ctx.deps[0].has && dec(ctx.deps[0].value) === "x1") throw new Error("boom");
    for (const w of ctx.deps[0].waves) if (w.length) ctx.down(w.map((v) => ["DATA", v]));
  }) });
});

// The re-review of 2026-12-09 (its finding F6): the gate kept its view in a plain object, so an edge
// named "__proto__" was written to its prototype and lost at the next frame; a late subscriber to
// it got START alone. An edge id is any string the application declares.
test("C-1b: an edge named __proto__ keeps its snapshot across frames, as any other edge does", () => {
  for (const name of ["__proto__", "x", "constructor"]) {
    const ch = channel();
    const r = createGraph();
    frameSource(r, "frames", ch.open);
    const grp = wireEdgeGroupIn(r, "in", { group: "g", frames: "frames", edges: [name, "y"] });
    const issues = [];
    r.subscribe("si", grp.issues, (m) => issues.push(...dataOf(m)));
    const frame = (cause, edges) => ({ group: "g", session: "s", cause, edges });
    ch.hand(frame(1, [{ edge: name, arrays: [[["DATA", enc(1)]]] }, { edge: "y", arrays: [[["DATA", enc(2)]]] }]));
    ch.hand(frame(2, [{ edge: "y", arrays: [[["DATA", enc(3)]]] }]));
    const late = [];
    r.subscribe("late", grp.inbound[name], (m) => late.push(m));
    assert.deepEqual(body(late[0]), [["START"], ["DATA", 1]], name);
    assert.deepEqual(issues, [], name);
  }
});
