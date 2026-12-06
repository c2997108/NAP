const exactWorkLimit = 250_000;
const pilotReplicates = 10_000;
const refinedReplicates = 100_000;
const maxReplicates = 1_000_000;
const randomGridSize = 2 ** 32;
const randomGridStep = 1 / randomGridSize;
const smallFactorials = [0];
for (let n = 1; n < 32; n++) smallFactorials[n] = smallFactorials[n - 1] + Math.log(n);

function logFactorial(n) {
  if (n < smallFactorials.length) return smallFactorials[n];
  const inverse = 1 / n, square = inverse * inverse;
  return (n + .5) * Math.log(n) - n + .9189385332046727 + inverse * (1/12 - square * (1/360 - square/1260));
}

function logChoose(n, k) {
  return k === 0 || k === n ? 0 : logFactorial(n) - logFactorial(k) - logFactorial(n - k);
}

function columnWeights(columns, rowTotal) {
  const capacity = Math.min(2048, Math.floor(131_072 / columns.length));
  return columns.map(total => {
    const length = Math.min(total, rowTotal) + 1;
    if (length > capacity) return null;
    const weights = new Float64Array(length);
    for (let count = 0; count < length; count++) weights[count] = logChoose(total, count);
    return weights;
  });
}

// Each table with the observed margins has probability proportional to the
// product of the binomial coefficients across its columns.
async function exactPValue(columns, suffix, rowTotal, observed, checkpoint) {
  const last = columns.length - 1;
  const tolerance = last === 1 ? Math.log1p(1e-7) : 3.45254e-7;
  const normalizer = logChoose(suffix[0], rowTotal);
  const workLimit = last === 1 ? Infinity : exactWorkLimit;
  const weights = columnWeights(columns, rowTotal);
  const remaining = [rowTotal], weight = [0], next = [Math.max(0, rowTotal - suffix[1])];
  let depth = 0, work = 0, sum = 0, compensation = 0;
  while (depth >= 0) {
    if (++work > workLimit) return null;
    if ((work & 4095) === 0) await checkpoint();
    const count = next[depth]++;
    if (count > Math.min(remaining[depth], columns[depth])) {
      depth--;
      continue;
    }
    const logWeight = weight[depth] + (weights[depth]?.[count] ?? logChoose(columns[depth], count));
    const rest = remaining[depth] - count;
    if (depth + 1 === last) {
      const tableWeight = logWeight + (weights[last]?.[rest] ?? logChoose(columns[last], rest));
      if (tableWeight <= observed + tolerance) {
        const increment = Math.exp(tableWeight - normalizer) - compensation;
        const updated = sum + increment;
        compensation = (updated - sum) - increment;
        sum = updated;
      }
    } else {
      depth++;
      remaining[depth] = rest;
      weight[depth] = logWeight;
      next[depth] = Math.max(0, rest - suffix[depth + 1]);
    }
  }
  return Math.min(1, sum);
}

function acceptanceCutoff(logLimit) {
  // Find the last point on the seeded RNG's grid accepted by the original
  // logarithm comparison. Math.exp is only a starting guess.
  let point = Math.floor(Math.exp(Math.min(0, logLimit)) * randomGridSize);
  while (Math.log(point * randomGridStep) > logLimit) point--;
  while (point < randomGridSize && Math.log((point + 1) * randomGridStep) <= logLimit) point++;
  return point * randomGridStep;
}

function prepareSampler(population, successes, draws, weights, reuseCutoffs) {
  const min = Math.max(0, draws - (population - successes)), max = Math.min(draws, successes);
  if (min === max) return () => min;
  const probability = successes / population;
  const mode = Math.min(max, Math.floor(((draws + 1) / (population + 2)) * (successes + 1)));
  const width = 2 * Math.sqrt(draws * probability * (1 - probability) * (population - draws) / (population - 1));
  const low = Math.max(min, Math.floor(mode - width)), high = Math.min(max, Math.ceil(mode + width));
  const ratio = count => ((successes - count) / (count + 1)) * ((draws - count) / (population - successes - draws + count + 1));
  const weight = count => (weights?.[count] ?? logChoose(successes, count)) + logChoose(population - successes, draws - count);
  const modeWeight = weight(mode);
  // Hypergeometric probabilities are log-concave. A constant envelope around
  // the mode and geometric envelopes in the tails bound every probability.
  const leftRatio = low > min ? 1 / ratio(low - 1) : 0, rightRatio = high < max ? ratio(high) : 0;
  const leftWeight = weight(low) - modeWeight, rightWeight = weight(high) - modeWeight;
  const leftSlope = Math.log(leftRatio), rightSlope = Math.log(rightRatio);
  const leftMass = Math.exp(leftWeight) * leftRatio / (1 - leftRatio);
  const rightMass = Math.exp(rightWeight) * rightRatio / (1 - rightRatio);
  const centerMass = high - low + 1, rightStart = centerMass + leftMass;
  const proposalMass = rightStart + rightMass;
  let cutoffs, relativeWeights;
  if (max - min < 64 && reuseCutoffs) {
    cutoffs = new Float64Array(max - min + 1);
    for (let count = min; count <= max; count++) {
      let envelope = 0;
      if (count < low) envelope = leftWeight + (low - count) * leftSlope;
      else if (count > high) envelope = rightWeight + (count - high) * rightSlope;
      cutoffs[count - min] = acceptanceCutoff(weight(count) - modeWeight - envelope);
    }
  } else if (max - min < 64) {
    relativeWeights = new Float64Array(max - min + 1);
    for (let count = min; count <= max; count++) relativeWeights[count - min] = weight(count) - modeWeight;
  }
  return random => {
    for (;;) {
      const pick = random() * proposalMass;
      let count, envelope;
      if (pick < centerMass) {
        count = low + Math.floor(pick);
        envelope = 0;
      } else if (pick < rightStart) {
        const distance = 1 + Math.floor(Math.log(random()) / leftSlope);
        count = low - distance;
        envelope = leftWeight + distance * leftSlope;
      } else {
        const distance = 1 + Math.floor(Math.log(random()) / rightSlope);
        count = high + distance;
        envelope = rightWeight + distance * rightSlope;
      }
      if (count < min || count > max) continue;
      const uniform = random();
      if (cutoffs) {
        const cutoff = cutoffs[count - min];
        if (uniform <= cutoff) return count;
        if (uniform >= cutoff + randomGridStep) continue;
      }
      // Other RNGs can return floats between the adjacent grid points.
      if (Math.log(uniform) <= (relativeWeights?.[count - min] ?? (weight(count) - modeWeight)) - envelope) return count;
    }
  };
}

function columnSampler(population, successes, weights, cacheSize, random, reuseCutoffs) {
  const cache = new Array(cacheSize);
  return draws => {
    const slot = draws % cache.length;
    let entry = cache[slot];
    if (entry?.draws !== draws) {
      entry = { draws, sample: prepareSampler(population, successes, draws, weights, reuseCutoffs) };
      cache[slot] = entry;
    }
    return entry.sample(random);
  };
}

async function simulatedPValue({ columns, suffix, rowTotal, observed }, { alpha, random, checkpoint, initialReplicates }) {
  const weights = columnWeights(columns, rowTotal);
  const last = columns.length - 1;
  // The cache stores deterministic setup only. Rejection sampling still uses
  // the same random draws, in order, even for the same margins across tests.
  const cacheSize = Math.max(1, Math.min(128, Math.floor(4096 / last), rowTotal + 1));
  const finiteCorrection = (suffix[0] - rowTotal) / (suffix[0] - 1);
  const samplers = columns.slice(0, last).map((total, i) => {
    const share = suffix[i] / suffix[0];
    // Precompute cutoffs when the possible or typical draw counts fit the cache.
    const typicalWidth = 8 * Math.sqrt(rowTotal * share * (1 - share) * finiteCorrection);
    const reuseCutoffs = rowTotal < cacheSize || typicalWidth <= cacheSize;
    return columnSampler(suffix[i], total, weights[i], cacheSize, random, reuseCutoffs);
  });
  let completed = 0, asExtreme = 0;
  const sampleUntil = async target => {
    for (; completed < target; completed++) {
      if ((completed & 4095) === 0) await checkpoint();
      let remaining = rowTotal, weight = 0;
      for (let i = 0; i < last; i++) {
        const count = samplers[i](remaining);
        weight += weights[i]?.[count] ?? logChoose(columns[i], count);
        remaining -= count;
      }
      weight += weights[last]?.[remaining] ?? logChoose(columns[last], remaining);
      if (weight <= observed + 3.45254e-7) asExtreme++;
    }
    return (asExtreme + 1) / (completed + 1);
  };
  let pValue = await sampleUntil(initialReplicates);
  if (initialReplicates === pilotReplicates) {
    // Preserve the .007–.013 test at alpha .01 and scale its width by the
    // binomial standard error when the configured threshold differs.
    const halfWidth = .003 * Math.sqrt(alpha * (1 - alpha) / (.01 * .99));
    if (pValue >= alpha - halfWidth && pValue <= alpha + halfWidth) pValue = await sampleUntil(refinedReplicates);
  }
  return { pValue, method: 'monte_carlo', replicates: completed };
}

export async function prepareFisherPattern(a, b, { checkpoint }) {
  const rowA = a.reduce((sum, count) => sum + count, 0), rowB = b.reduce((sum, count) => sum + count, 0);
  if (!rowA || !rowB) return null;
  const useA = rowA <= rowB, rowTotal = Math.min(rowA, rowB);
  const table = a.map((count, i) => ({ total: count + b[i], count: useA ? count : b[i] }))
    .filter(column => column.total > 0).sort((x, y) => x.total - y.total);
  // With one occupied column, or when moving one read between columns can
  // never increase the probability, all possible tables count toward p = 1.
  let gain = 0, loss = Infinity;
  for (const { total, count } of table) {
    gain = Math.max(gain, (total - count) / (count + 1));
    if (count) loss = Math.min(loss, (total - count + 1) / count);
  }
  if (table.length === 1 || gain <= loss) return { pValue: 1, method: 'exact' };
  const columns = table.map(column => column.total), suffix = new Float64Array(columns.length + 1);
  for (let i = columns.length - 1; i >= 0; i--) suffix[i] = suffix[i + 1] + columns[i];
  const observed = table.reduce((weight, { total, count }) => weight + logChoose(total, count), 0);
  const exact = await exactPValue(columns, suffix, rowTotal, observed, checkpoint);
  if (exact !== null) return { pValue: exact, method: 'exact' };
  return { method: 'monte_carlo', columns, suffix, rowTotal, observed };
}

export async function finishFisherPattern(prepared, { alpha = .01, random, checkpoint }) {
  if (prepared?.method !== 'monte_carlo') return prepared;
  if (alpha <= 1 / (maxReplicates + 1)) throw Error(`p 値の下限 ${alpha} に対して、モンテカルロ法の分解能が不足しています。`);
  // A small threshold needs enough trials for the smallest attainable p-value.
  let initialReplicates = pilotReplicates;
  if (alpha <= 1 / (refinedReplicates + 1)) initialReplicates = maxReplicates;
  else if (alpha <= 1 / (pilotReplicates + 1)) initialReplicates = refinedReplicates;
  return simulatedPValue(prepared, { alpha, random, checkpoint, initialReplicates });
}

export async function fisherPattern(a, b, options) {
  return finishFisherPattern(await prepareFisherPattern(a, b, options), options);
}
