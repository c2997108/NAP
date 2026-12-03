import { globalIdentity } from './global-identity.mjs';
import { prepareFisherPattern } from './fisher-pattern.mjs';

// This part of a comparison never consumes the Monte Carlo random stream.
export async function prepareAbundanceComparison({ representative, candidate, countsA, countsB, minIdentity }, checkpoint = () => {}) {
  const alignment = await globalIdentity(representative, candidate, checkpoint);
  const passesIdentity = 100 * alignment.matches >= minIdentity * alignment.length;
  const test = passesIdentity ? await prepareFisherPattern(countsA, countsB, { checkpoint }) : undefined;
  return { alignment, passesIdentity, test };
}
