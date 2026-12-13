import { ConsensusPipeline } from './pipeline.mjs';
import { ConsensusTools } from '../tool-client.mjs';
import { isMemoryAllocationError } from './memory.mjs';
import { outputTransfers } from '../../shared/output-blob.mjs';

const waiting = new Map();
let requestId = 0;
async function runWithSlot(work, signal, slotKind) {
  signal?.throwIfAborted();
  const id = ++requestId;
  let abort;
  try {
    await new Promise((resolve, reject) => {
      abort = () => reject(signal.reason);
      waiting.set(id, resolve);
      signal?.addEventListener('abort', abort, { once: true });
      self.postMessage({ slotRequest: id, slotKind });
    });
    signal?.throwIfAborted();
    return await work(signal);
  } finally {
    signal?.removeEventListener('abort', abort);
    waiting.delete(id);
    self.postMessage({ slotRelease: id });
  }
}

self.onmessage = async ({ data }) => {
  if (data.slotGranted !== undefined) {
    waiting.get(data.slotGranted)?.();
    return;
  }
  try {
    const pipeline = new ConsensusPipeline({ tools: new ConsensusTools({
      compiledModules: true, reuseMafft: data.kind === 'analysis',
    }) });
    const progress = value => self.postMessage({ progress: value });
    const schedule = data.scheduledWork ? runWithSlot : undefined;
    const result = data.kind === 'analysis'
      ? await pipeline.analyseSample(data.job, data.options, undefined, progress, {
        alignmentConcurrency: data.alignmentConcurrency,
        runAlignment: schedule,
      })
      : await pipeline.searchSample(data.job, data.options, undefined, progress, {
        batchConcurrency: data.batchConcurrency,
        runBatch: schedule,
      });
    self.postMessage({ result }, outputTransfers(result.local.files));
  } catch (error) {
    self.postMessage({ error: { message: error.message, name: error.name, ...(isMemoryAllocationError(error) ? { code: 'WASM_MEMORY' } : {}) } });
  } finally { self.close(); }
};
