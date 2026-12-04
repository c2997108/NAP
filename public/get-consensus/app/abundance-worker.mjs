import { compareAbundance } from './abundance-comparison.mjs';

self.onmessage = async ({ data }) => {
  try {
    self.postMessage({ result: await compareAbundance(data, undefined, () => self.postMessage({ phase: 'monte_carlo' })) });
  } catch (error) {
    self.postMessage({ error: { message: error.message, name: error.name, code: error.code } });
  }
};
