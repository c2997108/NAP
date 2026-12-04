import { ConsensusPipeline } from './pipeline.mjs';
import { isMemoryAllocationError } from './memory.mjs';
import { outputTransfers } from '../../shared/output-blob.mjs';

const waiting = new Map();
let alignmentId = 0;
async function runAlignment(work, signal) {
  signal?.throwIfAborted();
  const id = ++alignmentId;
  let abort;
  try {
    await new Promise((resolve, reject) => {
      abort = () => reject(signal.reason);
      waiting.set(id, resolve);
      signal?.addEventListener('abort', abort, { once: true });
      self.postMessage({ alignmentRequest: id });
    });
    signal?.throwIfAborted();
    return await work(signal);
  } finally {
    signal?.removeEventListener('abort', abort);
    waiting.delete(id);
    self.postMessage({ alignmentRelease: id });
  }
}

self.onmessage = async ({ data }) => {
  if (data.alignmentGranted !== undefined) {
    waiting.get(data.alignmentGranted)?.();
    return;
  }
  try {
    const pipeline = new ConsensusPipeline();
    const progress = value => self.postMessage({ progress: value });
    const result = data.kind === 'analysis'
      ? await pipeline.analyseSample(data.job, data.options, undefined, progress, {
        alignmentConcurrency: data.alignmentConcurrency,
        runAlignment: data.scheduledAlignment ? runAlignment : undefined,
      })
      : await pipeline.searchSample(data.job, data.options, undefined, progress);
    self.postMessage({ result }, outputTransfers(result.local.files));
  } catch (error) {
    self.postMessage({ error: { message: error.message, name: error.name, ...(isMemoryAllocationError(error) ? { code: 'WASM_MEMORY' } : {}) } });
  } finally { self.close(); }
};
