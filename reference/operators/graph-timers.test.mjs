// graphrefly:D832 on the reference: a graph gives what is built in it the timers it was given, a
// restore is given them for the graph it builds, and no operator or module takes its own. A trace
// cannot say it: a trace's runner has one clock and builds one graph.

import test from "node:test";
import assert from "node:assert/strict";
import { createGraph, hostTimers } from "../kernel/kernel.mjs";
import { capture, restore } from "../modules/checkpoint.mjs";
import { restartable, restartRecipes } from "../modules/restart.mjs";
import { createClock } from "./clock.mjs";
import { owned, recoverRecipes, repeat, retry } from "./recover.mjs";
import { auditTime, bufferTime, debounce, delay, throttle, timeout, timeRecipes } from "./time.mjs";

const TIMED = { debounce, throttle, auditTime, delay, bufferTime, timeout };
const POLICY = { maxAttempts: 2, initialMs: 100 };
// An inner that sends its source's values on and fails on "bad".
const fwd = () => (ctx) => {
  for (const v of ctx.deps[0].waves.flat()) ctx.down([v === "bad" ? ["ERROR", "bad"] : ["DATA", v]]);
};
const inner = () => ({ deps: ["s"], fn: fwd(), options: { recipe: { ref: "fwd" } } });
// The owners whose retry waits: a retry, a repeat with a policy, an owner built directly and the
// restart module's restartable. `own` is a timers option of the operator's own, where a caller
// still writes one.
const OWNERS = {
  retry: (g, id, own) => retry(g, id, inner(), POLICY, own),
  repeat: (g, id, own) => repeat(g, id, inner(), 2, { retry: POLICY, ...own }),
  owned: (g, id, own) => owned(g, id, inner(), { retry: POLICY, ...own }),
  restartable: (g, id, own) => restartable(g, id, { deps: ["s"], fn: fwd(), recipe: { ref: "fwd" }, retry: POLICY, ...own }),
};
const registry = { ...timeRecipes, ...recoverRecipes, ...restartRecipes, fwd };

// One graph on a clock with every timed operator and every owner over one state, all subscribed.
const built = (clock, own) => {
  const g = createGraph({ timers: clock.timers, requireRecipe: true });
  g.state("s", 1);
  for (const [name, build] of Object.entries(TIMED)) build(g, name, "s", 100, own);
  for (const [name, build] of Object.entries(OWNERS)) build(g, name, own);
  return { g, got: listen(g) };
};
const listen = (g) => {
  const got = [];
  for (const name of [...Object.keys(TIMED), ...Object.keys(OWNERS)]) {
    g.subscribe("k", name, (messages) => got.push([name, ...messages.filter((m) => ["DATA", "COMPLETE", "ERROR"].includes(m[0]))]));
  }
  return got;
};
const sent = (got) => got.filter((entry) => entry.length > 1);

test("a graph holds the timers it was given, and the host's when it was given none; the kernel calls neither function", () => {
  const clock = createClock();
  assert.equal(createGraph({ timers: clock.timers }).timers, clock.timers);
  assert.equal(createGraph().timers, hostTimers);
  assert.equal(createGraph({}).timers, hostTimers);
  const refuse = () => { throw new Error("the kernel called a timer"); };
  const g = createGraph({ timers: { set: refuse, clear: refuse } });
  g.state("s", 1);
  const pass = (ctx) => { for (const v of ctx.deps[0].waves.flat()) ctx.down([["DATA", v]]); };
  g.node("a", ["s"], pass, { setup: () => () => {} });
  g.subscribe("k", "a");
  g.batch(() => { g.set("s", 2); g.set("s", 3); });
  g.replace("a", ["s"], pass);
  g.invalidate("s");
  g.unsubscribe("k", "a");
  g.subscribe("k", "a");
  g.complete("s");
  assert.deepEqual(g.get("a").ended, ["COMPLETE"]);
});

test("two graphs on two clocks: every time operator and every owner's retry waits on the clock of the graph it is built in", () => {
  const first = createClock();
  const second = createClock();
  const a = built(first);
  const b = built(second);
  // Six time operators at their activation, and no owner: none has failed yet.
  assert.deepEqual([first.running, second.running], [6, 6]);
  a.g.set("s", "bad"); b.g.set("s", "bad");
  a.g.set("s", 2); b.g.set("s", 2);
  const before = sent(b.got);
  assert.deepEqual(sent(a.got), before, "both graphs were sent the same before either clock moved");
  first.advance(100);
  assert.deepEqual(sent(b.got), before, "the second graph's operators did not wait on the first clock");
  assert.equal(second.running > 0, true);
  const after = sent(a.got).slice(before.length);
  assert.deepEqual([...new Set(after.map(([name]) => name))].sort(), ["auditTime", "bufferTime", "debounce", "delay", "owned", "repeat", "restartable", "retry", "timeout"],
    "each operator that waits sent when its own clock moved; a throttle's interval sends nothing");
  second.advance(100);
  assert.deepEqual(sent(b.got), sent(a.got));
});

test("a timers option of an operator's own is not taken: the operator still waits on its graph's", () => {
  const clock = createClock();
  const other = createClock();
  const { g, got } = built(clock, { timers: other.timers });
  g.set("s", "bad");
  g.set("s", 2);
  assert.equal(other.running, 0);
  const before = sent(got).length;
  other.advance(1000);
  assert.equal(sent(got).length, before);
  clock.advance(100);
  assert.equal(sent(got).length > before, true);
});

test("the registries are not functions of timers, and a restore is given its timers in its graph options: the restored operators wait on them, and a checkpoint holds none", () => {
  for (const recipes of [timeRecipes, recoverRecipes, restartRecipes]) {
    assert.equal(typeof recipes, "object");
    for (const factory of Object.values(recipes)) assert.equal(typeof factory, "function");
  }
  const clock = createClock();
  const { g } = built(clock);
  g.set("s", "bad"); // every owner's retry waits, and the delay holds two items
  assert.equal(clock.running, 11);
  const saved = JSON.parse(JSON.stringify(capture(g)));
  assert.equal(JSON.stringify(saved).includes("timers"), false, "a checkpoint holds no timers");
  const later = createClock();
  const r = restore(saved, registry, { timers: later.timers, requireRecipe: true });
  assert.equal(r.timers, later.timers);
  const got = listen(r);
  // A throttle's interval is not kept. The debounce, the audit window, the delay's two items, the
  // buffer window, the timeout's deadline and the four owners' retries wait again.
  assert.equal(later.running, 10);
  const before = sent(got).length;
  clock.advance(1000); // the captured graph's clock moves nothing of the restored graph
  assert.equal(sent(got).length, before);
  r.set("s", 2);
  later.advance(100);
  assert.deepEqual(["retry", "repeat", "owned", "restartable"].map((name) => r.get(name).value), [2, 2, 2, 2], "each restored owner made its attempt when the restore's clock moved");
});

test("a restore given no timers builds a graph on the host's", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const clock = createClock();
  const g = createGraph({ timers: clock.timers });
  g.state("s");
  delay(g, "x", "s", 50);
  g.subscribe("k", "x");
  g.set("s", 1);
  const r = restore(JSON.parse(JSON.stringify(capture(g))), registry);
  assert.equal(r.timers, hostTimers);
  const got = [];
  r.subscribe("k", "x", (messages) => got.push(...messages.filter((m) => m[0] === "DATA").map((m) => m[1])));
  clock.advance(1000);
  assert.deepEqual(got, []);
  t.mock.timers.tick(50);
  assert.deepEqual(got, [1]);
});
