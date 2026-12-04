import '../../shared/worker-host.mjs';

/** Sibling workers hosted by the page, reused across comparison rounds. */
export class AbundancePool {
  idle = [];
  workers = new Set();
  peak = 0;

  run(payload, signal, onMonteCarlo) {
    signal.throwIfAborted();
    const worker = this.idle.pop() ?? new Worker(new URL('./abundance-worker.mjs', import.meta.url), { type: 'module' });
    this.workers.add(worker);
    this.peak = Math.max(this.peak, this.workers.size - this.idle.length);

    return new Promise((resolve, reject) => {
      const done = (error, result) => {
        signal.removeEventListener('abort', abort);
        worker.onmessage = worker.onerror = worker.onmessageerror = null;
        if (error) {
          this.workers.delete(worker);
          worker.terminate();
          reject(error);
        } else {
          this.idle.push(worker);
          resolve(result);
        }
      };
      const abort = () => done(signal.reason || new DOMException('Cancelled', 'AbortError'));
      signal.addEventListener('abort', abort, { once: true });
      worker.onerror = event => done(new Error(event.message || '比較Workerが停止しました。'));
      worker.onmessageerror = () => done(new Error('比較Workerからの応答を読み込めませんでした。'));
      worker.onmessage = ({ data }) => {
        if (data.phase === 'monte_carlo') onMonteCarlo();
        else if (data.error) done(Object.assign(new Error(data.error.message), data.error));
        else done(null, data.result);
      };
      // The page worker host may transfer ArrayBuffers. Give it copies so a
      // later comparison can still use the same candidate or representative.
      try {
        worker.postMessage({ ...payload, representative: payload.representative.slice(), candidate: payload.candidate.slice() });
      } catch (error) { done(error); }
    });
  }

  dispose() {
    this.trim(0);
  }

  trim(limit) {
    while (this.workers.size > limit && this.idle.length) {
      const worker = this.idle.pop();
      this.workers.delete(worker);
      worker.terminate();
    }
  }
}
