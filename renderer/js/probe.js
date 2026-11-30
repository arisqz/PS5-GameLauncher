// Points of interest for debug mode (debug.js): modules call probe() where
// something costly or telling happens. Nothing runs while debug mode is off.

let sink = null;

export function setProbe(fn) {
  sink = fn || null;
}

export function probe(kind, data) {
  if (sink) sink(kind, data);
}

/** True while debug mode records (to skip measuring work otherwise). */
export function probing() {
  return sink !== null;
}
