// GraphReFly kernel reference interpreter.
//
// Non-normative. Implements a subset of the kernel concerns in
// sessions/active/SESSION-kernel-module-classification.md (DS-17); see README.md for
// what is covered and what is not. Comments cite the DS-17 principles (P1-P10).
//
// The interpreter is deterministic and has no dependencies. A node function has the
// TS baseline's shape, (ctx) => void (R-invocation): it reads ctx.deps and ctx.state
// and emits only through ctx.down. Every array delivered to a sink is appended to
// graph.trace, which is the observable behavior under test.
//
// Arrays keep their boundaries (R-wave): each ctx.down call is its own array,
// and a node may send several arrays in one wave. Subscribers receive each array;
// a dependent function sees them per dependency as ctx.deps[i].waves, like TS waveData.

// The closed set of message types (K1). Control is not a message (P11, K9), and there is
// no TEARDOWN: a lifetime ends at the last unsubscribe (K7). Both decided 2026-11-09.
export const TIER = Object.freeze({
  START: 0,
  PENDING: 2,
  DATA: 3, RESOLVED: 3,
  INVALIDATE: 4,
  COMPLETE: 5, ERROR: 5,
});

export class KernelError extends Error {}

// R-naming: only mount traversal may assemble a qualified address.
export function assertLocalName(name) {
  if (typeof name === "string" && name.includes("::")) {
    throw new KernelError("name must not contain '::'");
  }
  if (typeof name === "string" && (name.startsWith(":") || name.endsWith(":"))) {
    throw new KernelError("name must not start or end with ':'");
  }
}

const isValue = (m) => m[0] === "DATA" || m[0] === "RESOLVED";
const isTerminal = (m) => m[0] === "COMPLETE" || m[0] === "ERROR";
// K2/K6: each of these releases a connection's dirty membership.
const settles = (m) => isValue(m) || isTerminal(m) || m[0] === "INVALIDATE";
const messageOf = (e) => (e instanceof Error ? e.message : e);
// R-messages: DATA carries exactly one payload, ERROR one that is not a boolean, and the other
// types none. (graphrefly-ts keeps a dependency's terminal as true or the ERROR payload, so there
// a boolean payload would be read as COMPLETE; here the terminal is the message.) Refused
// where a message is given: ctx.down, the host's writes and a construction seed (graphrefly:D814).
function assertPayload(m) {
  const one = m.length === 2 && m[1] !== undefined;
  if (m[0] === "DATA") { if (!one) throw new KernelError("DATA carries exactly one payload"); return; }
  if (m[0] === "ERROR") {
    if (!one || typeof m[1] === "boolean") throw new KernelError("ERROR carries exactly one payload, and not a boolean");
    return;
  }
  if (m.length !== 1) throw new KernelError(`${m[0]} carries no payload`);
}
// What a failure gives as its ERROR payload: an Error's message, or the thrown value. A throw of
// nothing or of a boolean is not a payload, so the payload is the empty string, the one form every
// runtime holds (R-failure@4, graphrefly:D814).
export function errorPayload(e) {
  const payload = messageOf(e);
  return payload === undefined || typeof payload === "boolean" ? "" : payload;
}
// R-node@4 (graphrefly:D823): the kernel keeps a recipe as it was given, in a copy of its own, and
// hands out a copy. Plain objects and arrays are copied; whatever else a recipe holds is kept as it
// is (it is not JSON, so no capture takes it). The kernel still never interprets a recipe.
const copyData = (value, seen = new Map()) => {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) { const out = []; seen.set(value, out); for (const item of value) out.push(copyData(item, seen)); return out; }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  const out = {}; seen.set(value, out);
  // Each key is defined, not assigned: JSON.parse gives an own key named __proto__, and assigning
  // it would set the copy's prototype and lose the key (until 2026-12-07, graphrefly:B157).
  for (const [key, item] of Object.entries(value)) Object.defineProperty(out, key, { value: copyData(item, seen), writable: true, enumerable: true, configurable: true });
  return out;
};

// replaced: the dependency got a new instance while this node stayed active, and the function has
// not run since (R-invocation).
const freshInput = () => ({ has: false, value: undefined, ended: null, frames: [], invalidated: false, replaced: false });
// K2 (decided by the user 2026-11-09): every array that carries DATA, RESOLVED, INVALIDATE
// or a terminal marks the sender's cone pending and gets the kernel's prefix, whatever the
// receivers' policies, so a fan-in waits for all of a wave's input and a manual node runs
// once on it. (INVALIDATE joined the terminals the same day, once it got a manual policy.)
const marks = (m) => isValue(m) || isTerminal(m) || m[0] === "INVALIDATE";
const hasMark = (frames) => frames.some((f) => f.some(marks));

// One submitted array, checked and split into the arrays that are published. Messages
// keep the order the author wrote; nothing is sorted by tier (DS-17 O13). A terminal
// must come last. An INVALIDATE removes everything before it in the same array, and
// goes out as an array of its own, so INVALIDATE never shares an array with a value:
// [1, INV, 2, 3] is published as [INV] then [2, 3]. Rejections throw, before anything
// is accepted. RESOLVED never reaches here from a node or the host: only the kernel sends it
// (decided by the user 2026-11-10, after the second reviews), so DATA and RESOLVED cannot meet.
function prepare(msgs) {
  for (const m of msgs) {
    if (!(m[0] in TIER)) throw new KernelError(`unknown message type ${m[0]}`);
    assertPayload(m);
  }
  const end = msgs.findIndex(isTerminal);
  if (end >= 0 && end < msgs.length - 1) throw new KernelError("a terminal must be the last message of its array");
  const cut = msgs.map((m) => m[0]).lastIndexOf("INVALIDATE");
  const rest = msgs.slice(cut + 1);
  const frames = cut >= 0 ? [[["INVALIDATE"]]] : [];
  if (rest.length) frames.push(rest);
  return frames;
}

export function format(entry) {
  const body = entry.msgs.map((m) => (m.length > 1 ? `${m[0]}(${JSON.stringify(m[1])})` : m[0])).join(", ");
  return `${entry.to} <- ${entry.from}: [${body}]`;
}

// The host's timers, { set(fn, ms) -> handle, clear(handle) }: what a graph holds when it was
// given none.
export const hostTimers = Object.freeze({ set: (fn, ms) => setTimeout(fn, ms), clear: (handle) => clearTimeout(handle) });

// `timers` are what the graph gives to what is built in it and waits (graphrefly:D832). The
// kernel holds them and calls neither function: where a timer comes from is no message behavior.
export function createGraph({ report: hostReport, requireRecipe = false, timers = hostTimers } = {}) {
  const nodes = new Map();
  const seedNamed = new Set(); // every id a seed has named: only such a node can be depended on before it is made
  const trace = [];
  // K10, D812 (decided by the user 2026-11-18): a graph may be created to require a recipe on every
  // computed instance, so a missing one is found when the instance is made and not at the next
  // capture. The kernel checks only that a recipe was given, whatever it is; it still never reads one.
  const assertRecipe = (where, opts) => {
    if (requireRecipe && opts?.recipe == null) throw new KernelError(`${where}: this graph requires a recipe on every computed node`);
  };
  // P10/R-operation-failure: a failure with no caller to return to goes to the host
  // reporter if the host configured one. Without one the kernel keeps no failure
  // history. A reporter that throws is ignored, so it cannot break the wave it reports.
  const report = (entry) => {
    if (!hostReport) return;
    try { hostReport(entry); } catch { /* the reporter's own failure has nowhere to go */ }
  };
  let staging = null;   // Map<nodeId, { msgs, lifetime }> while a batch body runs
  let batchRequests = null; // requests made in that body, run after its commit (O3, K8)
  let busy = false;     // K8: the kernel is running a request (wave, activation, release)
  const queue = [];     // K8: requests that arrived while busy, run in arrival order
  let serial = 0;       // counts requests as they start: a queued request carries the one it was asked in
  let running = null;   // the node whose function is executing; runs never nest (K8)

  const nodeOf = (id) => {
    const n = nodes.get(id);
    if (!n) throw new KernelError(`unknown node ${id}`);
    return n;
  };

  // True when node n depends, directly or transitively, on node targetId.
  // Through current or declared dependencies: a node's dependencies go back to the declared ones
  // when its lifetime closes (F7), so a path on either could form a cycle later. Found by the
  // migration of the rewire tests (2026-11-10): checking current ones only let a rewire and a
  // later end leave a cycle.
  // Also through the dependencies a seed holds for a first lifetime, which a restored node starts
  // on at its first activation (R-request-order@6, graphrefly:D822): until then they are neither
  // current nor declared. A seed may name a node not made yet: the name counts, so that the node
  // is checked when it is made (R-request-order@7, graphrefly:D826), and there is nothing to follow
  // from it until then.
  const edgesOf = (n) => [...new Set([...n.deps, ...n.declaredDeps, ...(n.seedDeps ?? [])])];
  // On an explicit list, so the call stack does not bound a chain's length.
  const dependsOn = (n, targetId) => {
    const seen = new Set(edgesOf(n));
    for (const d of seen) { // a Set gives what is added while it is walked
      if (d === targetId) return true;
      if (nodes.has(d)) for (const e of edgesOf(nodeOf(d))) seen.add(e);
    }
    return false;
  };

  function makeNode(id, kind, deps, fn, opts, initial) {
    assertLocalName(id);
    if (nodes.has(id)) throw new KernelError(`duplicate node ${id}`);
    if (kind === "node") assertRecipe(id, opts);
    for (const d of deps) nodeOf(d); // P1: dependencies are declared and must exist
    // R-request-order@7 (graphrefly:D826): nothing depends on a node that does not exist yet,
    // except through a seed that named it. Its dependencies, and those its own seed gives its first
    // lifetime, may not depend on it.
    const named = seedNamed.has(id);
    for (const d of [...deps, ...(opts?.seed?.deps ?? [])]) {
      if (d === id || (named && nodes.has(d) && dependsOn(nodeOf(d), id))) throw new KernelError(`node: ${id} would depend on itself through ${d}`);
    }
    // H4, optional (2026-11-08, for restore): { values?, ended?, state?, deps? } gives a computed
    // node its last array's values, terminal and private state without running its fn, and the
    // dependencies its first lifetime starts on when a ctx.rewire had changed them (2026-11-10, F6).
    const seed = opts?.seed; // seed.deps may name nodes made later; activation checks them
    for (const v of seed?.values ?? []) assertPayload(["DATA", v]);
    if (seed?.ended != null) {
      if (!Array.isArray(seed.ended) || !isTerminal(seed.ended)) throw new KernelError("a seed's terminal is COMPLETE or ERROR");
      assertPayload(seed.ended);
    }
    const values = seed ? [...(seed.values ?? [])] : initial !== undefined ? [initial] : [];
    for (const d of seed?.deps ?? []) seedNamed.add(d);
    const n = {
      id, kind, deps, fn,
      // F7 (decided by the user 2026-11-10): the declared dependencies, the definition's; `deps` is
      // the current lifetime's, which ctx.rewire may change and which goes back to these when the
      // lifetime closes.
      declaredDeps: deps,
      seedDeps: seed?.deps ? [...seed.deps] : null, // the first lifetime's, from a restore
      terminal: { complete: "auto", error: "auto", ...(opts?.terminal ?? {}) }, // O6
      // K6 (decided by the user 2026-11-09): auto, an input's INVALIDATE invalidates this node
      // without running its function; manual, it is the function's input (ctx.deps[i].invalidated).
      invalidate: opts?.invalidate ?? "auto",
      quiet: Boolean(opts?.quiet), // H6: consumes input waves without forwarding PENDING
      // K7 (decided by the user 2026-11-10): setup(ctx) runs once per lifetime, before the
      // function's first run in it; a function it returns is the lifetime's cleanup. Like the
      // function it belongs to the instance, and a replace gives the new one its own (the user's
      // choice after the second reviews, 2026-11-10; until then it stayed with the node).
      setup: opts?.setup ?? null,
      // K10: an opaque description of how the instance was built, such as a checkpoint recipe
      // { ref, config }. The kernel stores it with the definition and never reads it (2026-11-10).
      recipe: copyData(opts?.recipe ?? null),
      // H4: an opaque note in the seed, handed to the seeded instance's first run as ctx.seed and
      // to no other run (2026-11-10, so a restore's first-activation check follows the instance).
      seedNote: seed?.note,
      subs: [],            // ordered: { kind: "sink", id, cb } | { kind: "node", id, dep }
      active: false,
      lifetime: null,      // K7: the current lifetime of a computed node, see openLifetime; while it
                           // closes it is no longer open, and once closed it is gone
      // K3 (2026-11-08): the DATA values of the last array that had any, in order. The retained
      // value is the last of them; a new subscriber's START snapshot carries them all.
      values,
      has: values.length > 0,
      cache: values.at(-1),
      ended: seed?.ended ?? null, // P5: COMPLETE/ERROR message once output has ended
      privateState: seed?.state,
      pending: false,    // P3: notified in the current wave and not settled yet (stale)
      pendingDeps: new Set(),
      // Per dependency: the latest value and terminal received, and this wave's arrays.
      inputs: deps.map(freshInput),
      created: nodes.size, // its place in creation order (R-request-order)
    };
    nodes.set(id, n);
    return n;
  }

  // D808: host input and quiet synchronous output are staged. Late ctx.down is
  // an ordinary request after commit, independent of commit success. Staging is one
  // accumulated array per node (R-wave-boundary). A submission that would make that
  // array invalid (DATA and RESOLVED together, K2) is rejected and leaves the earlier
  // staging as it was.
  function stage(n, lifetime, msgs) {
    const entry = staging.get(n.id) ?? { msgs: [], lifetime };
    const all = [...entry.msgs, ...msgs];
    try { prepare(all); } catch (e) { throw new KernelError(`${n.id}: ${messageOf(e)} (batch)`); }
    entry.msgs = all;
    staging.set(n.id, entry);
  }

  // ---- Out-of-wave requests (P7, K8) --------------------------------------
  //
  // A request that arrives while the kernel is busy (from a sink callback, from output a
  // node sends after its invocation returned, or from a node function that reaches the
  // graph through a closure) is not run inside the current wave. It waits and runs
  // afterwards as its own request, in arrival order. Running it immediately would let
  // one wave's cone grow after parts of it settled.

  function request(op) {
    if (batchRequests) { batchRequests.push(op); return; } // the batch's wave has not run yet
    if (busy) { op.askedIn = serial; op.by = running; queue.push(op); return; }
    busy = true;
    serial += 1;
    try { op(); } finally { // what op threw goes on to its caller once the queue has run
      busy = false;
      while (queue.length) {
        functionsInCreationOrder();
        const next = queue.shift();
        busy = true;
        serial += 1;
        try { next(); } catch (e) {
          report({ source: "queued request", error: messageOf(e) }); // its caller has returned
        } finally { busy = false; }
      }
    }
  }

  // R-request-order: the requests node functions made during the request that just ended run in
  // the order their nodes were created, each node's own in the order it made them, at the places
  // in the queue that such requests were made at. The order they were made in follows the order
  // functions ran, which follows the order sinks subscribed and a batch's writes were made, and a
  // restored graph keeps neither. All of a function's requests move together: a node that asks
  // for a replace and then for its own rewire, as a mergeMap does, gets them in that order. A
  // request made in a batch body is the body's and keeps the body's order; the commit of a batch a
  // function opened is that function's request.
  function functionsInCreationOrder() {
    const slots = queue.flatMap((op, i) => (op.by && op.askedIn === serial ? [i] : []));
    const sorted = slots.map((i) => queue[i]).sort((x, y) => x.by.created - y.by.created);
    slots.forEach((i, k) => { queue[i] = sorted[k]; });
  }

  // ---- Lifetimes (P6, K7) -------------------------------------------------
  //
  // A computed node gets a new lifetime on each activation. Everything a function gets
  // through ctx belongs to the lifetime of the invocation that received it. Closing a
  // lifetime (last release or terminal) aborts its signal, releases dependencies in
  // declaration order, then runs the cleanup its setup returned, if any.
  // Output sent through a closed lifetime's ctx is dropped.

  function openLifetime(n) {
    n.lifetime = { open: true, controller: null, setupDone: false, cleanup: null };
  }

  function runCleanup(n, f) {
    try { f(); } catch (e) {
      report({ source: `cleanup ${n.id}`, error: messageOf(e) }); // P10: not n's ERROR
    }
  }

  function closeLifetime(n) {
    const lifetime = n.lifetime;
    if (!lifetime?.open) return;
    lifetime.open = false;
    lifetime.controller?.abort();
    releaseDeps(n);
    // F7: a rewire belongs to the lifetime that asked for it; the next one starts from the
    // declared dependencies.
    n.deps = n.declaredDeps;
    n.inputs = n.deps.map(freshInput);
    const { cleanup } = lifetime;
    lifetime.cleanup = null;
    if (cleanup) runCleanup(n, cleanup); // it may still read the retiring private state
    // Private state belongs to the lifetime, so it goes when the lifetime closes, also when the
    // node ends (decided by the user 2026-11-10; an ended node kept it until it deactivated).
    n.privateState = undefined;
    n.lifetime = null;
  }

  // A replace or rewire must not make n depend on itself, through current or declared
  // dependencies (R-request-order). Checked when it is asked for and again when it runs: requests
  // queued together, such as two replaces in one batch, can each be acyclic alone and form a
  // cycle together (F 2.9 of the D797 migration review, 2026-11-11). A queued request refused when
  // it runs goes to the host reporter as a queued request's failure.
  function assertAcyclic(op, n, deps) {
    for (const d of deps) {
      if (d === n.id || dependsOn(nodeOf(d), n.id)) throw new KernelError(`${op}: ${n.id} would depend on itself through ${d}`);
    }
  }

  // R-subscription@5 (graphrefly:D827): what a request would activate must be able to start. An
  // inactive node starts on its seed's list where it has one, and a seed may name a node that was
  // never made; found only while acquiring, that left the node, and every node being activated on
  // the way, marked active and half connected. Checked before anything changes.
  function assertStartable(n, seen = new Set()) {
    if (n.active || n.kind === "state" || n.ended || seen.has(n.id)) return;
    seen.add(n.id);
    for (const d of n.seedDeps ?? n.deps) {
      if (!nodes.has(d)) throw new KernelError(`${n.id} cannot start: its seed names ${d}, which does not exist`);
      assertStartable(nodeOf(d), seen);
    }
  }

  function activate(n) {
    n.active = true;
    // P5: an ended node is connected and gives its snapshot, but never runs again.
    if (n.kind === "state" || n.ended) return;
    openLifetime(n);
    if (n.seedDeps) { n.deps = n.seedDeps; n.inputs = n.deps.map(freshInput); n.seedDeps = null; }
    acquireDeps(n);
    // Nothing subscribes to this node yet, so publishing its output only sets the retained
    // value that the new subscriber's START snapshot will carry.
    down(n, firstRun(n));
  }

  // The first invocation of a lifetime sees each dependency's snapshot as its input. Waiting
  // for every dependency to have a value is a sugar policy, not a kernel gate. K5 applies to
  // the terminal a snapshot carries when a dependency has ended, as in settle: with auto policy
  // an ERROR ends the node without running its function, and once every dependency has ended,
  // COMPLETE follows the run (dropped if the run ended the node itself).
  function firstRun(n) {
    const depError = n.inputs.map((input) => input.ended).find((t) => t?.[0] === "ERROR");
    const out = depError && n.terminal.error === "auto" ? [[depError]] : invoke(n);
    n.inputs.forEach((input) => { input.frames = []; });
    const allEnded = n.deps.length > 0 && n.inputs.every((input) => input.ended);
    return n.terminal.complete === "auto" && allEnded ? [...out, [["COMPLETE"]]] : out;
  }

  function acquireDeps(n) {
    n.deps.forEach((_, i) => acquire(n, i));
  }

  function acquire(n, i) {
    const dep = nodeOf(n.deps[i]);
    if (!dep.active) activate(dep);
    dep.subs.push({ kind: "node", id: n.id, dep: i });
    n.inputs[i] = snapshotInput(dep);
  }

  // K3: what a new subscriber gets after START: the retained values, then the terminal (P5).
  function snapshotOf(n) {
    return [...n.values.map((v) => ["DATA", v]), ...(n.ended ? [n.ended] : [])];
  }

  // K3: a dependency's START snapshot is the first input it gives a new connection.
  function snapshotInput(dep) {
    const snapshot = snapshotOf(dep);
    return { has: dep.has, value: dep.cache, ended: dep.ended, frames: snapshot.length ? [snapshot] : [] };
  }

  function release(dep, sub) {
    const i = dep.subs.indexOf(sub);
    if (i >= 0) dep.subs.splice(i, 1);
    if (dep.subs.length === 0 && dep.active) deactivate(dep);
  }

  function releaseDeps(n) {
    n.deps.forEach((depId, i) => {
      const dep = nodeOf(depId);
      const sub = dep.subs.find((s) => s.kind === "node" && s.id === n.id && s.dep === i);
      if (sub) release(dep, sub);
    });
  }

  function deactivate(n) {
    n.active = false;
    if (n.kind === "state") return; // K7: plain state keeps its value across disconnect
    closeLifetime(n);
    n.privateState = undefined;
    n.inputs = n.deps.map(freshInput);
    if (!n.ended) {
      // K7: a computed node clears its output for a fresh activation.
      n.has = false;
      n.cache = undefined;
      n.values = [];
    }
  }

  // ---- Invocation (K4, P4, P9, P10) ---------------------------------------
  //
  // ctx.down called while the function runs is this invocation's output; each call is
  // its own array (R-wave-boundary). Called after the function returned, it is a new
  // wave from this node (P9): the kernel neither knows nor cares that the caller was
  // async. Called after the lifetime closed, it is dropped (R-ctx-lifetime).

  function invoke(n) {
    const lifetime = n.lifetime;
    const out = [];
    let invoking = true;
    const assertInvocation = () => {
      if (!invoking) throw new KernelError("ctx.deps is only available during setup or function invocation");
    };
    const deps = n.inputs.map((input, i) => {
      const snapshot = {
        id: n.deps[i],
        waves: input.frames.filter((f) => f.some(isValue))
          .map((f) => f.filter((m) => m[0] === "DATA").map((m) => m[1])),
        terminal: input.frames.flat().find(isTerminal) ?? null,
        invalidated: n.invalidate === "manual" && input.invalidated,
        replaced: input.replaced === true,
        has: input.has,
        value: input.value,
      };
      return Object.defineProperties({}, Object.fromEntries(Object.entries(snapshot).map(([key, value]) =>
        [key, { enumerable: true, get() { assertInvocation(); return value; } }])));
    });
    for (const input of n.inputs) input.replaced = false; // this run is told, and no later one
    const ctx = {
      get deps() { assertInvocation(); return deps; },
      state: {
        // Cleanup can still read the retiring state; an old ctx never reaches a new lifetime.
        get: () => n.lifetime === lifetime ? n.privateState : undefined,
        set: (v) => { if (n.lifetime === lifetime && lifetime.open) n.privateState = v; },
      },
      down(msgs) {
        // DS-17 O11: PENDING is sent by the kernel only, as the prefix of a value array. So is
        // RESOLVED (decided by the user 2026-11-10): a function that has nothing to send sends
        // nothing, and a node marked pending that sent nothing gets the kernel's RESOLVED.
        // A node cannot open a notification and settle it later, so none spans time. START is
        // the kernel's too (decided by the user 2026-11-10, after graphrefly-py's migration found
        // it accepted): only subscribe and a replace send it, with the snapshot.
        const kernelOnly = msgs.find((m) => m[0] === "START" || m[0] === "PENDING" || m[0] === "RESOLVED");
        if (kernelOnly) throw new KernelError(`${n.id}: ${kernelOnly[0]} is sent by the kernel, not by node output`);
        const frames = prepare(msgs);
        if (invoking) { out.push(...frames); return; }
        later(n, lifetime, frames);
      },
      // Aborted when this lifetime closes; not by INVALIDATE or by a rerun. Created on
      // first access; first access after close returns an already aborted signal.
      get signal() {
        if (!lifetime.controller) {
          lifetime.controller = new AbortController();
          if (!lifetime.open) lifetime.controller.abort();
        }
        return lifetime.controller.signal;
      },
      rewire(deps) {
        if (!lifetime.open) return; // as ctx.down after close, before any check
        deps = [...deps]; // R-node@4: the list as it is now, not as it is when the request runs
        assertAcyclic("rewire", n, deps);
        request(() => {
          if (!lifetime.open || n.lifetime !== lifetime) return;
          assertAcyclic("rewire", n, deps);
          for (const d of deps) assertStartable(nodeOf(d));
          rewireNode(n, deps);
        });
      },
    };
    if (n.seedNote !== undefined) { ctx.seed = n.seedNote; n.seedNote = undefined; }
    running = n;
    try {
      // K7: the lifetime's setup runs first, once, in the same invocation: what it sends is
      // part of this invocation's output, and a throw ends the node like a throw of the function.
      if (!lifetime.setupDone) {
        lifetime.setupDone = true;
        const cleanup = n.setup?.(ctx);
        if (typeof cleanup === "function") lifetime.cleanup = cleanup;
      }
      n.fn(ctx);
    } catch (e) {
      return [[["ERROR", errorPayload(e)]]]; // P10, R-failure@5: what it sent before the throw is dropped
    } finally {
      running = null;
      invoking = false;
    }
    return out;
  }

  // Output that is not part of the current wave: sent after an invocation returned
  // (P9), or what a quiet node emits (H6). It becomes its own wave from n, its arrays
  // together. Only synchronous quiet output belongs to batch staging (D808).
  function later(n, lifetime, frames, stageWithBatch = false) {
    if (!frames.length) return;
    if (stageWithBatch && staging && lifetime.open) { stage(n, lifetime, frames.flat()); return; }
    request(() => {
      if (!lifetime.open || n.lifetime !== lifetime) return; // R-ctx-lifetime: old output is dropped
      runWave([{ node: n, frames }]);
    });
  }

  // ---- Waves (P3, K2, K6, H6) ---------------------------------------------

  // Marks every node reachable from n pending (TS _markDirty), and records in each which
  // inputs it waits on. P3: this reaches the whole cone before any settlement runs.
  // Membership is idempotent per connection. H6: a quiet node records its own pending
  // inputs but does not pass the notification on.
  function markPending(n) {
    for (const sub of n.subs) {
      if (sub.kind !== "node") continue;
      const m = nodeOf(sub.id);
      if (m.ended) continue;
      m.pendingDeps.add(sub.dep);
      if (!m.pending) {
        m.pending = true;
        if (!m.quiet) markPending(m);
      }
    }
  }

  function deliverToSink(sub, from, msgs) {
    trace.push({ to: sub.id, from, msgs });
    if (!sub.cb) return;
    try { sub.cb(msgs); } catch (e) {
      // P10: a sink failure has no node to end; it goes to the host reporter and the
      // remaining deliveries of the wave continue.
      report({ source: `sink ${sub.id}`, error: messageOf(e) });
    }
  }

  // A node's output for the wave is applied to what the node holds, then delivered
  // (TS _down).
  const down = (n, frames) => deliver(n, apply(n, frames));

  // Writes the node's own output into what it holds (value, invalidation, terminal) and
  // returns the arrays that remain to be sent. Like TS's _down before _emitToSubs.
  function apply(n, frames) {
    const out = [];
    for (const frame of frames) {
      if (n.ended) break; // P5: nothing after a terminal
      const f = [];
      const values = [];
      for (const m of frame) {
        if (m[0] === "DATA") { n.has = true; n.cache = m[1]; values.push(m[1]); }
        if (m[0] === "INVALIDATE") {
          // K6: effective only while a value is retained; a repeat is a no-op, as in TS
          // (nothing downstream still holds a value from this node). Since 2026-11-09 an
          // INVALIDATE also marks the cone, so a diamond's fan-in settles it once (K2).
          if (!n.has) continue;
          n.has = false;
          n.cache = undefined;
          n.values = [];
        }
        if (isTerminal(m)) n.ended = m;
        f.push(m);
      }
      if (values.length) n.values = values; // K3: an array with values replaces the retained ones
      if (f.length) out.push(f);
    }
    return out;
  }

  // Sends arrays already applied to n. All of them go to one subscriber, then the next,
  // so that a dependent settles once on all of them.
  function deliver(n, out) {
    // P4: a pending node that ends up with nothing settling still settles.
    if (n.pending && !out.some((f) => f.some(settles))) out = [...out, [["RESOLVED"]]];
    if (!out.length) return;
    if (hasMark(out) && !n.pending) {
      // A node emitting a value or a terminal without being pending (a source, later output,
      // or a node answering a wave it was not marked in) marks its own cone pending first (P3).
      n.pending = true;
      markPending(n);
    }
    n.pending = false; // settled: its subscribers now see its new state
    out = out.map((f) => (f.some(marks) ? [["PENDING"], ...f] : f)); // K2: one per marking array
    // K3: deliver to the subscriber list as it was when publication began.
    for (const sub of [...n.subs]) {
      if (sub.kind === "sink") for (const f of out) deliverToSink(sub, n.id, f);
      else receive(nodeOf(sub.id), sub.dep, out);
    }
    if (n.ended) closeLifetime(n); // K5/K7: an ended node closes its lifetime
  }

  function receive(m, i, frames) {
    if (m.ended) return;
    const input = m.inputs[i];
    for (const frame of frames) {
      const f = frame.filter((msg) => msg[0] !== "PENDING");
      for (const msg of f) {
        if (msg[0] === "DATA") { input.has = true; input.value = msg[1]; }
        if (msg[0] === "INVALIDATE") { input.has = false; input.value = undefined; }
        if (isTerminal(msg)) input.ended = msg;
      }
      input.frames.push(f); // P2: every occurrence and every array boundary is kept
    }
    if (frames.some((f) => f.some(settles))) m.pendingDeps.delete(i);
    if (m.pendingDeps.size === 0) settle(m);
  }

  function settle(m) {
    if (!m.inputs.some((input) => input.frames.length)) return;
    const clear = () => m.inputs.forEach((input) => { input.frames = []; input.invalidated = false; });

    // K5, error=auto: a dependency ERROR ends this node without running its function. An
    // INVALIDATE that came before it in the wave still takes effect first, whatever the
    // INVALIDATE policy, since the function will not run to handle it: the node does not end
    // holding a value its input has invalidated (found by formal/module_demand.tla, 2026-11-09).
    const depError = m.inputs.flatMap((input) => input.frames.flat()).find((x) => x[0] === "ERROR");
    if (depError && m.terminal.error === "auto") {
      const invalidatedFirst = m.inputs.some((input) => input.frames.some((f) => f[0]?.[0] === "INVALIDATE"));
      clear();
      const lead = invalidatedFirst ? apply(m, [[["INVALIDATE"]]]) : [];
      settleOutput(m, lead, [[depError]]);
      return;
    }

    // K6: what came before an INVALIDATE on an input is gone; what came after it is ordinary
    // input. Under the auto policy the INVALIDATE invalidates this node's value without running
    // the function for it, and is forwarded if the node had a value. Under the manual policy
    // it is the function's input (ctx.deps[i].invalidated), and the function decides what to
    // clear and whether to send INVALIDATE itself (decided by the user 2026-11-09, replacing
    // onInvalidate hooks). A quiet node passes an auto INVALIDATE on now too.
    const isInvalidate = (f) => f[0]?.[0] === "INVALIDATE";
    let lead = [];
    let invalidated = false;
    for (const input of m.inputs) {
      const at = input.frames.findLastIndex(isInvalidate);
      if (at < 0) continue;
      input.frames = input.frames.slice(at + 1);
      input.invalidated = true;
      invalidated = true;
    }
    if (invalidated && m.invalidate === "auto") lead = apply(m, [[["INVALIDATE"]]]); // [[INVALIDATE]] if m had a value, else []

    const rest = m.inputs.flatMap((input) => input.frames.flat());
    const manualTerminal = rest.some((x) =>
      isTerminal(x) && (x[0] === "COMPLETE" ? m.terminal.complete : m.terminal.error) === "manual");
    // K5, complete=auto: the node completes after the run that sees the last terminal, so that
    // run happens even when the terminal is its only input (R-terminals, C-17; C F9 of the D797
    // migration review, 2026-11-11: until then a terminal-only last input was not run).
    const allEnded = m.inputs.every((input) => input.ended);
    const lastAutoComplete = m.terminal.complete === "auto" && allEnded && rest.some(isTerminal);
    const runs = rest.some(isValue) || manualTerminal || lastAutoComplete || (invalidated && m.invalidate === "manual");
    const out = runs ? invoke(m) : [];
    clear();

    // K5, complete=auto: a separate postlude once every dependency has ended.
    const postlude = m.terminal.complete === "auto" && allEnded && !out.flat().some(isTerminal) ? [["COMPLETE"]] : [];
    settleOutput(m, lead, postlude.length ? [...out, postlude] : out);
  }

  // Every settlement shares the immediate-invalidation and deferred-output boundary.
  function settleOutput(m, lead, out) {
    if (m.quiet) {
      // H6: what a quiet node outputs is a later wave, its arrays of one settlement
      // together; nothing downstream waits on it, so silence needs no RESOLVED. Only an
      // auto INVALIDATE goes on now (R-wave), with its PENDING prefix.
      // Its pending mark is cleared first, so the forwarded INVALIDATE marks its cone pending
      // like any array a node sends unmarked, and a diamond below settles once (F 2.10 of the
      // D797 migration review, 2026-11-11: delivered while still pending, it marked nothing).
      m.pending = false;
      if (lead.length) deliver(m, lead);
      later(m, m.lifetime, out, true);
      return;
    }
    // The postlude goes out in the same delivery as the run's output, so dependents settle
    // once on both: delivered on its own, a terminal would mark the cone pending a second
    // time in this wave (K2), and a manual dependent would run twice (formal/kernel_wave.tla).
    deliver(m, [...lead, ...apply(m, out)]); // P4: adds RESOLVED if silent
  }

  function runWave(entries) {
    entries = entries.filter(({ node }) => !node.ended); // P5: input to an ended source is dropped
    if (!entries.length) return;
    // P3: mark every source of the wave pending before any settlement (batch, K2).
    // Every pending node settles in this wave and clears its own flag and memberships, so
    // nothing is reset afterwards.
    // Each source's input is applied first, so the marking follows what it will send: an
    // INVALIDATE at a source without a value is dropped and starts no wave (K6).
    const applied = entries.map(({ node, frames }) => ({ node, out: apply(node, frames) }));
    for (const { node, out } of applied) {
      if (hasMark(out) && !node.pending) {
        node.pending = true;
        markPending(node);
      }
    }
    for (const { node, out } of applied) deliver(node, out);
  }

  // ---- Replace (DS-17 rewire row, O4, O7) ----------------------------------
  //
  // Graph-level replace: the node keeps its id and its subscribers, and gets a new
  // instance with new dependencies and a new function. The old lifetime closes (its
  // signal aborts, its late output is dropped, its cleanups run) and nothing of the old
  // instance survives: no value, private state or terminal. The dependencies are exchanged
  // as by rewire (a dependency in both lists keeps its connection, added ones are acquired
  // before removed ones are released), then the old cleanups run, as when a lifetime closes
  // (K7). The new instance is activated like a first subscription (K3): it gets each
  // dependency's START snapshot, kept ones included, and its first invocation only sets its
  // retained value; each sink gets a START snapshot and each dependent receives the
  // snapshot as its input, in one wave. Only the kernel can do this, because it rebinds the
  // dependents' input records.

  function replaceNode(n, deps, fn, opts) {
    const old = n.lifetime; // null when inactive or when the old instance has ended
    if (old) { old.open = false; old.controller?.abort(); }
    if (!old) n.deps = []; // an ended instance has released its dependencies already
    exchange(n, deps);
    if (old?.cleanup) runCleanup(n, old.cleanup);
    Object.assign(n, {
      fn, setup: opts?.setup ?? null, recipe: opts?.recipe ?? null, seedNote: undefined, // copied when the replace was asked for
      declaredDeps: deps, seedDeps: null, lifetime: null, values: [], has: false, cache: undefined, ended: null, privateState: undefined, pending: false,
    });
    n.pendingDeps.clear();
    if (!n.active) return; // the next subscription activates the new instance

    openLifetime(n);
    n.inputs = deps.map((depId) => snapshotInput(nodeOf(depId))); // a new instance: every record new
    apply(n, firstRun(n)); // the retained value only, as at a first activation

    const snap = snapshotOf(n);
    const nodeSubs = [];
    for (const sub of [...n.subs]) {
      if (sub.kind === "sink") deliverToSink(sub, n.id, [["START"], ...snap]);
      else { nodeOf(sub.id).inputs[sub.dep] = { ...freshInput(), replaced: true }; nodeSubs.push(sub); }
    }
    if (snap.length) {
      // One wave from n: its cone is marked pending first (P3), then each dependent
      // receives the snapshot as its input.
      if (hasMark([snap])) { n.pending = true; markPending(n); n.pending = false; }
      for (const sub of nodeSubs) receive(nodeOf(sub.id), sub.dep, [snap]);
    }
    if (n.ended) closeLifetime(n);
  }

  // ---- Rewire (C-8 surgical, 2026-11-08; on ctx since 2026-11-10, F7) ---------
  //
  // ctx.rewire(deps): a node changes its own dependencies for the current lifetime. It keeps
  // its instance and lifetime: private state, retained value and function go on. The added
  // dependencies' START snapshots are this node's input in one wave, as an ordinary
  // settlement: the fn runs and its output is delivered; if it sends nothing, nothing goes
  // below. An added dependency with no value sends nothing, so the fn does not run for it.
  // It is a request (K8), dropped if its lifetime has closed by the time it runs or was
  // closed when it was asked for, as ctx.down is; when the lifetime closes, the dependencies
  // go back to the declared ones. Until 2026-11-10 rewire was a graph request that could also
  // change the function and outlived the lifetime, so mapOperator rewired itself back in a
  // cleanup.

  function rewireNode(n, deps) {
    const added = exchange(n, deps);
    if (added.some((i) => n.inputs[i].frames.length)) settle(n);
  }

  // Gives n the dependency list deps; shared by replace and rewire. An inactive node only
  // changes its list. For an active one, a dependency in both lists keeps its connection and
  // input record at its new position; one given more than once is matched in order, the k-th
  // place it has in the new list keeping the k-th connection held to it (R-request-order@5,
  // graphrefly:D821); an added one is acquired as at activation, before any
  // release, so a shared upstream stays active; then a removed one is released, without a
  // wave (between waves nothing of it is pending, K8). Returns the added positions.
  function exchange(n, deps) {
    if (!n.active) {
      n.deps = deps;
      n.inputs = deps.map(freshInput);
      return [];
    }
    const held = new Map();
    n.deps.forEach((depId, i) => {
      const sub = nodeOf(depId).subs.find((s) => s.kind === "node" && s.id === n.id && s.dep === i);
      if (!held.has(depId)) held.set(depId, []);
      held.get(depId).push({ input: n.inputs[i], sub });
    });
    const added = [];
    n.inputs = deps.map((depId, i) => {
      const kept = held.get(depId)?.shift();
      if (!kept) { added.push(i); return freshInput(); }
      kept.sub.dep = i;
      return kept.input;
    });
    n.deps = deps;
    for (const i of added) acquire(n, i);
    for (const [depId, left] of held) for (const { sub } of left) release(nodeOf(depId), sub);
    return added;
  }

  // ---- Host input ---------------------------------------------------------

  // set(id, fn) (decided by the user 2026-11-10): given a function, set computes the value from
  // the state's value when the write takes its place in request order, so it sees every write
  // made before it, in a batch body too, and two such writes in one wave do not lose each other.
  // A fn that returns the very value it was given (Object.is) writes nothing, as React's
  // setState(prev => prev) does; a plain value is always written. So a function cannot be
  // written as a value as it is; wrap it (set(id, () => f)). In a batch the function is staged as
  // a Deferred and resolved at the commit, in staging order.
  class Deferred { constructor(fn) { this.fn = fn; } }
  const currentOf = (n) => (n.has ? n.cache : undefined);
  function resolveStaged(n, msgs) {
    let cur = currentOf(n);
    const out = [];
    for (const m of msgs) {
      if (m[0] === "INVALIDATE") cur = undefined;
      if (m[0] !== "DATA") { out.push(m); continue; }
      if (!(m[1] instanceof Deferred)) { cur = m[1]; out.push(m); continue; }
      const v = m[1].fn(cur);
      if (Object.is(v, cur)) continue;
      assertPayload(["DATA", v]);
      cur = v;
      out.push(["DATA", v]);
    }
    return out;
  }

  function hostInput(id, msg) {
    const n = nodeOf(id);
    if (n.kind !== "state") throw new KernelError(`${id} is not a state node`);
    // A function writing its own upstream is an ordinary request (decided by the user
    // 2026-11-09): it waits for the wave to end like any other, so the function is never
    // reentered, and it reaches the function again in a later wave. A feedback loop of
    // completed waves is the composition's to end, as D796's R-reentrancy@2 had it.
    if (n.ended) throw new KernelError(`${id} has ended`);
    assertPayload(msg);
    if (staging) { stage(n, null, [msg]); return; }
    request(() => {
      // Checked again: a queued input may find its node ended by an earlier request.
      if (n.ended) throw new KernelError(`${id} has ended`);
      const msgs = resolveStaged(n, [msg]);
      if (msgs.length) runWave([{ node: n, frames: [msgs] }]);
    });
  }

  return {
    trace,
    timers,
    state(id, initial) { makeNode(id, "state", [], null, {}, initial); return id; },
    node(id, deps, fn, opts) { makeNode(id, "node", [...deps], fn, opts, undefined); return id; }, // its own list (R-node@4)
    subscribe(sinkId, id, cb) {
      const n = nodeOf(id);
      // P5: an ended node can be subscribed; its START snapshot carries its terminal.
      request(() => {
        if (n.subs.some((s) => s.kind === "sink" && s.id === sinkId)) return; // idempotent
        if (!n.active) { assertStartable(n); activate(n); }
        const sub = { kind: "sink", id: sinkId, cb };
        n.subs.push(sub);
        deliverToSink(sub, id, [["START"], ...snapshotOf(n)]);
      });
    },
    unsubscribe(sinkId, id) {
      const n = nodeOf(id);
      request(() => {
        const sub = n.subs.find((s) => s.kind === "sink" && s.id === sinkId);
        if (sub) release(n, sub);
      });
    },
    // A request like any other (K8): during a wave it waits until the wave is over.
    // A new instance with this definition: deps, fn and, in opts, its setup and recipe; the
    // node keeps its id, subscribers and policies.
    replace(id, deps, fn, opts) {
      const n = nodeOf(id);
      if (n.kind !== "node") throw new KernelError(`${id} is not a computed node`);
      assertRecipe(`replace: ${id}`, opts); // when it is asked for, like the refusals below
      // R-node@4: the list and the recipe as they are now, not as they are when the request runs.
      deps = [...deps];
      if (opts) opts = { ...opts, recipe: copyData(opts.recipe ?? null) };
      assertAcyclic("replace", n, deps);
      request(() => {
        assertAcyclic("replace", n, deps);
        if (n.active) for (const d of deps) assertStartable(nodeOf(d)); // an active node acquires them
        replaceNode(n, deps, fn, opts);
      });
    },
    set(id, value) { hostInput(id, ["DATA", typeof value === "function" ? new Deferred(value) : value]); },
    invalidate(id) { hostInput(id, ["INVALIDATE"]); },
    complete(id) { hostInput(id, ["COMPLETE"]); },
    error(id, err) { hostInput(id, ["ERROR", err]); },
    batch(body) {
      // DS-17 O3: a batch is one synchronous wave. An async function returns at its
      // first await, and the batch cannot hold the graph open until it finishes, so it
      // is refused before any of it runs.
      if (Object.prototype.toString.call(body) === "[object AsyncFunction]") {
        throw new KernelError("batch body is an async function; await first, then batch the writes");
      }
      const reportPromise = (result) => {
        // A plain function that returns a promise cannot be recognized beforehand. Its
        // synchronous part has really run and is committed; writes after its first
        // await happen later as separate waves, which the host is told about.
        if (typeof result?.then === "function") {
          report({ source: "batch", error: "batch body returned a promise; writes after its first await are separate waves" });
        }
        return result;
      };
      if (staging) return reportPromise(body()); // nested batch shares the outer accumulation
      staging = new Map();
      batchRequests = [];
      let staged, requests, result;
      try { result = body(); staged = staging; requests = batchRequests; } finally { staging = null; batchRequests = null; }
      reportPromise(result);
      // Nothing was delivered or changed before commit, so a throwing body leaves nothing to
      // undo: its inputs and its requests are dropped. Commit marks the whole cone pending
      // (PENDING), then delivers (O3). The body's requests (subscribe, unsubscribe, replace,
      // rewire) were made during the batch's wave, so they run after it (K8), against the
      // committed topology, and before anything the commit wave itself requests.
      request(() => {
        queue.unshift(...requests);
        // Validate every host target before evaluating any updater. Body requests
        // already queued above survive a failed commit (D808).
        for (const [id, { lifetime }] of staged) {
          if (!lifetime && nodeOf(id).ended) throw new KernelError(`${id} has ended`);
        }
        const live = [...staged].filter(([id, { lifetime }]) =>
          !lifetime || (lifetime.open && nodeOf(id).lifetime === lifetime));
        const resolved = live.map(([id, entry]) => [id, { ...entry, msgs: resolveStaged(nodeOf(id), entry.msgs) }]);
        runWave(resolved
          .filter(([, { msgs }]) => msgs.length)
          .map(([id, { msgs, lifetime }]) => ({ node: nodeOf(id), frames: prepare(msgs), lifetime }))
          // R-lifetime: staged quiet output is dropped if its lifetime closed.
          .filter(({ node, lifetime }) => !lifetime || (lifetime.open && node.lifetime === lifetime)));
      });
      // The body ran at once, also during a wave, so its result goes back to the caller as in
      // TS; only the commit waits (R-request-order, user 2026-11-09).
      return result;
    },
    // The retained value as of now. Reading never computes or activates.
    get(id) {
      const n = nodeOf(id);
      // `seed`: the note of a seed its instance has not run with yet (H4), else undefined.
      return { active: n.active, has: n.has, value: n.cache, values: [...n.values], ended: n.ended, ...(n.seedNote !== undefined && { seed: n.seedNote }) };
    },
    // True at a wave boundary: no request running or queued and no batch body open (O5).
    idle() { return !busy && !staging; }, // the queue drains before busy clears
    // The node's current definition: its dependencies and, for a computed node, the function of
    // its current instance (null for a state). Read for a checkpoint, which compares it with the
    // definition its recipe built (C6, decided by the user 2026-11-10); reading changes nothing.
    definition(id) {
      const n = nodeOf(id);
      return {
        deps: [...n.declaredDeps], fn: n.fn, setup: n.setup, recipe: copyData(n.recipe), // copies (R-node@4)
        opts: { terminal: { ...n.terminal }, invalidate: n.invalidate, quiet: n.quiet }, // the node's policies
      };
    },
    // The private state of the node's current lifetime, as of now (undefined without one).
    // Read for a checkpoint (R-snapshot); the kernel keeps no copy and never reads it.
    privateState(id) { return nodeOf(id).privateState; },
    // Per current dependency, whether it was replaced and the node's function has not run since.
    // Read for a checkpoint, so that a restored node is still told (R-checkpoint).
    replacedInputs(id) { return nodeOf(id).inputs.map((input) => input.replaced === true); },
    // P1: the topology as data, in creation order: each node's id, kind, current
    // dependencies (its lifetime's, which a ctx.rewire may have changed; definition(id) gives
    // the declared ones) and whether it is quiet (H6). Read-only; a structural subset of TS
    // describe(), without values or status.
    describe() {
      return [...nodes.values()].map((n) => ({ id: n.id, kind: n.kind, deps: [...n.deps], quiet: n.quiet }));
    },
    // K10, R-status-enum@2: a read-only projection of what the kernel already holds; no
    // status is stored. cache: empty (no value), stale (a notification this node received
    // or sent in the current wave is not settled yet; outside a wave never, since no
    // PENDING spans time), ready. output: open, completed, errored. lifecycle: inactive,
    // active (subscribed, whether running or settled), closing (its lifetime is closing).
    status(id) {
      const n = nodeOf(id);
      return {
        cache: !n.has ? "empty" : n.pending ? "stale" : "ready",
        output: !n.ended ? "open" : n.ended[0] === "COMPLETE" ? "completed" : "errored",
        lifecycle: n.lifetime && !n.lifetime.open ? "closing" : n.active ? "active" : "inactive",
      };
    },
  };
}
