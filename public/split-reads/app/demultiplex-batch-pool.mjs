import { readFastq } from './demultiplex-core.mjs';
import { runFilePool } from './demultiplex-file-pool.mjs';
import { fileParallelPlan } from '../../shared/parallel-settings.mjs';
import { isMemoryAllocationError } from '../../get-consensus/app/memory.mjs';

const metrics = ['totalReads', 'assignedReads', 'segments', 'batches'];
const emptyMetrics = () => ({ totalReads: 0, assignedReads: 0, segments: 0, batches: 0 });

export async function runFileBatches({ files, options, referenceBytes = 0, retainedBytes = 0, createSlot, onProgress = () => {}, onPlan = () => {}, onMemoryPressure = () => {}, environment = globalThis.navigator || {}, retryDelay }) {
  if (!files.length) throw new Error('FASTQ または FASTQ.gz を選択してください。');
  const started = performance.now();
  const inputs = files.map((file, index) => ({
    file, batchCount: 0, activeBatches: 0, completedBatches: 0, results: [], readQueue: Promise.resolve(),
    progress: { index, name: file.name, size: file.size, state: 'queued', phase: 'queued', stage: '待機中', inputReads: null,
      countedReads: 0, scanConsumed: 0, consumed: 0, ...emptyMetrics() },
  }));
  const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
  const totalWeight = files.reduce((sum, file) => sum + Math.max(1, file.size), 0);
  let maxReadLength = 0, scannedFiles = 0, batchCount = 0, finishedFiles = 0, completedBatches = 0;
  let maxActiveFiles = 0, maxActiveBatches = 0, latest, startedProcessing = false;
  const openInputs = new Set();
  const report = ({ stage, concurrency = budget.limit, memoryRetries = budget.memoryRetries }) => {
    let activeFiles = 0, activeBatches = 0, consumed = 0, completedWeight = 0;
    const totals = emptyMetrics();
    const fileProgress = inputs.map(input => {
      const { progress, activeBatches: fileBatches } = input;
      if (fileBatches) activeFiles++;
      activeBatches += fileBatches;
      consumed += progress.consumed;
      for (const key of metrics) totals[key] += progress[key];
      const fraction = progress.state === 'complete' ? 1 : progress.inputReads > 0 ? Math.min(0.99, progress.totalReads / progress.inputReads) : 0;
      completedWeight += fraction * Math.max(1, progress.size);
      return { ...progress, activeBatches: fileBatches, fraction };
    });
    maxActiveFiles = Math.max(maxActiveFiles, activeFiles);
    maxActiveBatches = Math.max(maxActiveBatches, activeBatches);
    const phase = startedProcessing ? 'processing' : 'counting';
    latest = { ...totals, type: 'progress', mode: 'batches', stage, phase, fraction: startedProcessing ? completedWeight / totalWeight : 0,
      concurrency, memoryRetries, batchCount: scannedFiles === files.length ? batchCount : null,
      activeBatches, completedBatches, activeFiles, completedFiles: finishedFiles, fileCount: files.length, consumed, totalBytes, files: fileProgress };
    onProgress(latest);
  };

  const estimate = workingBytes => fileParallelPlan({ parallelMode: options.parallelMode, parallelCount: options.concurrency }, files,
    { referenceBytes, retainedBytes, jobs: Infinity, workingBytes }, environment);
  let workingBytes = 0, plan = estimate(workingBytes);
  const initialLimit = plan.limit, budget = { limit: initialLimit, memoryRetries: 0 };
  onPlan(plan);

  // Count a source when its first job starts. Unrelated sources can begin BLAST
  // while a longer source is still being counted.
  async function countInput(input, signal) {
    const { file, progress } = input;
    openInputs.add(input);
    const countProgress = () => report({ stage: `${file.name}: ${progress.stage}` });
    countProgress();
    let lastCount = performance.now(), longest = 0, counted = 0, consumed = 0;
    for await (const record of readFastq(file, bytes => { consumed += bytes; progress.scanConsumed = Math.max(progress.scanConsumed, consumed); })) {
      signal.throwIfAborted();
      progress.countedReads = Math.max(progress.countedReads, ++counted);
      longest = Math.max(longest, record.sequence.length);
      if (performance.now() - lastCount >= 100) { countProgress(); lastCount = performance.now(); }
    }
    signal.throwIfAborted();
    progress.inputReads = counted;
    maxReadLength = Math.max(maxReadLength, longest);
    const inputWorkingBytes = longest * Math.min(options.batchSize, progress.inputReads) * 24;
    if (inputWorkingBytes > workingBytes) {
      workingBytes = inputWorkingBytes;
      plan = estimate(workingBytes);
      if (budget.limit > plan.limit) {
        budget.limit = plan.limit;
        onPlan(plan);
      }
    }
  }

  const newJob = (input, index) => ({ input, index, name: `${input.file.name} · バッチ ${index + 1}`, state: 'queued', ...emptyMetrics(),
    size: Math.min(options.batchSize, input.progress.inputReads - index * options.batchSize) });
  const jobs = inputs.map(input => ({ input, index: null, name: input.file.name, size: input.file.size }));
  const selectNext = (pending, active) => {
    const activeInputs = new Set([...active].map(index => jobs[index].input));
    // Once every remaining file has a lane, further batches fill idle slots.
    if (activeInputs.size === files.length - finishedFiles) return 0;
    const resume = [...openInputs].some(input => !activeInputs.has(input));
    const position = pending.findIndex(index => {
      const { input } = jobs[index];
      return !activeInputs.has(input) && (!resume || openInputs.has(input));
    });
    return Math.max(0, position);
  };

  let bufferedReads = 0, maxBufferedReads = 0;
  const prepareBatch = async (job, _, signal, enqueue) => {
    signal.throwIfAborted();
    if (job.file) return;
    const { input } = job, { file, progress } = input;
    if (job.index === null) {
      if (progress.inputReads === null) await countInput(input, signal);
      input.batchCount = Math.ceil(progress.inputReads / options.batchSize);
      batchCount += input.batchCount;
      scannedFiles++;
      if (input.batchCount) {
        input.reader = readFastq(file, bytes => { progress.consumed += bytes; })[Symbol.asyncIterator]();
        enqueue([newJob(input, 0)]);
      }
      return { summary: emptyMetrics() };
    }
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
    // Keep only the next batch from each reader queued. The current job has
    // reserved its records before the successor can extend the read queue.
    const next = job.index + 1;
    if (!job.enqueuedNext && next < input.batchCount) {
      job.enqueuedNext = true;
      enqueue([newJob(input, next)]);
    }
    return pending;
  };

  const finishInput = (input, stage) => {
    Object.assign(input.progress, { state: 'complete', phase: 'complete', stage, consumed: input.file.size, endedMs: performance.now() - started });
    finishedFiles++;
    openInputs.delete(input);
  };

  const updateInputProgress = state => {
    const job = jobs[state.index], { input } = job, { progress } = input;
    progress.startedMs ??= performance.now() - started;
    if (job.index === null) {
      if (state.state === 'complete' && !input.batchCount) finishInput(input, 'リードなし');
      else if (!input.activeBatches && progress.state !== 'complete') {
        if (state.state === 'complete') Object.assign(progress, { state: 'queued', phase: 'queued', stage: '分割待ち' });
        else Object.assign(progress, { state: state.state, phase: state.phase, stage: state.stage });
      }
      return;
    }
    startedProcessing = true;
    if (state.state !== job.state) {
      input.activeBatches += Number(state.state === 'running') - Number(job.state === 'running');
      if (state.state === 'complete') { input.completedBatches++; completedBatches++; }
      job.state = state.state;
    }
    for (const key of metrics) {
      progress[key] += state[key] - job[key];
      job[key] = state[key];
    }
    progress.phase = 'processing';
    progress.stage = `バッチ ${job.index + 1} / ${input.batchCount}: ${state.phase === 'counting' ? '分割を開始' : state.stage}`;
    progress.state = input.activeBatches ? 'running' : state.state === 'error' ? 'error' : 'queued';
    if (state.state === 'complete' && input.completedBatches === input.batchCount) finishInput(input, '完了');
  };

  try {
    const pool = await runFilePool({ files: jobs, concurrency: initialLimit, prepareJob: prepareBatch, includeFiles: false, retryDelay,
      adaptive: { budget, selectNext }, jobPriority: job => job.input.file.size,
      onJobProgress: updateInputProgress, onProgress: report, onMemoryPressure,
      createSlot: index => {
        const slot = createSlot(index);
        return { initialize: () => slot.initialize(), dispose: () => slot.dispose(),
          run: async (job, notify, _inputReadCount, recovery) => {
            const result = await slot.run(job.file, notify, job.size, recovery);
            bufferedReads -= job.size;
            delete job.file;
            return result;
          } };
      } });
    if (!batchCount) throw new Error('FASTQ にリードがありません。');
    for (const [index, job] of jobs.entries()) if (job.index !== null) job.input.results[job.index] = pool.results[index];
    return { results: inputs.flatMap(input => input.results), execution: { ...plan, ...pool.execution, mode: 'batches', batchSize: options.batchSize, batchCount,
      limit: Math.min(plan.limit, batchCount), concurrency: Math.min(budget.limit, batchCount), initialLimit: Math.min(initialLimit, batchCount),
      completedBatches, maxActiveBatches, maxActiveFiles,
      maxBufferedReads, maxReadLength, completedFiles: files.length, files: latest.files } };
  } finally { await Promise.all(inputs.map(input => input.reader?.return())); }
}
