// Fast exact line diff producing the makefun-diff/1 patch format.
//
// Pipeline per case, all state built fresh inside run():
//   1. Scan both texts into line offset tables (a line ends after each "\n";
//      a trailing fragment without "\n" is a line of its own).
//   2. Intern every line to a small integer id through a Map keyed by the
//      line slice, so equal lines share an id across both texts and the
//      search compares integers instead of strings.
//   3. Trim the common prefix and the common suffix of the id sequences.
//   4. Bound the middle's edit distance with unique-line anchors, then run
//      Myers' greedy furthest-point search on the middle with typed
//      arrays, exploring only diagonals that can still finish within the
//      bound (the winning path always can), preferring a deletion
//      whenever both moves reach the same point, and record each depth's
//      frontier in a compact trace so the winning path can be walked
//      back exactly.
//   5. Emit hunks (at most three context lines around each change run,
//      runs six or fewer kept lines apart merged) by slicing only the
//      lines that actually appear in the patch.

const CONTEXT_LINES = 3;
const MERGE_GAP = 2 * CONTEXT_LINES;
const KEEP = 1;
const DELETE = 2;
const INSERT = 3;

/** Line start offsets and end offsets (end exclusive) for one text. */
function scanLines(text) {
  const len = text.length;
  let count = 0;
  let at = 0;
  while (at < len) {
    const nl = text.indexOf('\n', at);
    count++;
    if (nl === -1) break;
    at = nl + 1;
  }
  const starts = new Int32Array(count);
  const ends = new Int32Array(count);
  at = 0;
  for (let i = 0; i < count; i++) {
    const nl = text.indexOf('\n', at);
    starts[i] = at;
    if (nl === -1) {
      ends[i] = len;
      break;
    }
    ends[i] = nl + 1;
    at = nl + 1;
  }
  return { starts, ends, count };
}

/**
 * Intern all lines of both texts. Returns id arrays for old and new where
 * equal lines (same code units, newline included) share an id. A Map keyed
 * by the line slice measured faster than a hand-rolled hash table here:
 * V8 slices are cheap views and its string hashing is native.
 */
function internLines(oldText, oldScan, newText, newScan) {
  const idsByLine = new Map();
  const oldIds = new Uint32Array(oldScan.count);
  const newIds = new Uint32Array(newScan.count);
  let nextId = 0;
  const internSide = (text, scan, ids) => {
    for (let i = 0; i < scan.count; i++) {
      const line = text.slice(scan.starts[i], scan.ends[i]);
      let id = idsByLine.get(line);
      if (id === undefined) {
        id = nextId++;
        idsByLine.set(line, id);
      }
      ids[i] = id;
    }
  };
  internSide(oldText, oldScan, oldIds);
  internSide(newText, newScan, newIds);
  return { oldIds, newIds, idCount: nextId };
}

/**
 * Exact edit distance (deletions + insertions) between two short id
 * ranges, by the same furthest-point search without a trace. Used only
 * on the small gaps between anchors when bounding the main search.
 */
function rangeDistance(a, a0, a1, b, b0, b1) {
  while (a0 < a1 && b0 < b1 && a[a0] === b[b0]) {
    a0++;
    b0++;
  }
  while (a1 > a0 && b1 > b0 && a[a1 - 1] === b[b1 - 1]) {
    a1--;
    b1--;
  }
  const n = a1 - a0;
  const m = b1 - b0;
  if (n === 0) return m;
  if (m === 0) return n;
  const maxD = n + m;
  const offset = maxD;
  const v = new Int32Array(2 * maxD + 1).fill(-1);
  let x = 0;
  while (x < n && x < m && a[a0 + x] === b[b0 + x]) x++;
  v[offset] = x;
  if (x >= n && x >= m) return 0;
  for (let d = 1; d <= maxD; d++) {
    let idx = offset - d;
    for (let k = -d; k <= d; k += 2, idx += 2) {
      const delX = v[idx - 1];
      const insX = v[idx + 1];
      const canDelete = delX >= 0 && delX < n;
      const canInsert = insX >= 0 && insX - k - 1 < m;
      if (!canDelete && !canInsert) {
        v[idx] = -1;
        continue;
      }
      let px = canDelete && (!canInsert || delX + 1 >= insX) ? delX + 1 : insX;
      let py = px - k;
      while (px < n && py < m && a[a0 + px] === b[b0 + py]) {
        px++;
        py++;
      }
      v[idx] = px;
      if (px >= n && py >= m) return d;
    }
  }
  return maxD;
}

/**
 * An upper bound on the middle's edit distance: match lines that occur
 * exactly once on both sides, keep an increasing chain of those anchors,
 * and price each gap between anchors exactly. The concatenation is a
 * valid edit script, so its length bounds the true distance from above.
 * The main search then only explores diagonals that can still finish
 * within the bound; the greedy winning path always can, so the script
 * it finds is unchanged.
 */
function distanceBound(a, b, n, m, idCount) {
  const countA = new Int32Array(idCount);
  const countB = new Int32Array(idCount);
  for (let i = 0; i < n; i++) countA[a[i]]++;
  for (let j = 0; j < m; j++) countB[b[j]]++;
  const posB = new Int32Array(idCount).fill(-1);
  for (let j = 0; j < m; j++) if (countB[b[j]] === 1) posB[b[j]] = j;

  const anchorI = [];
  const anchorJ = [];
  for (let i = 0; i < n; i++) {
    const id = a[i];
    if (countA[id] === 1 && countB[id] === 1) {
      anchorI.push(i);
      anchorJ.push(posB[id]);
    }
  }
  if (anchorI.length === 0) return n + m;

  // Longest strictly increasing subsequence of anchorJ, with parents.
  const tailsJ = [];
  const tailAt = [];
  const parent = new Int32Array(anchorI.length).fill(-1);
  for (let t = 0; t < anchorI.length; t++) {
    const j = anchorJ[t];
    let lo = 0;
    let hi = tailsJ.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tailsJ[mid] < j) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) parent[t] = tailAt[lo - 1];
    tailsJ[lo] = j;
    tailAt[lo] = t;
  }
  const chain = [];
  for (let t = tailAt[tailAt.length - 1]; t !== -1; t = parent[t]) chain.push(t);
  chain.reverse();

  let bound = 0;
  let prevI = -1;
  let prevJ = -1;
  for (const t of chain) {
    bound += rangeDistance(a, prevI + 1, anchorI[t], b, prevJ + 1, anchorJ[t]);
    prevI = anchorI[t];
    prevJ = anchorJ[t];
  }
  bound += rangeDistance(a, prevI + 1, n, b, prevJ + 1, m);
  return bound;
}

/**
 * Myers search over the middle id sequences a[0..n) and b[0..m).
 * Returns the op list (KEEP/DELETE/INSERT) in forward order, or null when
 * one side is empty and the caller handles it as a single run.
 */
function myersOps(a, b, n, m, bound) {
  const maxD = n + m;
  const offset = maxD;
  const targetK = n - m;
  const banded = bound < maxD;
  const frontier = new Int32Array(2 * maxD + 1).fill(-1);
  // Trace of frontiers per depth: each depth's band slice is copied
  // with a native typed-array set (the slice includes the interleaved
  // slots of the other parity, which the backtrack never reads).
  let trace = new Int32Array(16384);
  const traceStart = new Int32Array(maxD + 1);
  const bandLow = new Int32Array(maxD + 1);
  const bandHigh = new Int32Array(maxD + 1);
  let traceUsed = 0;

  // Diagonals at depth d that can still finish within the bound: a
  // diagonal k needs at least |k - targetK| further edits to end on the
  // target diagonal, so k is useless once d + |k - targetK| > bound.
  // The band is recomputed inline where needed; snapshot records it.
  const snapshot = (d) => {
    let lo = -d;
    let hi = d;
    if (banded) {
      const reach = bound - d;
      lo = Math.max(-d, targetK - reach);
      hi = Math.min(d, targetK + reach);
      if ((lo - d) % 2 !== 0) lo++;
      if ((hi - d) % 2 !== 0) hi--;
    }
    bandLow[d] = lo;
    bandHigh[d] = hi;
    const width = hi >= lo ? hi - lo + 1 : 0;
    if (traceUsed + width > trace.length) {
      let grown = trace.length * 2;
      while (grown < traceUsed + width) grown *= 2;
      const next = new Int32Array(grown);
      next.set(trace.subarray(0, traceUsed));
      trace = next;
    }
    traceStart[d] = traceUsed;
    if (width > 0) {
      trace.set(frontier.subarray(offset + lo, offset + hi + 1), traceUsed);
      traceUsed += width;
    }
  };

  let finalD = -1;
  // Depth 0: the opening snake from the origin.
  {
    let x = 0;
    while (x < n && a[x] === b[x]) x++;
    frontier[offset] = x;
    if (x >= n && x >= m) finalD = 0;
    else snapshot(0);
  }

  for (let d = 1; d <= maxD && finalD === -1; d++) {
    let lo = -d;
    let hi = d;
    if (banded) {
      const reach = bound - d;
      lo = Math.max(-d, targetK - reach);
      hi = Math.min(d, targetK + reach);
      if ((lo - d) % 2 !== 0) lo++;
      if ((hi - d) % 2 !== 0) hi--;
    }
    let idx = offset + lo;
    for (let k = lo; k <= hi; k += 2, idx += 2) {
      // Neighbouring slots hold the previous depth's values; the slots
      // just outside this depth's range still hold the -1 sentinel.
      const delX = frontier[idx - 1];
      const insX = frontier[idx + 1];
      let x;
      if (delX >= 0 && delX < n && delX + 1 >= insX) x = delX + 1;
      else if (insX >= 0 && insX - k - 1 < m) x = insX;
      else if (delX >= 0 && delX < n) x = delX + 1;
      else {
        frontier[idx] = -1;
        continue;
      }
      let y = x - k;
      while (x < n && a[x] === b[y]) {
        x++;
        y++;
      }
      frontier[idx] = x;
      if (x >= n && x - k >= m) {
        finalD = d;
        break;
      }
    }
    if (finalD === -1) snapshot(d);
  }
  if (finalD === -1) {
    // The bound must never cut the winning path; if it somehow did,
    // redo the search over the full diagonal range.
    if (banded) return myersOps(a, b, n, m, maxD);
    throw new Error('diff search did not reach the end');
  }

  const traceAt = (d, k) => {
    if (k < bandLow[d] || k > bandHigh[d]) return -1;
    return trace[traceStart[d] + k - bandLow[d]];
  };

  // Walk the winning path backwards, recording ops in reverse.
  const reversed = new Uint8Array(n + m);
  let revCount = 0;
  let x = n;
  let y = m;
  for (let d = finalD; d >= 1; d--) {
    const k = x - y;
    const delX = k - 1 >= -(d - 1) ? traceAt(d - 1, k - 1) : -1;
    const insX = k + 1 <= d - 1 ? traceAt(d - 1, k + 1) : -1;
    const canDelete = delX !== -1 && delX < n;
    const canInsert = insX !== -1 && insX - (k + 1) < m;
    const byDelete = canDelete && (!canInsert || delX + 1 >= insX);
    const prevK = byDelete ? k - 1 : k + 1;
    const prevX = traceAt(d - 1, prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      reversed[revCount++] = KEEP;
      x--;
      y--;
    }
    if (byDelete) {
      reversed[revCount++] = DELETE;
      x--;
    } else {
      reversed[revCount++] = INSERT;
      y--;
    }
  }
  while (x > 0 && y > 0) {
    reversed[revCount++] = KEEP;
    x--;
    y--;
  }

  const ops = new Uint8Array(revCount);
  for (let i = 0; i < revCount; i++) ops[i] = reversed[revCount - 1 - i];
  return ops;
}

/** Append one patch line: op char, the line itself, "%" marker if bare. */
function pushLine(parts, op, text, scan, index) {
  const start = scan.starts[index];
  const end = scan.ends[index];
  parts.push(op + text.slice(start, end));
  if (end === start || text.charCodeAt(end - 1) !== 10) parts.push('\n%\n');
}

/** The makefun-diff/1 patch of input.old into input.new. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('input must be { old, new } with two strings');
  }
  const oldText = input.old;
  const newText = input.new;
  const oldScan = scanLines(oldText);
  const newScan = scanLines(newText);
  const n = oldScan.count;
  const m = newScan.count;
  const { oldIds, newIds, idCount } = internLines(oldText, oldScan, newText, newScan);

  let prefix = 0;
  while (prefix < n && prefix < m && oldIds[prefix] === newIds[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && oldIds[n - 1 - suffix] === newIds[m - 1 - suffix]) suffix++;

  const midN = n - prefix - suffix;
  const midM = m - prefix - suffix;
  let midOps;
  if (midN === 0 && midM === 0) midOps = new Uint8Array(0);
  else if (midN === 0) midOps = new Uint8Array(midM).fill(INSERT);
  else if (midM === 0) midOps = new Uint8Array(midN).fill(DELETE);
  else {
    const midA = oldIds.subarray(prefix, prefix + midN);
    const midB = newIds.subarray(prefix, prefix + midM);
    const bound = distanceBound(midA, midB, midN, midM, idCount);
    midOps = myersOps(midA, midB, midN, midM, bound);
  }

  // Collapse the full op stream (prefix keeps, middle ops, suffix keeps)
  // into change runs positioned in old/new line coordinates.
  const changes = [];
  let o = prefix;
  let p = prefix;
  let deleted = 0;
  let inserted = 0;
  let open = null;
  for (let i = 0; i < midOps.length; i++) {
    const op = midOps[i];
    if (op === KEEP) {
      open = null;
      o++;
      p++;
    } else if (op === DELETE) {
      if (open === null) {
        open = { o, p, dels: 0, ins: 0 };
        changes.push(open);
      }
      open.dels++;
      o++;
      deleted++;
    } else {
      if (open === null) {
        open = { o, p, dels: 0, ins: 0 };
        changes.push(open);
      }
      open.ins++;
      p++;
      inserted++;
    }
  }

  // Group change runs into hunks: runs at most MERGE_GAP kept lines apart
  // share a hunk.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    if (h !== undefined) {
      const prev = h[h.length - 1];
      if (c.o - (prev.o + prev.dels) <= MERGE_GAP) {
        h.push(c);
        continue;
      }
    }
    hunks.push([c]);
  }

  const parts = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT_LINES);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT_LINES, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    parts.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      while (at < c.o) {
        pushLine(parts, '=', oldText, oldScan, at);
        at++;
      }
      for (let i = 0; i < c.dels; i++) pushLine(parts, '-', oldText, oldScan, c.o + i);
      for (let i = 0; i < c.ins; i++) pushLine(parts, '+', newText, newScan, c.p + i);
      at = c.o + c.dels;
    }
    while (at < oldEnd) {
      pushLine(parts, '=', oldText, oldScan, at);
      at++;
    }
  }
  return parts.join('');
}
