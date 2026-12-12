import { assertLocalName } from "../kernel/kernel.mjs";
import { gatePolicies, isPaused, pausableFn } from "../operators/gate.mjs";
import { realFn } from "./checkpoint.mjs";

export { isPaused };

// Pause as a module over the reference kernel (DS-17 O8). Non-normative.
//
// A pausable node is placed in the graph in advance, between an input and whatever
// should stop. Its declared control pair is an ordinary dependency: a plain state node
// `${id}/locks` whose value is the list of locks currently held. So
//   - the control edge is a real edge that any observer can draw;
//   - pause is directed: each pausable has its own control state, and pausing p2 does
//     not touch p1 or p3;
//   - a pause or resume issued during a wave is a state write, so it waits for the wave
//     boundary like any other request (K8);
//   - the pause state is readable as that state's value, and survives the pausable's
//     close because plain state keeps its value (R-pause-lockset, K7).
// Nothing here needs a kernel hook, a class-1 message or a kernel change.
//
// One kind of pausable, no modes (R-pause-modes). While paused nothing goes out; every
// array that arrives is held, in order and with its boundaries. On the final resume all
// held arrays go out in one wave, each as it arrived. An INVALIDATE passes at once and
// discards everything held before it, so downstream never receives a value older than an
// INVALIDATE it already has. A terminal passes at once, paused or not, and discards anything
// held. The pausable is one node with the manual INVALIDATE policy (K6, 2026-11-09): the
// INVALIDATE is its function's input. Until then it took two nodes, see the README.
//
// TS's two modes are where the pausable is placed, not two behaviors:
//   - before a node: that node does not run while paused, and on resume runs once on
//     every array held since the last INVALIDATE (TS default pause: the paused node's
//     function is skipped and runs once on resume, seeing everything buffered in
//     waveData);
//   - after a node: that node keeps computing and only its publication is held
//     (TS resumeAll).
// It takes two nodes, see below.


// The controller side of a declared control pair for node id: a plain state node
// `${id}/locks` holding the lock list, and a handle to change it. The lock list is the
// only copy: each call is a set with a function (K8), computed from the list when it takes its place in
// request order, so several calls inside one wave do not lose each other's locks (the handle
// kept its own lock set for that until 2026-11-10). A default lock gets a random id, so a lock
// taken after a restore cannot coincide with one already held. A source that must stop
// working declares a dependency on locksId and starts or stops in its own function (O8).
//
// The pausable carries its recipe, so a checkpoint can restore it (F6, 2026-11-10); pauseRecipes
// goes in the restore's registry. After a restore, pauseControl(g, id) gives a handle over the
// lock state that came back.
export function controlPair(g, id) {
  assertLocalName(id);
  const locksId = `${id}/locks`;
  g.state(locksId, Object.freeze([]));
  return pauseControl(g, id);
}

export function pauseControl(g, id, locksId = `${id}/locks`) {
  return {
    locksId,
    pause(lock = `${id}#${crypto.randomUUID()}`) {
      g.set(locksId, (ls = []) => (ls.includes(lock) ? ls : Object.freeze([...ls, lock])));
      return lock;
    },
    resume(lock) {
      g.set(locksId, (ls = []) => (ls.includes(lock) ? Object.freeze(ls.filter((l) => l !== lock)) : ls));
    },
  };
}

// `control` lets several pausables share one lock state, so that a node pausing at each
// of its inputs is released by one resume, in one wave (C-36).
export function pausable(g, id, inputId, { control = controlPair(g, id) } = {}) {
  // Manual terminals: the input's terminal ends the node and passes with whatever came in its
  // array, so an unpaused pausable forwards an array like [DATA, COMPLETE] or [DATA, ERROR]
  // unchanged instead of dropping its DATA. The lock state's COMPLETE is passed over; its ERROR
  // ends the node (O-pause, O-common; until 2026-11-23 it was passed over too). Manual
  // INVALIDATE: the input's INVALIDATE reaches the function, which drops what it held.
  // The function and its policies are the pause operator's (reference/operators/gate.mjs), where
  // the canonical traces of O-pause run them. The input and the lock state are distinct nodes
  // (O-common).
  if (inputId === control.locksId) throw new RangeError(`pausable ${id}: its inputs are distinct nodes`);
  g.node(id, [inputId, control.locksId], pausableFn, { ...gatePolicies, recipe: { ref: "pause.pausable", config: null } });
  return { id, ...control };
}

// After a restore: the pausable's handle over the nodes that came back. Its lock state is the
// node's second dependency, which may be another pausable's it shared (C-36). Over a node that does
// not run the pausable's function over an input and a lock state, whatever its recipe is called, it
// throws, before it writes anything. A control given is the caller's to pair with the node.
export const pausableOf = (g, id, { control } = {}) => {
  if (control === undefined) {
    const { fn, deps } = g.definition(id);
    const lockState = deps.length === 2 && deps[0] !== deps[1] && g.describe().find((n) => n.id === deps[1])?.kind === "state";
    if (realFn(fn) !== pausableFn || !lockState) throw new RangeError(`pausableOf: ${id} is not a pausable over a lock state`);
    control = pauseControl(g, id, deps[1]);
  }
  return { id, ...control };
};

// A restore gives the node's saved dependencies and refuses those building it would not give it
// (R-checkpoint@4, graphrefly:D836): an input and a lock state, distinct, the lock state a plain
// state (R-pause@2), which a restore builds before the pausable. Its reason is the one every
// package gives (spec/fixtures/d797-rereview.v1.json, checkpointReasons.unbuiltDependencies).
export const pauseRecipes = Object.freeze({
  "pause.pausable": (config, { g, deps }) => {
    const lockState = deps.length === 2 && g.describe().find((n) => n.id === deps[1])?.kind === "state";
    if (!lockState || deps[0] === deps[1]) throw new RangeError("its dependencies are not those building it would give");
    return pausableFn;
  },
});

