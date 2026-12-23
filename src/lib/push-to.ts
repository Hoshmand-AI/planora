/** Adds to a map's list in place. Copying the list for every item costs seconds once one key has thousands. */
export const pushTo = <K, V>(m: Map<K, V[]>, k: K, v: V) => { const l = m.get(k); if (l) l.push(v); else m.set(k, [v]) }
