// Runs a canonical operator trace (operators/traces.jsonl, graphrefly:D813) on the reference
// kernel. Shared by traces.test.mjs, which runs every trace, and the *.mutants.test.mjs files,
// which run a family's traces on edited copies of its module (mutants.mjs). Non-normative.
//
// The runner refuses what it does not know (a callback name, a step, a sink that never
// subscribed) instead of running something else in its place, so a typo in a trace is an error.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { createGraph } from "../kernel/kernel.mjs";
import { capture, restore } from "../modules/checkpoint.mjs";
import { createClock } from "./clock.mjs";
import * as notifier from "./notifier.mjs";
import * as transform from "./transform.mjs";
import * as accumulate from "./accumulate.mjs";
import * as compare from "./compare.mjs";
import * as select from "./select.mjs";
import * as combine from "./combine.mjs";
import * as state from "./state.mjs";
import * as gate from "./gate.mjs";
import * as higherOrder from "./higher-order.mjs";
import * as time from "./time.mjs";
import * as recover from "./recover.mjs";
import * as asyncOps from "./async.mjs";

// The operator modules a trace is run on; a mutant test passes an edited copy of one.
const MODULES = { notifier, transform, accumulate, compare, select, combine, state, gate, "higher-order": higherOrder, time, recover, async: asyncOps };

const read = (name) => readFileSync(fileURLToPath(new URL(`../../operators/${name}`, import.meta.url)), "utf8")
  .split("\n").filter(Boolean).map((line) => JSON.parse(line));
// A trace that was succeeded keeps its row and is no longer run (graphrefly:D816 (1)).
export const notSucceeded = (rows) => rows.filter((trace) => trace.succeeded_by === undefined);
export const traces = notSucceeded(read("traces.jsonl"));
export const contracts = read("contracts.jsonl");

// The callbacks a trace names (operators/README.md), built from a node's args:
// { f | p | equal, into?, invalidates?, returns?, throwsOn?, nothingOn? }. `into` writes the last value
// each call is given (for a reducer or an equality, the incoming value; for a derived, its last
// dependency's) to that state, so a sink of the state shows the calls; `invalidates` asks the
// graph to invalidate that state at each call, a request that waits for the wave to end;
// `returns` replaces what the callback returns; `throwsOn` makes it throw, before the call is
// recorded, and `nothingOn` makes it return no value, when it is given that value. The same args are the callback's recipe
// configuration, so a restore builds it again over the restored graph.
const named = {
  double: (v) => v * 2,
  even: (v) => v % 2 === 0,
  small: (v) => v < 3,
  atMost: (previous, current) => current <= previous, // an equality that tells its two arguments apart
  sum: (acc, v) => acc + v,
  append: (acc, v) => [...acc, v],
  tuple: (...vs) => vs,
  record: () => "not read",
  always: () => true, // an equality for which every two values are the same
};
// What each kind of node may hold in its args, beside the options every callback takes. A key
// that is not listed for the node's operator is an error, so a misspelt or misplaced option is
// not ignored; so is any key of a node but id, state, op, deps and args.
const CALLBACK = ["into", "invalidates", "returns", "throwsOn", "nothingOn"];
const ARGS = {
  map: ["f", ...CALLBACK], tap: ["f", ...CALLBACK], derived: ["f", ...CALLBACK], filter: ["p", ...CALLBACK], takeWhile: ["p", ...CALLBACK],
  first: ["p", ...CALLBACK], last: ["p", ...CALLBACK], distinctUntilChanged: ["equal", ...CALLBACK], scan: ["f", "seed", ...CALLBACK], reduce: ["f", "seed", ...CALLBACK],
  take: ["n"], skip: ["n"], bufferCount: ["n"], once: ["value"], switchMap: ["project", "throwsOn", "into", "returnsOn"], mergeMap: ["project", "capacity", "throwsOn", "into", "returnsOn"], concatMap: ["project", "throwsOn", "into", "returnsOn"], exhaustMap: ["project", "throwsOn", "into", "returnsOn"],
  debounce: ["ms"], throttle: ["ms"], auditTime: ["ms"], delay: ["ms"], bufferTime: ["ms"], timeout: ["ms"],
  latestAsync: ["f", "into", "aborts", "throwsOn"],
  catchError: ["handler", "to", "into", "throwsOn", "returnsOn"], retry: ["of", "maxAttempts", "initialMs", "factor", "maxMs"], repeat: ["of", "rounds", "retry"],
};
// How many dependencies each kind of node takes: exactly so many, or [at least]. A node written
// with more would be built on its first ones only, and the trace would run another graph than it
// shows.
const DEPS = {
  map: 1, filter: 1, tap: 1, scan: 1, reduce: 1, distinctUntilChanged: 1, pairwise: 1, take: 1, skip: 1, takeWhile: 1, first: 1, last: 1, bufferCount: 1,
  switchMap: 1, mergeMap: 1, concatMap: 1, exhaustMap: 1, debounce: 1, throttle: 1, auditTime: 1, delay: 1, bufferTime: 1, timeout: 1, latestAsync: 1, catchError: 1, retry: [1], repeat: [1], arrays: 1, sample: 2, takeUntil: 2, buffer: 2, valve: 2, pause: 2, withLatestFrom: [2], merge: [1], zip: [1], concat: [1], race: [1], derived: [1], empty: 0, once: 0,
};
const checkNode = (node) => {
  for (const key of Object.keys(node)) if (!["id", "state", "op", "deps", "args"].includes(key)) throw new Error(`the runner does not know the key ${key} of node ${node.id}`);
  if (node.state && node.args) throw new Error(`state ${node.id} takes no args`);
  if (node.state && node.deps) throw new Error(`state ${node.id} takes no deps`);
  if (node.deps !== undefined && (!Array.isArray(node.deps) || node.deps.some((id) => typeof id !== "string"))) throw new Error(`the deps of node ${node.id} are a list of node ids`);
  const takes = DEPS[node.op];
  const given = (node.deps ?? []).length;
  if (takes !== undefined && (Array.isArray(takes) ? given < takes[0] : given !== takes)) throw new Error(`${node.op} ${node.id} takes ${Array.isArray(takes) ? `at least ${takes[0]}` : takes} dependencies, and the trace gives ${given}`);
  const allowed = ARGS[node.op] ?? [];
  for (const key of Object.keys(node.args ?? {})) if (!allowed.includes(key)) throw new Error(`the runner does not know the option ${key} of ${node.op} ${node.id}`);
};
function callback(args, g) {
  const name = args.f ?? args.p ?? args.equal;
  if (!Object.hasOwn(named, name)) throw new Error(`the runner has no callback named ${name}`);
  const base = named[name];
  return (...given) => {
    const value = given[given.length - 1];
    if ("throwsOn" in args && isDeepStrictEqual(value, args.throwsOn)) throw new Error("boom");
    if ("into" in args) g.set(args.into, value);
    if ("invalidates" in args) g.invalidate(args.invalidates);
    if ("nothingOn" in args && isDeepStrictEqual(value, args.nothingOn)) return undefined;
    return "returns" in args ? args.returns : base(...given);
  };
}
const callbackRecipe = (args) => ({ ref: "trace.callback", config: Object.fromEntries(Object.entries(args).filter(([key]) => key !== "seed")) });
// A higher-order project is `follow`: the inner follows the node its argument names. As a callback
// does, with throwsOn it throws when it is given that value, before the call is recorded, and with
// into it writes each value it is given to that state. With returnsOn: [value, result] it returns
// that result as it is, which is no node, when it is given that value, after the call is recorded.
// It comes with a recipe, as its inner does,
// so a graph that holds the operator can be captured.
const followConfig = (args) => {
  if (args?.project !== "follow") throw new Error(`the runner has no projector named ${args?.project}`);
  const config = Object.fromEntries(["throwsOn", "into", "returnsOn"].filter((key) => key in args).map((key) => [key, args[key]]));
  return Object.keys(config).length ? config : null;
};
const followFn = (relay, config, g) => (v) => {
  if (config && "throwsOn" in config && isDeepStrictEqual(v, config.throwsOn)) throw new Error("boom");
  if (config && "into" in config) g.set(config.into, v);
  if (config && "returnsOn" in config && isDeepStrictEqual(v, config.returnsOn[0])) return config.returnsOn[1];
  return { deps: [v], fn: relay, recipe: { ref: "higher.relay" } };
};
const higher = (mods, name, g, n) => {
  const config = followConfig(n.args);
  return mods["higher-order"][name](g, n.id, n.deps[0], followFn(mods["higher-order"].relay, config, g), { recipe: { ref: "trace.follow", config }, ...("capacity" in n.args && { capacity: n.args.capacity }) });
};
const TIMED = ["debounce", "throttle", "auditTime", "delay", "bufferTime", "timeout"];
// The time operators, retry and repeat wait on the timers of the graph they are built in, which
// are the run's clock's (graphrefly:D832).
// A catchError's handler is `follow`: it returns the node its `to` names, whatever the error. It
// takes `into`, which writes the error it is called with to that state, and `throwsOn`, which
// makes it throw when it is called with that error, after the call is recorded, so that a trace
// shows how often a handler that throws was called. With returnsOn: [error, result] it returns that
// result as it is, which is no node, when it is called with that error.
const handlerConfig = (n) => {
  if (n.args?.handler !== "follow") throw new Error(`the runner has no handler named ${n.args?.handler}`);
  if (typeof n.args.to !== "string") throw new Error(`the handler of catchError ${n.id} follows the node its \`to\` names`);
  return Object.fromEntries(["to", "into", "throwsOn", "returnsOn"].filter((key) => key in n.args).map((key) => [key, n.args[key]]));
};
const handlerFn = (relay, config, g) => (error) => {
  if ("into" in config) g.set(config.into, error);
  if ("throwsOn" in config && isDeepStrictEqual(error, config.throwsOn)) throw new Error("boom");
  if ("returnsOn" in config && isDeepStrictEqual(error, config.returnsOn[0])) return config.returnsOn[1];
  return { deps: [config.to], fn: relay, recipe: { ref: "recover.relay" } };
};
// The inner of a retry or a repeat is one operator of the set over the node's dependencies, named
// under `of`: { op, args? }. Its builder runs on a graph whose node() only takes the definition.
const INNER_REFUSED = new Set(["retry", "repeat", "catchError", "switchMap", "mergeMap", "concatMap", "exhaustMap", "arrays", "empty", "once"]);
const innerOf = (all, g, n) => {
  const of = n.args?.of;
  if (!of || typeof of.op !== "string" || !all[of.op] || INNER_REFUSED.has(of.op)) throw new Error(`${n.op} ${n.id} names its inner under of: { op, args }, an operator of one node`);
  for (const key of Object.keys(of)) if (!["op", "args"].includes(key)) throw new Error(`the runner does not know the key ${key} of the inner of ${n.id}`);
  const spec = { id: `${n.id}/inner`, op: of.op, deps: n.deps, ...(of.args !== undefined && { args: of.args }) };
  checkNode(spec);
  const made = [];
  all[of.op](Object.create(g, { node: { value: (id, deps, fn, options = {}) => { made.push({ deps, fn, options }); } } }), spec);
  if (made.length !== 1) throw new Error(`the inner of ${n.op} ${n.id} is one node, and ${of.op} builds ${made.length}`);
  return made[0];
};
// A latestAsync's f is `job`: it returns a promise the test settles, with a resolve or a reject
// step. `into` writes each input a job is started for to that state, `aborts` each input whose
// job's signal was aborted, and `throwsOn` makes f throw in place of starting a job. The jobs of
// a run are kept in the order they were started, each under its node.
const jobConfig = (n) => {
  if (n.args?.f !== "job") throw new Error(`the runner has no job callback named ${n.args?.f}`);
  return { node: n.id, ...Object.fromEntries(["into", "aborts", "throwsOn"].filter((key) => key in n.args).map((key) => [key, n.args[key]])) };
};
const jobFn = (config, g, jobs) => (value, signal) => {
  if ("throwsOn" in config && isDeepStrictEqual(value, config.throwsOn)) throw new Error("boom");
  if ("into" in config) g.set(config.into, value);
  if ("aborts" in config) signal.addEventListener("abort", () => g.set(config.aborts, value), { once: true });
  let resolve, reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  promise.catch(() => {}); // a job nobody waits for any more may still be rejected
  jobs.push({ node: config.node, input: value, resolve, reject, settled: false });
  return promise;
};
const policyArgs = (args) => Object.fromEntries(["maxAttempts", "initialMs", "factor", "maxMs"].filter((key) => key in args).map((key) => [key, args[key]]));
const builders = (mods, jobs) => { const all = {
  latestAsync: (g, n) => { const config = jobConfig(n); return mods.async.latestAsync(g, n.id, n.deps[0], jobFn(config, g, jobs), { recipe: { ref: "trace.job", config } }); },
  catchError: (g, n) => { const config = handlerConfig(n); return mods.recover.catchError(g, n.id, n.deps[0], handlerFn(mods.recover.relay, config, g), { recipe: { ref: "trace.handler", config } }); },
  retry: (g, n) => mods.recover.retry(g, n.id, innerOf(all, g, n), policyArgs(n.args)),
  repeat: (g, n) => mods.recover.repeat(g, n.id, innerOf(all, g, n), n.args.rounds, { retry: n.args.retry }),
  ...Object.fromEntries(TIMED.map((name) => [name, (g, n) => mods.time[name](g, n.id, n.deps[0], n.args.ms)])),
  derived: (g, n) => mods.state.derived(g, n.id, n.deps, callback(n.args, g), { recipe: callbackRecipe(n.args) }),
  merge: (g, n) => mods.combine.merge(g, n.id, n.deps),
  withLatestFrom: (g, n) => mods.combine.withLatestFrom(g, n.id, n.deps[0], n.deps.slice(1)),
  zip: (g, n) => mods.combine.zip(g, n.id, n.deps),
  concat: (g, n) => mods.combine.concat(g, n.id, n.deps),
  race: (g, n) => mods.combine.race(g, n.id, n.deps),
  valve: (g, n) => mods.gate.valve(g, n.id, n.deps[0], n.deps[1]),
  pause: (g, n) => mods.gate.pause(g, n.id, n.deps[0], n.deps[1]),
  switchMap: (g, n) => higher(mods, "switchMap", g, n),
  mergeMap: (g, n) => higher(mods, "mergeMap", g, n),
  concatMap: (g, n) => higher(mods, "concatMap", g, n),
  exhaustMap: (g, n) => higher(mods, "exhaustMap", g, n),
  map: (g, n) => mods.transform.map(g, n.id, n.deps[0], callback(n.args, g), { recipe: callbackRecipe(n.args) }),
  filter: (g, n) => mods.transform.filter(g, n.id, n.deps[0], callback(n.args, g), { recipe: callbackRecipe(n.args) }),
  tap: (g, n) => mods.transform.tap(g, n.id, n.deps[0], callback(n.args, g), { recipe: callbackRecipe(n.args) }),
  scan: (g, n) => mods.accumulate.scan(g, n.id, n.deps[0], callback(n.args, g), n.args.seed, { recipe: callbackRecipe(n.args) }),
  reduce: (g, n) => mods.accumulate.reduce(g, n.id, n.deps[0], callback(n.args, g), n.args.seed, { recipe: callbackRecipe(n.args) }),
  sample: (g, n) => mods.notifier.sample(g, n.id, n.deps[0], n.deps[1]),
  takeUntil: (g, n) => mods.notifier.takeUntil(g, n.id, n.deps[0], n.deps[1]),
  buffer: (g, n) => mods.notifier.buffer(g, n.id, n.deps[0], n.deps[1]),
  bufferCount: (g, n) => mods.notifier.bufferCount(g, n.id, n.deps[0], n.args.n),
  distinctUntilChanged: (g, n) => mods.compare.distinctUntilChanged(g, n.id, n.deps[0], n.args ? { equal: callback(n.args, g), recipe: callbackRecipe(n.args) } : {}),
  pairwise: (g, n) => mods.compare.pairwise(g, n.id, n.deps[0]),
  take: (g, n) => mods.select.take(g, n.id, n.deps[0], n.args.n),
  skip: (g, n) => mods.select.skip(g, n.id, n.deps[0], n.args.n),
  takeWhile: (g, n) => mods.select.takeWhile(g, n.id, n.deps[0], callback(n.args, g), { recipe: callbackRecipe(n.args) }),
  first: (g, n) => mods.select.first(g, n.id, n.deps[0], n.args ? { p: callback(n.args, g), recipe: callbackRecipe(n.args) } : {}),
  last: (g, n) => mods.select.last(g, n.id, n.deps[0], n.args ? { p: callback(n.args, g), recipe: callbackRecipe(n.args) } : {}),
  // Helpers that only shape a trace's input. They carry recipes so a trace can hold them across a
  // restore step.
  arrays: (g, n) => g.node(n.id, n.deps, arraysFn, { recipe: { ref: "trace.arrays", config: null } }),
  empty: (g, n) => g.node(n.id, [], emptyFn, { recipe: { ref: "trace.empty", config: null } }),
  once: (g, n) => g.node(n.id, [], onceFn(n.args), { recipe: { ref: "trace.once", config: n.args } }),
}; return all; };
// arrays: each element of its source's value is one array it sends, in one run: a list is that
// list as DATA, "INVALIDATE" and "COMPLETE" are those messages, and { error } is an ERROR.
const arraysFn = (ctx) => {
  for (const value of ctx.deps[0].waves.flat()) {
    for (const array of value) {
      if (Array.isArray(array)) ctx.down(array.map((v) => ["DATA", v]));
      else if (array === "INVALIDATE" || array === "COMPLETE") ctx.down([[array]]);
      else if (array && Object.hasOwn(array, "error")) ctx.down([["ERROR", array.error]]);
      else throw new Error(`the arrays helper cannot send ${JSON.stringify(array)}`);
    }
  }
};
const emptyFn = (ctx) => ctx.down([["COMPLETE"]]);
const onceFn = ({ value }) => (ctx) => ctx.down([["DATA", value]]); // sends as it is activated
const helperRecipes = (mods, jobs) => ({ "trace.job": (config, at) => jobFn(config, at.g, jobs), "trace.arrays": () => arraysFn, "trace.empty": () => emptyFn, "trace.once": onceFn, "trace.callback": (config, at) => callback(config, at.g), "trace.handler": (config, at) => handlerFn(mods.recover.relay, config, at.g), "trace.follow": (config, at) => followFn(mods["higher-order"].relay, config, at.g) });

const STEPS = new Set(["subscribe", "unsubscribe", "set", "invalidate", "complete", "error", "batch", "restore", "replace", "advance", "resolve", "reject"]);
const flat = (steps) => steps.flatMap((step) => (step[0] === "batch" ? [step, ...flat(step[1])] : [step]));

// Why a trace cannot be run here, or null. A trace that cannot be run is skipped by name; it is
// never passed.
export function unrunnable(trace) {
  const known = builders(MODULES);
  const missing = [...new Set(trace.nodes.map((n) => n.op).filter((op) => op && !known[op]))];
  if (missing.length) return `the reference has no ${missing.join(", ")}`;
  const steps = [...new Set(flat(trace.steps).map((step) => step[0]).filter((kind) => !STEPS.has(kind)))];
  return steps.length ? `the runner has no ${steps.join(", ")} step` : null;
}

const OCCURRENCES = new Set(["DATA", "INVALIDATE", "COMPLETE", "ERROR"]);
function occurrences(entries) {
  const groups = new Map();
  for (const [to, from, msgs] of entries) {
    const kept = msgs.filter((m) => OCCURRENCES.has(m[0]));
    if (!kept.length) continue;
    const key = `${to}\u0000${from}`;
    if (!groups.has(key)) groups.set(key, [to, from, []]);
    groups.get(key)[2].push(...kept);
  }
  return [...groups.values()];
}

// An expectation writes ["ERROR"] without a payload for an ERROR that a throw produced, and then
// matches any payload: the traces were written while how a thrown value became a payload was each
// runtime's. Since graphrefly:D824 R-failure gives it, and an expectation may name the payload.
//
// A step is compared receiver by receiver: what one sink received from one node is compared in
// order. Which sink received first is not part of an expectation, whether the sinks are of
// different nodes, for which no contract and no kernel rule gives an order (graphrefly:B148), or of
// one node, whose arrays R-wave gives to one subscriber and then the next without saying which.
// That one subscriber is served before the next is R-wave's to hold, not a trace's.
const key = (entry) => JSON.stringify([entry[0], entry[1]]); // no two pairs of names share one
const byReceiver = (step) => {
  const groups = new Map();
  for (const entry of step) groups.set(key(entry), [...(groups.get(key(entry)) ?? []), entry]);
  return groups;
};
const sameEntries = (got, expect) => {
  const loose = got.map((entry, j) => [entry[0], entry[1], entry[2].map((m, k) => {
    const wanted = expect[j]?.[2]?.[k];
    return m[0] === "ERROR" && Array.isArray(wanted) && wanted.length === 1 && wanted[0] === "ERROR" ? ["ERROR"] : m;
  })]);
  return isDeepStrictEqual(loose, expect);
};
// The nodes of a step whose sinks received something other than expected.
const differingNodes = (got, expect) => {
  const have = byReceiver(got);
  const want = byReceiver(expect);
  const differ = [...new Set([...have.keys(), ...want.keys()])].filter((at) => !sameEntries(have.get(at) ?? [], want.get(at) ?? []));
  return [...new Set(differ.map((at) => JSON.parse(at)[1]))];
};
export function matches(got, expect) {
  return got.length === expect.length && got.every((step, i) => differingNodes(step, expect[i]).length === 0);
}

// What the sinks received during each step, at the trace's detail, and the graph it ended on. A
// restore step captures the graph and goes on with the restored one, which has no subscribers;
// only nodes built with a recipe can be captured, so a trace with a kernel-sugar node cannot take
// the step. A replace step gives an operator node of the trace a new instance of the same operator
// and args over the dependencies it names: the node's builder runs on a graph whose node() is the
// kernel's replace, which keeps the node's policies. An advance step moves the run's own clock
// (clock.mjs), whose timers the run's graph is given, as is the graph of a restore; no other step
// takes time, and a restore leaves the captured graph's timers behind. `reverse` fires timers due at the same instant
// in the other order, which no expectation rests on. `late()` is what any sink received after the
// last step returned.
function session(trace, edited = {}, { reverse = false } = {}) {
  const mods = { ...MODULES, ...edited };
  const clock = createClock({ reverse });
  const jobs = [];
  const build = builders(mods, jobs);
  const registry = { ...mods.time.timeRecipes, ...mods.recover.recoverRecipes, ...mods.notifier.notifierRecipes, ...mods.transform.transformRecipes, ...mods.accumulate.accumulateRecipes, ...mods.compare.compareRecipes, ...mods.select.selectRecipes, ...mods.combine.combineRecipes, ...mods.state.stateRecipes, ...mods.gate.gateRecipes, ...mods["higher-order"].higherOrderRecipes, ...mods.async.asyncRecipes, ...helperRecipes(mods, jobs) };
  let g = createGraph({ timers: clock.timers });
  const sinks = new Set();
  const request = (step) => {
    const [kind, a, b] = step;
    if (kind === "subscribe") { g.subscribe(a, b); sinks.add(`${a}\u0000${b}`); }
    else if (kind === "unsubscribe") {
      if (!sinks.delete(`${a}\u0000${b}`)) throw new Error(`the trace unsubscribes ${a} from ${b}, which it never subscribed`);
      g.unsubscribe(a, b);
    } else if (kind === "set") g.set(a, b);
    else if (kind === "invalidate") g.invalidate(a);
    else if (kind === "complete") g.complete(a);
    else if (kind === "error") g.error(a, b);
    else if (kind === "batch") g.batch(() => a.forEach((inner) => request(inner)));
    else if (kind === "replace") {
      const n = trace.nodes.find((node) => node.id === a);
      if (!n || n.state) throw new Error(`the trace replaces ${a}, which is not one of its operator nodes`);
      const live = g;
      const replacing = Object.create(live, { node: { value: (id, deps, fn, options = {}) => live.replace(id, deps, fn, { setup: options.setup, recipe: options.recipe }) } });
      checkNode({ ...n, deps: b });
      build[n.op](replacing, { ...n, deps: b });
    }
    else if (["advance", "restore", "resolve", "reject"].includes(kind)) throw new Error(`a batch holds no ${kind} step`);
    else throw new Error(`the reference runner has no ${kind} step`);
  };
  for (const n of trace.nodes) {
    checkNode(n);
    if (n.state) { if (n.state.length) g.state(n.id, n.state[0]); else g.state(n.id); } else build[n.op](g, n);
  }
  // Settles the oldest unsettled job that `node` started for `input`. A trace that names a job
  // which was never started is refused; on an edited module, whose operator may not have started
  // the job, the step settles nothing, so that the trace goes on and shows what differs.
  const settle = (kind, node, input, value) => {
    const job = jobs.find((j) => j.node === node && !j.settled && isDeepStrictEqual(j.input, input));
    if (!job && Object.keys(edited).length) return;
    if (!job) throw new Error(`the trace settles a job of ${node} for ${JSON.stringify(input)}, and none is unsettled`);
    job.settled = true;
    job[kind](value);
  };
  // Makes one step, and gives a reader of what the sinks received since it began.
  const take = (step) => {
    if (step[0] === "restore") { g = restore(JSON.parse(JSON.stringify(capture(g))), registry, { timers: clock.timers }); sinks.clear(); clock.drop(); return () => []; }
    const on = g;
    const start = on.trace.length;
    if (step[0] === "advance") clock.advance(step[1]);
    else if (step[0] === "resolve" || step[0] === "reject") settle(step[0], step[1], step[2], step[3]);
    else request(step);
    return () => {
      const entries = on.trace.slice(start).map((entry) => [entry.to, entry.from, entry.msgs]);
      return trace.detail === "occurrences" ? occurrences(entries) : entries;
    };
  };
  const late = () => {
    const last = g;
    const end = last.trace.length;
    return () => last.trace.slice(end).map((entry) => [entry.to, entry.from, entry.msgs]);
  };
  return { take, late };
}

// Whether a trace holds a job: a latestAsync, also as the inner of a retry or a repeat, or a step
// that settles one. A job's result reaches the graph later, so such a trace is run step by step
// with a wait after each (runTraceLater); every other trace is run at once (runTraceOn).
export const settles = (trace) => trace.nodes.some((n) => n.op === "latestAsync" || n.args?.of?.op === "latestAsync")
  || flat(trace.steps).some((step) => step[0] === "resolve" || step[0] === "reject");
const turn = () => new Promise((resolve) => setImmediate(resolve));

export function runTraceOn(trace, edited = {}, options = {}) {
  if (settles(trace)) throw new Error(`trace ${trace.id ?? ""} holds a job, and is run with runTraceLater`);
  const run = session(trace, edited, options);
  const got = trace.steps.map((step) => run.take(step)());
  return { got, late: run.late() };
}
export async function runTraceLater(trace, edited = {}, options = {}) {
  const run = session(trace, edited, options);
  const got = [];
  for (const step of trace.steps) {
    const read = run.take(step);
    await turn();
    got.push(read());
  }
  return { got, late: run.late() };
}
// Either, as the trace needs.
export const runTraceAny = async (trace, edited, options) => (settles(trace) ? runTraceLater(trace, edited, options) : runTraceOn(trace, edited, options));

export const runTrace = (trace, edited) => runTraceOn(trace, edited).got;

// A trace passes when every step matches and nothing more arrives within one turn of the event
// loop after the last step, which catches a promise or an immediate timer the run started; a
// host timer of a few milliseconds, started beside the graph's timers, is past this
// check.
export async function passes(trace, edited) {
  return (await differing(trace, edited)).size === 0;
}

// The nodes whose sinks received something other than the trace expects in some step, and every
// node that sent late. Empty when the trace passes.
export async function differing(trace, edited) {
  const { got, late } = await runTraceAny(trace, edited);
  const nodes = new Set();
  got.forEach((step, i) => { for (const node of differingNodes(step, trace.expect[i] ?? [])) nodes.add(node); });
  await new Promise((resolve) => setTimeout(resolve, 0));
  for (const entry of late()) nodes.add(entry[1]);
  return nodes;
}
