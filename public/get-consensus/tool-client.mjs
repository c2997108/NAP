import { mafftCommands } from './mafft.mjs';

/** Each native call gets its own instance, heap and filesystem. Only the JS
 * worker for small MAFFT jobs can be borrowed again within the same phase. */
export class ConsensusTools {
  #jobs = new Set();
  #modules = new Map();
  #idle = new Map();
  #reuseMafft;
  constructor({ compiledModules = false, reuseMafft = false } = {}) {
    this.compiledModules = compiledModules;
    this.#reuseMafft = reuseMafft;
  }
  releaseMafftWorkers() {
    for (const [worker, timer] of this.#idle) {
      clearTimeout(timer);
      worker.terminate();
    }
    this.#idle.clear();
  }
  disableMafftReuse() {
    this.#reuseMafft = false;
    this.releaseMafftWorkers();
  }
  #borrow() {
    const worker = this.#idle.keys().next().value;
    if (!worker) return;
    clearTimeout(this.#idle.get(worker));
    this.#idle.delete(worker);
    return worker;
  }
  #park(worker) {
    if (!this.#reuseMafft) { worker.terminate(); return; }
    // A slow final cluster must not keep a full set of idle workers alive.
    const timer = setTimeout(() => {
      this.#idle.delete(worker);
      worker.terminate();
    }, 250);
    this.#idle.set(worker, timer);
  }
  // Cache promises too, so simultaneously starting jobs compile just once.
  // The whole cache is released when the sample worker closes.
  #module(tool) {
    if (!this.#modules.has(tool)) {
      const pending = (async () => {
        const directory = ['blastn', 'makeblastdb'].includes(tool) ? '../shared/wasm/' : './wasm/';
        const response = await fetch(new URL(directory + tool + '.wasm', import.meta.url));
        if (!response.ok) throw Error(`${tool}: WASMを読み込めません (HTTP ${response.status})`);
        return WebAssembly.compile(await response.arrayBuffer());
      })();
      this.#modules.set(tool, pending);
      pending.catch(() => this.#modules.delete(tool));
    }
    return this.#modules.get(tool);
  }
  async run(tool, args = [], settings = {}) {
    settings.signal?.throwIfAborted();
    if (this.compiledModules && ['blastn', 'makeblastdb', 'minimap2'].includes(tool)) {
      return this.#run(tool, args, settings, { wasmModule: await this.#module(tool) });
    }
    return this.#run(tool, args, settings);
  }
  #run(tool, args, { files = {}, outputs = [], stdin = '', signal, onProgress, size }, modules = {}) {
    if (signal?.aborted) return Promise.reject(new DOMException('Cancelled', 'AbortError'));
    const reusable = this.#reuseMafft && tool === 'mafft' && size?.count < 100 &&
      size.maxLength < 3000 && stdin.length <= 65536;
    let worker = (reusable && this.#borrow()) || new Worker(new URL('./tool-worker.mjs', import.meta.url), { type: 'module' });
    this.#jobs.add(worker);
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (terminate = true) => {
        const finished = worker;
        if (!finished) return;
        settled = true; worker = null;
        finished.onmessage = null; finished.onerror = null;
        if (terminate) finished.terminate(); this.#jobs.delete(finished); signal?.removeEventListener('abort', abort);
      };
      const abort = () => { done(); reject(new DOMException('Cancelled', 'AbortError')); };
      signal?.addEventListener('abort', abort, { once: true });
      worker.onerror = event => { done(); reject(new Error(event.message)); };
      worker.onmessage = ({ data }) => {
        if (settled) return;
        if (data.progress) { onProgress?.(data.progress); return; }
        if (data.mafftResult) {
          const idle = worker;
          done(false);
          this.#park(idle);
          resolve(data.mafftResult);
          return;
        }
        // A final reply is followed by self.close() in the worker. Avoid racing
        // that graceful shutdown with a second, forced termination.
        done(false);
        if (data.error) reject(Object.assign(new Error(data.error), { code: data.code }));
        else resolve(data.result);
      };
      const message = { tool, args, files, outputs, stdin, reusable };
      try {
        try { worker.postMessage({ ...message, ...modules }); }
        catch (error) {
          if (error.name !== 'DataCloneError' || !Object.keys(modules).length) throw error;
          worker.postMessage(message); // Fall back to the native loader.
        }
      }
      catch (error) { done(); reject(error); }
    });
  }
  async align(fasta, options = {}) {
    const { args = ['--auto'], isolatedStages = false, size, ...settings } = options;
    settings.signal?.throwIfAborted();
    // On memory pressure, terminate each native MAFFT stage before starting
    // the next. The normal path keeps its single worker and startup cost.
    if (isolatedStages) return import('./mafft.mjs').then(({ alignMafft }) => alignMafft(fasta, args,
      (tool, argv, files) => this.run(tool, argv, { ...files, signal: settings.signal }),
      (command, detail) => settings.onProgress?.(detail || { command })));
    if (this.compiledModules && size) {
      const entries = await Promise.all(mafftCommands(args, size).map(async tool =>
        [tool, await this.#module(tool).catch(() => undefined)]));
      return this.#run('mafft', args, { ...settings, size, stdin: fasta }, { mafftModules: Object.fromEntries(entries) });
    }
    return this.run('mafft', args, { ...settings, stdin: fasta });
  }
}
import '../shared/worker-host.mjs';
