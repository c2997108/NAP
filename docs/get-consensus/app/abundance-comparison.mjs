import { globalIdentity } from './global-identity.mjs';
import { finishFisherPattern, prepareFisherPattern } from './fisher-pattern.mjs';

// Alignment and exact testing need no random numbers.
export async function prepareAbundanceComparison({ representative, candidate, countsA, countsB, minIdentity }, checkpoint = () => {}) {
  const alignment = await globalIdentity(representative, candidate, checkpoint);
  const passesIdentity = 100 * alignment.matches >= minIdentity * alignment.length;
  const test = passesIdentity ? await prepareFisherPattern(countsA, countsB, { checkpoint }) : undefined;
  return { alignment, passesIdentity, test };
}

function comparisonRandom(representativeIndex, candidateIndex) {
  // Hash the row indices before seeding so nearby comparisons do not start
  // from related xorshift states. Zero is not a valid xorshift seed.
  let seed = Math.imul(representativeIndex + 1, 0x9e3779b9) ^ Math.imul(candidateIndex + 1, 0x85ebca6b);
  seed = Math.imul(seed ^ seed >>> 16, 0x7feb352d);
  seed = Math.imul(seed ^ seed >>> 15, 0x846ca68b);
  seed = (seed ^ seed >>> 16) || 1;
  return () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) / 4294967296;
  };
}

export async function compareAbundance(payload, checkpoint = () => {}, onMonteCarlo = () => {}) {
  const compared = await prepareAbundanceComparison(payload, checkpoint);
  if (compared.test?.method === 'monte_carlo') {
    onMonteCarlo();
    const random = comparisonRandom(payload.representativeIndex, payload.candidateIndex);
    compared.test = await finishFisherPattern(compared.test, { alpha: payload.alpha, random, checkpoint });
  }
  return compared;
}
