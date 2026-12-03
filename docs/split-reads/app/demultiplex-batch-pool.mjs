import { readFastq } from './demultiplex-core.mjs';
import { runFilePool } from './demultiplex-file-pool.mjs';
import { fileParallelPlan } from '../../shared/parallel-settings.mjs';
import { isMemoryAllocationError } from '../../get-consensus/app/memory.mjs';

const metrics = ['totalReads', 'assignedReads', 'segments', 'batches'];
const emptyMetrics = () => ({ totalReads: 0, assignedReads: 0, segments: 0, batches: 0 });

export async function runFileBatches({ files, options, referenceBytes = 0, retainedBytes = 0, createSlot, onProgress = () => {}, onPlan = () => {}, onMemoryPressure = () => {}, environment = globalThis.navigator || {}, retryDelay = 250 }) {
  const started = performance.now();
  const inputs = files.map((file, index) => ({
    file, batchCount: 0, activeBatches: 0, completedBatches: 0, readQueue: Promise.resolve(),
    progress: { index, name: file.name, size: file.size, state: 'queued', phase: 'queued', stage: '待機中', inputReads: null,
      countedReads: 0, scanConsumed: 0, consumed: 0, ...emptyMetrics() },
  }));
  const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
  const totalWeight = files.reduce((sum, file) => sum + Math.max(1, file.size), 0);
  let maxReadLength = 0, inputReads = 0, batchCount = 0, maxActiveFiles = 0, latest;
  const report = ({ stage, activeFiles: activeBatches = 0, completedFiles: completedBatches = 0, ...poolProgress }, phase = 'processing') => {
    let activeFiles = 0, completedFiles = 0, consumed = 0, completedWeight = 0;
    const totals = emptyMetrics();
    const fileProgress = inputs.map(({ progress, activeBatches }) => {
      if (activeBatches || progress.phase === 'counting') activeFiles++;
      if (progress.state === 'complete') completedFiles++;
      consumed += progress.consumed;
      for (const key of metrics) totals[key] += progress[key];
      const fraction = progress.state === 'complete' ? 1 : progress.inputReads > 0 ? Math.min(0.99, progress.totalReads / progress.inputReads) : 0;
      completedWeight += fraction * Math.max(1, progress.size);
      return { ...progress, fraction };
    });
    if (phase === 'processing') maxActiveFiles = Math.max(maxActiveFiles, activeFiles);
    const fraction = phase === 'counting' ? 0 : completedWeight / totalWeight;
    latest = { ...poolProgress, ...totals, type: 'progress', mode: 'batches', stage, phase, fraction, batchCount,
      activeBatches, completedBatches, activeFiles, completedFiles, fileCount: files.length, consumed, totalBytes, files: fileProgress };
    onProgress(latest);
  };

  // Count each source without retaining records for the read-based progress denominator.
  for (const { file, progress } of inputs) {
    Object.assign(progress, { state: 'running', phase: 'counting', stage: '総リード数を確認', startedMs: performance.now() - started });
    const countProgress = () => report({ stage: `${file.name}: ${progress.stage}` }, 'counting');
    countProgress();
    let lastCount = performance.now();
    for await (const record of readFastq(file, bytes => { progress.scanConsumed += bytes; })) {
      progress.countedReads++;
      maxReadLength = Math.max(maxReadLength, record.sequence.length);
      if (performance.now() - lastCount >= 100) { countProgress(); lastCount = performance.now(); }
    }
    progress.inputReads = progress.countedReads;
    inputReads += progress.inputReads;
    if (progress.inputReads) Object.assign(progress, { state: 'queued', phase: 'queued', stage: '分割待ち' });
    else Object.assign(progress, { state: 'complete', phase: 'complete', stage: 'リードなし', consumed: file.size, endedMs: performance.now() - started });
  }
  if (!inputReads) throw new Error('FASTQ にリードがありません。');

  // Store only batch metadata up front. Each source keeps its own ordered reader.
  const jobs = inputs.flatMap(input => {
    const { file, progress } = input;
    input.batchCount = Math.ceil(progress.inputReads / options.batchSize);
    if (!input.batchCount) return [];
    input.reader = readFastq(file, bytes => { progress.consumed += bytes; })[Symbol.asyncIterator]();
    return Array.from({ length: input.batchCount }, (_, index) => ({
      input, index, name: `${file.name} · バッチ ${index + 1}`, state: 'queued', ...emptyMetrics(),
      size: Math.min(options.batchSize, progress.inputReads - index * options.batchSize),
    }));
  });
  batchCount = jobs.length;
  const largestBatch = Math.max(...inputs.map(input => Math.min(options.batchSize, input.progress.inputReads)));
  const plan = fileParallelPlan({ parallelMode: options.parallelMode, parallelCount: options.concurrency }, files,
    { referenceBytes, retainedBytes, jobs: batchCount, workingBytes: maxReadLength * largestBatch * 24 }, environment);
  onPlan(plan);

  let bufferedReads = 0, maxBufferedReads = 0;
  const prepareBatch = (job, _, signal) => {
    signal.throwIfAborted();
    if (job.file) return;
    const { input } = job;
    const pending = input.readQueue.then(async () => {
      if (input.readError) throw input.readError;
      if (!job.chunks) {
        const chunks = [];
        try {
          for (let count = 0; count < job.size; count++) {
            signal.throwIfAborted();
            const { value: record, done } = await input.reader.next();
            if (done) throw new Error(`${input.file.name}: 再読込時のリード数が変化しました。`);
            chunks.push(`@${record.header}\n${record.sequence}\n+\n${record.quality}\n`);
            bufferedReads++;
            maxBufferedReads = Math.max(maxBufferedReads, bufferedReads);
          }
          if (job.index + 1 === input.batchCount && !(await input.reader.next()).done) {
            throw new Error(`${input.file.name}: 再読込時のリード数が変化しました。`);
          }
          job.chunks = chunks;
        } catch (error) {
          bufferedReads -= chunks.length;
          // A failed stream cannot safely restart at this batch's record offset.
          input.readError = isMemoryAllocationError(error)
            ? new Error(`${input.file.name}: FASTQ 読込用のメモリーを確保できませんでした。1バッチのリード数を減らして実行してください。`, { cause: error })
            : error;
          throw input.readError;
        }
      }
      job.file = new File(job.chunks, `${input.file.name}.part${job.index + 1}.fq`);
      delete job.chunks;
    });
    input.readQueue = pending.catch(() => {});
    return pending;
  };

  const updateInputProgress = state => {
    const job = jobs[state.index], { input } = job, { progress } = input;
    if (state.state !== job.state) {
      input.activeBatches += Number(state.state === 'running') - Number(job.state === 'running');
      if (state.state === 'complete') input.completedBatches++;
      job.state = state.state;
    }
    for (const key of metrics) {
      progress[key] += state[key] - job[key];
      job[key] = state[key];
    }
    progress.stage = `バッチ ${job.index + 1} / ${input.batchCount}: ${state.stage}`;
    progress.phase = 'processing';
    progress.state = input.activeBatches ? 'running' : state.state === 'error' ? 'error' : 'queued';
    if (input.completedBatches === input.batchCount) {
      Object.assign(progress, { state: 'complete', phase: 'complete', stage: '完了', consumed: input.file.size, endedMs: performance.now() - started });
    }
  };

  try {
    const pool = await runFilePool({ files: jobs, concurrency: plan.limit, prepareJob: prepareBatch, includeFiles: false, retryDelay,
      // Launch the first batch of each file before its second batch. Results
      // still merge by file and batch index regardless of completion order.
      jobPriority: job => -job.index, onJobProgress: updateInputProgress, onProgress: report, onMemoryPressure,
      createSlot: index => {
        const slot = createSlot(index);
        return { initialize: () => slot.initialize(), dispose: () => slot.dispose(),
          run: async (job, notify) => {
            const result = await slot.run(job.file, notify);
            bufferedReads -= job.size;
            delete job.file;
            return result;
          } };
      } });
    return { results: pool.results, execution: { ...plan, ...pool.execution, mode: 'batches', batchSize: options.batchSize, batchCount,
      completedBatches: batchCount, maxActiveBatches: pool.execution.maxActiveFiles, maxActiveFiles,
      maxBufferedReads, maxReadLength, completedFiles: files.length, files: latest.files } };
  } finally { await Promise.all(inputs.map(input => input.reader?.return())); }
}
