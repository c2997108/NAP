import { fasta } from './sequence.mjs';
import { isMemoryAllocationError, waitForMemory } from './memory.mjs';
import { outputBlob } from '../../shared/output-blob.mjs';

export function toolScope(tools, { label = '', signal, options, onProgress = () => {}, onCommand = () => {} }) {
  const files = new Map(), warnings = [];
  let isolatedMafft = false;
  const save = (name, data) => files.set(name, outputBlob([data]));
  const emit = message => { signal?.throwIfAborted(); onProgress({ message: label ? `[${label}] ${message}` : message }); };
  const warn = message => { warnings.push(message); emit(message); };
  const run = async (tool, args, settings = {}) => {
    signal?.throwIfAborted(); onCommand(); emit(`${tool}: ${args.slice(0, 5).join(' ')}`);
    const result = await tools.run(tool, args, { signal, ...settings });
    if (result.exitCode) throw Object.assign(new Error(`${label ? `${label}: ` : ''}${tool} が終了コード ${result.exitCode} で失敗しました。\n${result.stderr.slice(-4000)}`),
      isMemoryAllocationError(result.stderr) ? { code: 'WASM_MEMORY' } : {});
    return result;
  };
  const align = async (records, onProgress = () => {}, { signal: alignmentSignal = signal, warnings: alignmentWarnings = warnings, retrySlot } = {}) => {
    alignmentSignal?.throwIfAborted(); onCommand(); emit(`MAFFT: ${records.length} 配列をアラインメント`);
    const size = { count: records.length, maxLength: records.reduce((max, r) => Math.max(max, r.seq.length), 0) };
    const input = fasta(records), settings = { size, args: [...(options.adjustDirection ? ['--adjustdirection'] : []), '--auto'], signal: alignmentSignal, onProgress: step => {
      if (typeof step.fraction === 'number') { onProgress(step); emit(`MAFFT ${step.command}: ${step.completedSteps} / ${step.totalSteps ?? '?'} 段階完了`); }
    } };
    const isolatedAtStart = isolatedMafft;
    let result;
    try {
      result = await tools.align(input, { ...settings, isolatedStages: isolatedAtStart });
      if (result.exitCode) throw new Error(`MAFFT に失敗しました。\n${result.stderr}`);
    }
    catch (error) {
      alignmentSignal?.throwIfAborted();
      if (isolatedAtStart || !isMemoryAllocationError(error)) throw error;
      if (!isolatedMafft) {
        tools.disableMafftReuse?.();
        const warning = 'メモリー不足: MAFFTの各段階のWorkerを終了してから次を実行する方法で再試行します。';
        alignmentWarnings.push(warning); emit(warning);
      }
      isolatedMafft = true;
      if (retrySlot) await retrySlot();
      else await waitForMemory(1, alignmentSignal);
      onCommand(); result = await tools.align(input, { ...settings, isolatedStages: true });
      if (result.exitCode) throw new Error(`MAFFT に失敗しました。\n${result.stderr}`);
    }
    return result.stdout;
  };
  return { files, warnings, save, emit, warn, run, align };
}
