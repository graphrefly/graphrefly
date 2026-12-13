// Checkpoint and restore over the reference kernel. Non-normative.
//
// Built 2026-11-08 (DS-17 O5: capture at a wave boundary, no pending-FIFO or receipt capture
// in the kernel); the seed (H4) and the P5 relaxation came the same day, for restore.
//
// Reshaped on 2026-11-10 after the second reviews (the user's choice): checkpoint is two
// functions over an ordinary graph, capture(g) and restore(checkpoint, registry). It keeps no
// record of its own. A node is restorable when its definition carries a recipe, `{ ref, config }`
// with a JSON config, given as the node option `recipe` (and to replace, for a new instance); the
// kernel stores it and never reads it, as TS's node option `restore` is. Function bodies are never
// saved (R-checkpoint). A node whose definition has no recipe is local-only, and capture refuses a
// graph that holds one, naming it (D812, 2026-11-18; until then capture wrote it and restore failed):
// a node built without one, or replaced without one (C6). So a graph that holds a wire bridge
// group, whose nodes carry no recipes here, cannot be captured (R-checkpoint, of any nodes built
// without recipes; D812 (5); no rule says it of the bridge). A node rewired for its lifetime (F7) is
// restorable: its lifetime's dependencies are saved with the rest of its lifetime.
//
// capture(g) runs at a wave boundary only and saves, per node in creation order, what the kernel
// holds: a state's last array's values and terminal; a computed node's recipe, policies, values,
// terminal, private state, what it received from each dependency and, when a ctx.rewire changed
// them, its lifetime's dependencies, if it had a lifetime (an inactive computed node holds nothing,
// K7; a restored node not activated yet holds its seed, which is saved again as it is).
//
// restore(checkpoint, registry) builds a new graph with no subscribers, as TS's restoreGraph, each
// node after its declared dependencies (a replace may have moved a dependency after its node), and
// runs no fn. A factory is called as registry[ref](config, { g, id, make }), where make(ref, config)
// builds another registered recipe, for one that takes another by reference (demand's serve, a
// higher-order projector, a restart's inner). Each saved computed node gets its values, terminal,
// private state and lifetime dependencies as a kernel seed, whose note holds what it had received.
// On its first activation its setup runs, as at every activation (K7), so a timer source starts a
// new timer; the real fn runs once only when a dependency's value or terminal differs from what the
// node had received (an upstream change before the first subscription): a changed value comes with
// its snapshot arrays, an end alone without them (C-38; TS keeps the restored value instead). The
// run gets only the changed dependencies; a run that sends nothing keeps the saved value. The note
// reaches only the seeded instance's first run (ctx.seed), so a later instance, such as a restart's
// renewal of an ended inner, runs as usual. Before the first subscription a restored node is
// inactive and receives no waves, so only the values and ends then are compared: an INVALIDATE
// followed by a write of another value is seen as the write, one followed by a write of the value
// the node had received is not seen, and an INVALIDATE alone is seen as a dependency that holds no
// value. A host that must not lose such an INVALIDATE subscribes before writing upstream
// (R-checkpoint).

import { isDeepStrictEqual } from "node:util";
import { assertLocalName, createGraph } from "../kernel/kernel.mjs";
import { withDependencies } from "./context.mjs";

const notRestorable = (id, reason) => new Error(`not restorable: ${id}: ${reason}`);
const UNBUILT_DEPENDENCIES = "its dependencies are not those building it would give";
const json = (v, id, reason) => {
  try {
    const text = JSON.stringify(v);
    if (text !== undefined && isDeepStrictEqual(JSON.parse(text), v)) return v;
  } catch { /* cyclic values and throwing codecs are not JSON values */ }
  throw notRestorable(id, reason);
};
const validateSaved = (id, saved) => {
  if (!saved) return;
  json(saved.values, id, "its retained values are not JSON");
  if (saved.state !== undefined) json(saved.state, id, "its private state is not JSON");
  if (saved.ended?.[0] === "ERROR") json(saved.ended[1], id, "its ERROR payload is not JSON");
  for (const input of saved.inputs ?? []) {
    if (input.has) json(input.values, id, "its received values are not JSON");
    if (input.ended?.[0] === "ERROR") json(input.ended[1], id, "its ERROR payload is not JSON");
  }
};

// A dependency's snapshot is the values of its last array (R-subscription), which reach the
// first run as its one input array; the comparison is on all of them, not only the last value
// (fixed 2026-11-09 after a review found [1, 2] -> [3, 2] taken for unchanged).
const snapshotOf = (d) => (d.waves.length ? d.waves[d.waves.length - 1] : []);
const sameValue = (d, saved) => d.has === saved.has && (!d.has || isDeepStrictEqual(snapshotOf(d), saved.values));
const sameEnd = (d, saved) => isDeepStrictEqual(d.terminal, saved.ended);

// What a node received from each dependency: at a wave boundary, the dependency's value. A
// dependency that was replaced while the node stayed active, and that the node's function has not
// been told of yet, is saved as such, so that the restored node is told (R-checkpoint).
const receivedFrom = (g, id, deps) => {
  const replaced = g.replacedInputs(id);
  return deps.map((d, i) => {
    const x = g.get(d);
    return { has: x.has, ...(x.has && { values: x.values }), ended: x.ended, ...(replaced[i] && { replaced: true }) };
  });
};

export function capture(g) {
  if (!g.idle()) throw new Error("capture: a wave or batch is running; capture at a wave boundary (O5)");
  const checkpoint = { nodes: g.describe().map(({ id, kind, deps: current }) => {
    const def = g.definition(id);
    const x = g.get(id);
    validateSaved(id, { values: x.values, ended: x.ended, state: g.privateState(id) });
    if (kind === "state") return { id, kind, deps: [], saved: { values: x.values, ended: x.ended } };
    if (def.recipe != null) json(def.recipe.config ?? null, id, "its recipe config is not JSON");
    const entry = { id, kind, deps: def.deps, recipe: def.recipe, opts: def.opts };
    let saved = null;
    if (x.seed) {
      // Restored and not run since: what it holds is its seed, saved again as it is.
      saved = { values: x.values, ended: x.ended, ...x.seed };
      const state = g.privateState(id);
      if (state !== undefined) saved.state = state;
    } else if (x.ended) {
      // An ended node has no lifetime (R-terminals), so no private state and nothing received: its
      // values and its terminal are all it holds. (Until the fourth QA, 2026-11-19, it was saved
      // with what its dependencies held at the capture, which it may never have received.)
      saved = { values: x.values, ended: x.ended };
    } else if (x.active) {
      const state = g.privateState(id);
      saved = {
        values: x.values, ended: x.ended, ...(state !== undefined && { state }),
        inputs: receivedFrom(g, id, current),
        // A ctx.rewire's dependencies belong to the lifetime (F7) and come back with it.
        ...(!isDeepStrictEqual(current, def.deps) && { deps: current }),
      };
    }
    validateSaved(id, saved);
    // D812 (4), 2026-11-18: a node that cannot be rebuilt is refused here instead of being written
    // as { local: true } and failing at restore. Capture names the first node in creation order
    // that cannot be saved; within one node what is not JSON comes first (D808 (5)), so this check
    // is the node's last. Local-only is no recipe given, the kernel's own test (R-node); a recipe
    // that was given but has no reference is refused as restore refuses it.
    if (def.recipe == null) throw notRestorable(id, "local-only, built or replaced without a recipe");
    if (!hasReference(def.recipe)) throw notRestorable(id, "missing recipe");
    // Explicit null distinguishes a cold node from a truncated lifetime record.
    return { ...entry, saved };
  }) };
  return JSON.parse(JSON.stringify(checkpoint));
}

// The function a node was built with: the real one of a restored node's wrapper, else the one given.
const realFns = new WeakMap();
export const realFn = (fn) => realFns.get(fn) ?? fn;

// The function a restored node runs: on the seeded instance's first run (ctx.seed), it compares
// each dependency with what the node had received and runs the real function only on a change,
// with only the changed dependencies; on any other run it is the real function.
function restorable(real) {
  const run = (ctx) => {
    const note = ctx.seed;
    if (!note) { real(ctx); return; }
    // Per dependency, what it brings: a changed value comes with its snapshot arrays; an end
    // alone comes without them, since those values were already received; an unchanged
    // dependency brings nothing. A dependency saved as replaced is a new input the function has
    // not been told of: it counts as changed, so the function runs and is told.
    let changed = false;
    const deps = ctx.deps.map((d, i) => {
      const was = note.inputs[i];
      const value = !sameValue(d, was), end = !sameEnd(d, was), replaced = was.replaced === true;
      if (value || end || replaced) changed = true;
      return { ...(value ? d : { ...d, waves: [], terminal: end ? d.terminal : null }), replaced };
    });
    // The seed holds the value and private state.
    if (changed) real(withDependencies(ctx, deps));
  };
  realFns.set(run, real);
  return run;
}

// The nodes in checkpoint order, a node's declared dependencies that are not built yet first, in
// their declared order and each in the same way (R-checkpoint): a replace may have given a node a
// dependency made after it (found by the second reviews, 2026-11-10). So that dependency comes
// before the node in the restored graph, with whatever it depends on itself, and the other nodes
// keep their order.
function buildOrder(nodes, dependencies = (n) => n.deps) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const done = new Set(), order = [];
  // On an explicit stack, so the call stack does not bound a chain's length.
  for (const root of nodes) {
    if (done.has(root.id)) continue;
    const path = new Set([root.id]);
    const stack = [{ n: root, rest: dependencies(root).values() }];
    while (stack.length) {
      const { n, rest } = stack.at(-1);
      const { value: id, done: none } = rest.next();
      if (none) {
        stack.pop();
        path.delete(n.id);
        done.add(n.id);
        order.push(n);
        continue;
      }
      const d = byId.get(id);
      if (!d) throw notRestorable(n.id, `depends on ${id}, which is not in the checkpoint`);
      if (path.has(id)) throw notRestorable(id, "depends on itself");
      if (done.has(id)) continue;
      path.add(id);
      stack.push({ n: d, rest: dependencies(d).values() });
    }
  }
  return order;
}

const record = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
// R-checkpoint@2: a recipe's reference is a non-empty string; a recipe without one cannot be saved.
const hasReference = (recipe) => record(recipe) && typeof recipe.ref === "string" && recipe.ref !== "";
const policy = (v) => v === "auto" || v === "manual";
const ids = (v) => Array.isArray(v) && v.every((id) => typeof id === "string");
const terminal = (v) => v === null || (Array.isArray(v) && (
  (v.length === 1 && v[0] === "COMPLETE") ||
  (v.length === 2 && v[0] === "ERROR" && v[1] !== undefined && typeof v[1] !== "boolean")
));

// Admit the whole input before creating a graph or calling any recipe. Construction
// consumes these fields directly; absence cannot silently become a different graph.
function prepareCheckpoint(checkpoint, registry) {
  if (!record(checkpoint) || !Array.isArray(checkpoint.nodes)) throw new Error("restore: missing nodes");
  const seen = new Set();
  const nodes = [];
  for (const n of checkpoint.nodes) {
    if (!record(n) || typeof n.id !== "string") throw new Error("restore: invalid node id");
    assertLocalName(n.id);
    const fail = (reason) => { throw notRestorable(n.id, reason); };
    if (seen.has(n.id)) fail("duplicate id");
    seen.add(n.id);
    if (!["state", "node"].includes(n.kind)) fail("invalid node kind");
    if (!ids(n.deps)) fail("invalid dependencies");
    // A state is built over no dependency, so one given any is refused with the reason every
    // package gives (R-checkpoint@4, spec/fixtures/d797-rereview.v1.json, unbuiltDependencies).
    if (n.kind === "state" && n.deps.length) fail(UNBUILT_DEPENDENCIES);
    if (n.local) fail("local-only, built or replaced without a recipe");
    nodes.push(n);

    const saved = n.saved;
    if (n.kind === "node") {
      // D812 (4), confirmed by the user 2026-11-18: a reference the registry lacks is named with the node.
      if (!hasReference(n.recipe)) fail("missing recipe");
      if (typeof registry[n.recipe.ref] !== "function") fail(`missing recipe ${n.recipe.ref}`);
      json(n.recipe.config ?? null, n.id, "its recipe config is not JSON");
      const opts = n.opts;
      if (!record(opts) || !record(opts.terminal) || !policy(opts.terminal.complete) ||
          !policy(opts.terminal.error) || !policy(opts.invalidate) || typeof opts.quiet !== "boolean") fail("invalid or missing policies");
      if (saved === null) continue; // The only cold-node marker.
    }
    if (!record(saved)) fail(n.kind === "node" ? "missing received records" : "missing saved state");
    if (!Array.isArray(saved.values)) fail("its retained values are not JSON");
    if (!terminal(saved.ended)) fail("invalid or missing terminal");
    if (n.kind === "state" || saved.ended) {
      // A state has no lifetime, nor has an ended node: the values and the terminal are all that
      // is read of its record (R-checkpoint@2), whatever else the record holds.
      const read = { values: saved.values, ended: saved.ended };
      validateSaved(n.id, read);
      nodes[nodes.length - 1] = { ...n, saved: read };
      continue;
    }
    if (Object.hasOwn(saved, "deps") && !ids(saved.deps)) fail("invalid lifetime dependencies");
    if (n.kind === "node") {
      const deps = saved.deps ?? n.deps;
      if (!Array.isArray(saved.inputs) || saved.inputs.length !== deps.length || saved.inputs.some((input) =>
        !record(input) || typeof input.has !== "boolean" || !terminal(input.ended) ||
        (input.has ? !Array.isArray(input.values) || !input.values.length :
          Object.hasOwn(input, "values") && (!Array.isArray(input.values) || input.values.length)) ||
        (Object.hasOwn(input, "replaced") && input.replaced !== true))) fail("missing received records");
    }
    validateSaved(n.id, saved);
  }
  // Closing a lifetime restores declared dependencies. The union must be acyclic
  // (R-request-order), not just each topology considered independently.
  const ordered = buildOrder(nodes);
  buildOrder(nodes, (n) => [...new Set([...n.deps, ...(n.saved?.deps ?? [])])]);
  // Detach the entire admitted snapshot, including recipe configuration.
  json(nodes, "checkpoint", "its contents are not JSON");
  return JSON.parse(JSON.stringify(ordered));
}

export function restore(checkpoint, registry, graphOptions) {
  const nodes = prepareCheckpoint(checkpoint, registry);
  const g = createGraph(graphOptions);
  const lookup = (ref, id) => {
    if (typeof registry[ref] !== "function") throw notRestorable(id, `missing recipe ${ref}`);
    return registry[ref];
  };
  // A factory is also given the node's saved dependencies, to refuse those building it would not
  // give it (R-checkpoint@4).
  const make = (ref, config, id, deps) => {
    try {
      const built = lookup(ref, id)(config ?? null, { g, id, deps: [...deps], make: (ref, config) => make(ref, config, id, deps) });
      if (typeof built === "function") return { fn: built };
      if (!built || typeof built.fn !== "function" || (built.setup != null && typeof built.setup !== "function")) {
        throw new TypeError("recipe must return a function or an object with a function and optional setup");
      }
      return built;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (reason.startsWith(`not restorable: ${id}: `)) throw error;
      throw new Error(`not restorable: ${id}: ${reason}`, { cause: error });
    }
  };
  const computed = new Set(nodes.filter((n) => n.kind === "node").map((n) => n.id));
  for (const n of nodes) {
    const { saved } = n;
    if (n.kind === "state") {
      g.state(n.id);
      // Its last array's values come back as one array (a batch), with no subscriber to see it.
      if (saved.values.length) g.batch(() => saved.values.forEach((v) => g.set(n.id, v)));
      if (saved.ended) g[saved.ended[0] === "COMPLETE" ? "complete" : "error"](n.id, saved.ended[1]);
      continue;
    }
    const { fn, setup } = make(n.recipe.ref, n.recipe.config, n.id, n.deps);
    // An operator that places nodes and rewires to them says which lifetimes it could have had
    // (its function's `admits`), whatever registry entry gave the function.
    if (fn.admits && saved && !saved.ended && !fn.admits(saved.state, saved.deps ?? n.deps, (id) => computed.has(id))) {
      throw notRestorable(n.id, UNBUILT_DEPENDENCIES);
    }
    const seed = saved && {
      values: saved.values, ended: saved.ended, state: saved.state, ...(saved.deps && { deps: saved.deps }),
      // An ended node never runs again, so it gets no note to compare with.
      ...(!saved.ended && { note: { inputs: saved.inputs, ...(saved.deps && { deps: saved.deps }) } }),
    };
    g.node(n.id, n.deps, saved ? restorable(fn) : fn, { ...n.opts, recipe: n.recipe, ...(setup && { setup }), ...(seed && { seed }) });
  }
  return g;
}
