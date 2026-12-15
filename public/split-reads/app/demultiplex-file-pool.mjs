import { mapParallel } from '../../get-consensus/app/parallel.mjs';

// Reuse BLAST slots between files; release failed and surplus slots before
// retrying. Outputs remain indexed by the original input order.
export async function runFilePool({ files, concurrency, createSlot, prepareJob = () => {}, jobPriority = file => file.size, adaptive, includeFiles = true, onJobProgress = () => {}, onProgress = () => {}, onMemoryPressure = () => {}, retryDelay, now = () => performance.now() }) {
  if (!files.length) throw new Error('FASTQ または FASTQ.gz を選択してください。');
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new Error('同時処理ファイル数は1以上の整数にしてください。');
  const limit = adaptive ? concurrency : Math.min(concurrency, files.length), started = now(), slots = new Set(), idle = [];
  const budget = adaptive?.budget ?? { limit, memoryRetries: 0 };
  const newState = (file, index) => ({ index, name: file.name, size: file.size, state: 'queued', phase: 'queued', stage: '待機中', inputReads: null, countedReads: 0, scanConsumed: 0, consumed: 0, totalReads: 0, assignedReads: 0, segments: 0, batches: 0, attempts: 0 });
  const states = includeFiles ? files.map(newState) : [];
  let activeFiles = 0, completedFiles = 0, maxActiveFiles = 0, nextSlot = 0;
  const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
  const totalWeight = files.reduce((sum, file) => sum + Math.max(1, file.size), 0);
  const fraction = state => state.state === 'complete' ? 1 : state.inputReads > 0 ? Math.min(0.99, state.totalReads / state.inputReads) : 0;
  const snapshot = () => states.map(state => ({ ...state, fraction: fraction(state) }));
  const emit = stage => {
    const poolProgress = { type: 'progress', stage, concurrency: budget.limit, memoryRetries: budget.memoryRetries, activeFiles, completedFiles, fileCount: files.length };
    if (!includeFiles) { onProgress(poolProgress); return; }
    onProgress({ ...poolProgress,
      fraction: states.reduce((sum, file) => sum + fraction(file) * Math.max(1, file.size), 0) / totalWeight,
      totalBytes, consumed: states.reduce((sum, file) => sum + file.consumed, 0),
      totalReads: states.reduce((sum, file) => sum + file.totalReads, 0), assignedReads: states.reduce((sum, file) => sum + file.assignedReads, 0),
      segments: states.reduce((sum, file) => sum + file.segments, 0), batches: states.reduce((sum, file) => sum + file.batches, 0), files: snapshot() });
  };
  const closing = [];
  const close = slot => {
    if (!slots.delete(slot)) return;
    const pending = slot.dispose();
    closing.push(pending);
    return pending;
  };
  try {
    const results = await mapParallel(files, limit, async (file, index, signal, enqueue) => {
      const state = states[index] ??= newState(file, index);
      Object.assign(state, { state: 'running', phase: 'counting', stage: '総リード数を確認', startedMs: state.startedMs ?? now() - started });
      state.attempts++; onJobProgress(state); emit(`${state.name} を開始`);
      let slot;
      const abort = () => { if (slot) close(slot); };
      signal.addEventListener('abort', abort, { once: true });
      try {
        let result = await prepareJob(file, index, signal, enqueue);
        signal.throwIfAborted();
        if (result === undefined) {
          slot = idle.pop();
          if (!slot) { slot = createSlot(nextSlot++); slots.add(slot); await slot.initialize(); }
          signal.throwIfAborted();
          result = await slot.run(file, message => {
            for (const key of ['phase', 'stage']) if (message[key] !== undefined) state[key] = message[key];
            if (message.inputReads !== undefined && message.inputReads !== null) state.inputReads = message.inputReads;
            // Keep high-water marks during a whole-file retry. Nothing from a
            // failed attempt is added to final output or counted twice.
            for (const key of ['countedReads', 'scanConsumed', 'consumed', 'totalReads', 'assignedReads', 'segments', 'batches']) if (message[key] !== undefined) state[key] = Math.max(state[key], message[key]);
            onJobProgress(state);
            emit(`${state.name}: ${message.stage}`);
          }, undefined, { concurrency: budget.limit, batchLimit: budget.batchLimit, recoveryRound: budget.recoveryRound });
        }
        Object.assign(state, { state: 'complete', phase: 'complete', stage: '完了', inputReads: result.summary.totalReads, consumed: state.size, totalReads: result.summary.totalReads, assignedReads: result.summary.assignedReads, segments: result.summary.segments, batches: result.summary.batches, endedMs: now() - started });
        onJobProgress(state);
        if (slot) {
          if (slots.size > budget.limit) close(slot); else idle.push(slot);
        }
        if (!includeFiles) delete states[index];
        return result;
      } catch (error) {
        if (error.batchLimit) budget.batchLimit = Math.min(budget.batchLimit ?? Infinity, error.batchLimit);
        if (slot) await close(slot);
        state.state = 'error'; state.phase = 'error'; state.stage = error.message || String(error); state.endedMs = now() - started;
        onJobProgress(state);
        emit(`${state.name}: エラー`);
        throw new Error(`${state.name}: ${error.message || error}`);
      } finally { signal.removeEventListener('abort', abort); }
    }, { budget, retryDelay, priority: jobPriority, selectNext: adaptive?.selectNext,
      onState: state => { activeFiles = state.active.length; completedFiles = state.completed; maxActiveFiles = Math.max(maxActiveFiles, activeFiles); emit('ファイル分割'); },
      onMemoryPressure: pressure => {
        while (idle.length && slots.size > budget.limit) close(idle.pop());
        const state = states[pressure.index]; state.state = 'queued'; state.phase = 'queued'; state.stage = 'メモリー不足のため再試行待ち';
        onJobProgress(state);
        onMemoryPressure({ ...pressure, name: state.name });
      }
    });
    return { results, execution: { concurrency: budget.limit, initialLimit: limit, maxActiveFiles, memoryRetries: budget.memoryRetries, ...(includeFiles ? { files: snapshot() } : {}) } };
  } finally { for (const slot of slots) close(slot); await Promise.all(closing); }
}
