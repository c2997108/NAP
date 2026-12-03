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

const gapOpen = 20, gapExtend = 1;

export function encodeSequence(sequence, id) {
  const bases = sequence.replaceAll('-', '').toUpperCase();
  if (!bases || /[^ATGCSWRYKMBVHDNU]/.test(bases)) throw Error(`${id}: 配列同一率の計算に必要な塩基配列が不正です。`);
  return Uint8Array.from(bases, base => alphabet.indexOf(base));
}

// Global affine-gap alignment with the same scoring and traceback preferences
// as Needle with end-gap penalties enabled. Each path encodes the match count
// and the gap count. Update the row in place, carrying the diagonal and left
// neighbors in scalars before overwriting their array entries.
export async function globalIdentity(a, b, checkpoint) {
  if (a.length === b.length && a.every((base, index) => base < 4 && base === b[index])) {
    return { matches: a.length, length: a.length, gaps: 0 };
  }
  const height = a.length, width = b.length, last = width - 1, stride = height + width + 1;
  const match = new Int32Array(width), left = new Int32Array(width), up = new Int32Array(width);
  // The path contains at most min(height, width) matches and fewer than stride gaps.
  const PathArray = (Math.min(height, width) + 1) * stride - 1 <= 0x7fffffff ? Int32Array : Float64Array;
  const matchPath = new PathArray(width), leftPath = new PathArray(width), upPath = new PathArray(width);

  // Seed the first row with the leading gaps and the unreachable up states.
  if (checkpoint) await checkpoint();
  const first = a[0], firstScores = scores[first];
  for (let x = 0; x < width; x++) {
    match[x] = firstScores[b[x]] - (x ? gapOpen + (x - 1) * gapExtend : 0);
    matchPath[x] = (first === b[x] ? stride : 0) + x;
    if (x) {
      const extend = left[x - 1] - gapExtend, open = match[x - 1] - gapOpen;
      left[x] = Math.max(open, extend);
      leftPath[x] = 1 + (extend >= open ? leftPath[x - 1] : match[x - 1] >= up[x - 1] ? matchPath[x - 1] : upPath[x - 1]);
    } else {
      left[x] = -2 * gapOpen;
      leftPath[x] = 2;
    }
    up[x] = -2 * gapOpen - x * gapExtend;
    upPath[x] = x + 2;
  }
  for (let y = 1; y < height; y++) {
    if ((y & 31) === 0 && checkpoint) await checkpoint();
    const base = a[y], substitution = scores[base], canOpenLeftFromUp = y < height - 1;
    // Keep the old first column for the diagonal, then write the new boundary.
    const topMatchWins = match[0] >= left[0] && match[0] >= up[0], topLeftWins = left[0] >= up[0];
    let diagonalScore = topMatchWins ? match[0] : topLeftWins ? left[0] : up[0];
    let diagonalPath = topMatchWins ? matchPath[0] : topLeftWins ? leftPath[0] : upPath[0];
    const firstExtend = up[0] - gapExtend, firstOpen = match[0] - gapOpen;
    let westUp = Math.max(firstOpen, firstExtend);
    let westUpPath = 1 + (firstExtend >= firstOpen ? upPath[0] : match[0] >= left[0] ? matchPath[0] : leftPath[0]);
    let westMatch = substitution[b[0]] - gapOpen - (y - 1) * gapExtend;
    let westMatchPath = (base === b[0] ? stride : 0) + y;
    let westLeft = -2 * gapOpen - y * gapExtend, westLeftPath = y + 2;
    match[0] = westMatch; left[0] = westLeft; up[0] = westUp;
    matchPath[0] = westMatchPath; leftPath[0] = westLeftPath; upPath[0] = westUpPath;
    for (let x = 1; x < width; x++) {
      const northMatch = match[x], northLeft = left[x], northUp = up[x];
      const northMatchPath = matchPath[x], northLeftPath = leftPath[x], northUpPath = upPath[x];
      const baseB = b[x];
      const score = substitution[baseB] + diagonalScore;
      const trace = diagonalPath + (base === baseB ? stride : 0);

      // Continue a gap on ties. When opening wins, its own gap state cannot
      // be best because opening costs more than extension. Between the other
      // states, keep Needle's traceback preference for the match on ties.
      const westMatchWins = westMatch >= westUp;
      const leftOpen = (canOpenLeftFromUp && !westMatchWins ? westUp : westMatch) - gapOpen;
      const leftExtend = westLeft - gapExtend;
      const leftExtends = leftExtend >= leftOpen;
      const leftScore = leftExtends ? leftExtend : leftOpen;
      const leftTrace = 1 + (leftExtends ? westLeftPath : westMatchWins ? westMatchPath : westUpPath);

      const northMatchBeatsLeft = northMatch >= northLeft;
      const upOpen = (x < last && !northMatchBeatsLeft ? northLeft : northMatch) - gapOpen;
      const upExtend = northUp - gapExtend;
      const upExtends = upExtend >= upOpen;
      const upScore = upExtends ? upExtend : upOpen;
      const upTrace = 1 + (upExtends ? northUpPath : northMatchBeatsLeft ? northMatchPath : northLeftPath);

      const northMatchWins = northMatchBeatsLeft && northMatch >= northUp;
      const northLeftWins = northLeft >= northUp;
      diagonalScore = northMatchWins ? northMatch : northLeftWins ? northLeft : northUp;
      diagonalPath = northMatchWins ? northMatchPath : northLeftWins ? northLeftPath : northUpPath;
      match[x] = westMatch = score;
      left[x] = westLeft = leftScore;
      up[x] = westUp = upScore;
      matchPath[x] = westMatchPath = trace;
      leftPath[x] = westLeftPath = leftTrace;
      upPath[x] = westUpPath = upTrace;
    }
  }
  const finalPath = match[last] >= left[last] && match[last] >= up[last] ? matchPath[last] : left[last] >= up[last] ? leftPath[last] : upPath[last];
  const gaps = finalPath % stride;
  return { matches: Math.floor(finalPath / stride), length: (height + width + gaps) / 2, gaps };
}
