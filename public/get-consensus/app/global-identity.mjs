// EDNAFULL substitution scores (Todd Lowe), doubled along with the penalties
// so that a gap open of 10 and a gap extension of 0.5 use integer scores.
const alphabet = 'ATGCSWRYKMBVHDNU';
const scores = [
  [ 5,-4,-4,-4,-4, 1, 1,-4,-4, 1,-4,-1,-1,-1,-2,-4],
  [-4, 5,-4,-4,-4, 1,-4, 1, 1,-4,-1,-4,-1,-1,-2, 5],
  [-4,-4, 5,-4, 1,-4, 1,-4, 1,-4,-1,-1,-4,-1,-2,-4],
  [-4,-4,-4, 5, 1,-4,-4, 1,-4, 1,-1,-1,-1,-4,-2,-4],
  [-4,-4, 1, 1,-1,-4,-2,-2,-2,-2,-1,-1,-3,-3,-1,-4],
  [ 1, 1,-4,-4,-4,-1,-2,-2,-2,-2,-3,-3,-1,-1,-1, 1],
  [ 1,-4, 1,-4,-2,-2,-1,-4,-2,-2,-3,-1,-3,-1,-1,-4],
  [-4, 1,-4, 1,-2,-2,-4,-1,-2,-2,-1,-3,-1,-3,-1, 1],
  [-4, 1, 1,-4,-2,-2,-2,-2,-1,-4,-1,-3,-3,-1,-1, 1],
  [ 1,-4,-4, 1,-2,-2,-2,-2,-4,-1,-3,-1,-1,-3,-1,-4],
  [-4,-1,-1,-1,-1,-3,-3,-1,-1,-3,-1,-2,-2,-2,-1,-1],
  [-1,-4,-1,-1,-1,-3,-1,-3,-3,-1,-2,-1,-2,-2,-1,-4],
  [-1,-1,-4,-1,-3,-1,-3,-1,-3,-1,-2,-2,-1,-2,-1,-1],
  [-1,-1,-1,-4,-3,-1,-1,-3,-1,-3,-2,-2,-2,-1,-1,-1],
  [-2,-2,-2,-2,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-2],
  [-4, 5,-4,-4,-4, 1,-4, 1, 1,-4,-1,-4,-1,-1,-2, 5],
].map(row => Int8Array.from(row, score => score * 2));

const MATCH = 0, LEFT = 1, UP = 2;
const gapOpen = 20, gapExtend = 1;

export function encodeSequence(sequence, id) {
  const bases = sequence.replaceAll('-', '').toUpperCase();
  if (!bases || /[^ATGCSWRYKMBVHDNU]/.test(bases)) throw Error(`${id}: 配列同一率の計算に必要な塩基配列が不正です。`);
  return Uint8Array.from(bases, base => alphabet.indexOf(base));
}

function path(row, column, enteredFrom = MATCH) {
  const { match, left, up, matchPath, leftPath, upPath } = row;
  if (match[column] >= left[column] && match[column] >= up[column]) {
    // Needle prefers continuing the current gap when it ties with a match.
    if (enteredFrom === LEFT && match[column] === left[column]) return leftPath[column];
    if (enteredFrom === UP && match[column] === up[column]) return upPath[column];
    return matchPath[column];
  }
  return left[column] >= up[column] ? leftPath[column] : upPath[column];
}

// Global affine-gap alignment with the same scoring and traceback preferences
// as Needle with end-gap penalties enabled. Carry match/gap counts along each
// path so the alignment statistics only require two rows of storage.
export async function globalIdentity(a, b, checkpoint) {
  if (a.length === b.length && a.every((base, index) => base < 4 && base === b[index])) {
    return { matches: a.length, length: a.length, gaps: 0 };
  }
  const stride = a.length + b.length + 1;
  const makeRow = () => ({
    match: new Int32Array(b.length), left: new Int32Array(b.length), up: new Int32Array(b.length),
    matchPath: new Float64Array(b.length), leftPath: new Float64Array(b.length), upPath: new Float64Array(b.length),
  });
  let previous = makeRow(), current = makeRow();
  for (let y = 0; y < a.length; y++) {
    if ((y & 31) === 0 && checkpoint) await checkpoint();
    const { match, left, up, matchPath, leftPath, upPath } = current;
    const substitution = scores[a[y]];
    for (let x = 0; x < b.length; x++) {
      const sameBase = a[y] === b[x] ? stride : 0;
      if (x && y) {
        match[x] = substitution[b[x]] + Math.max(previous.match[x - 1], previous.left[x - 1], previous.up[x - 1]);
        matchPath[x] = sameBase + path(previous, x - 1);
      } else {
        const leadingGaps = x + y;
        match[x] = substitution[b[x]] - (leadingGaps ? gapOpen + (leadingGaps - 1) * gapExtend : 0);
        matchPath[x] = sameBase + leadingGaps;
      }
      if (x) {
        const extend = left[x - 1] - gapExtend;
        const open = (y && y < a.length - 1 ? Math.max(match[x - 1], up[x - 1]) : match[x - 1]) - gapOpen;
        left[x] = Math.max(open, extend);
        leftPath[x] = 1 + (extend >= open ? leftPath[x - 1] : path(current, x - 1, LEFT));
      } else {
        left[x] = -2 * gapOpen - y * gapExtend;
        leftPath[x] = y + 2;
      }
      if (y) {
        const extend = previous.up[x] - gapExtend;
        const open = (x && x < b.length - 1 ? Math.max(previous.match[x], previous.left[x]) : previous.match[x]) - gapOpen;
        up[x] = Math.max(open, extend);
        upPath[x] = 1 + (extend >= open ? previous.upPath[x] : path(previous, x, UP));
      } else {
        up[x] = -2 * gapOpen - x * gapExtend;
        upPath[x] = x + 2;
      }
    }
    [previous, current] = [current, previous];
  }
  const finalPath = path(previous, b.length - 1);
  const gaps = finalPath % stride;
  return { matches: Math.floor(finalPath / stride), length: (a.length + b.length + gaps) / 2, gaps };
}
