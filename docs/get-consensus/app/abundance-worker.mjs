import { prepareAbundanceComparison } from './abundance-comparison.mjs';

self.onmessage = async ({ data }) => {
  try {
    self.postMessage({ result: await prepareAbundanceComparison(data) });
  } catch (error) {
    self.postMessage({ error: { message: error.message, name: error.name, code: error.code } });
  }
};
