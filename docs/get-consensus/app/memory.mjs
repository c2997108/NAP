// One pause per reduction, including when several peers fail together.
export const memoryRetryDelay = round => Math.min(4000, 1000 * 2 ** (round - 1));

export function waitForMemory(round, signal) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, memoryRetryDelay(round));
    signal?.addEventListener('abort', abort, { once: true });
  });
}

export function isMemoryAllocationError(error) {
  return error?.code === 'WASM_MEMORY' || /WebAssembly\.Memory\(\).*?(?:could not allocate|allocation failed)|out of memory|Cannot enlarge memory arrays|Array buffer allocation failed|\bcannot allocate\b|\ballocation (?:error|failed)\b|\bfailed to allocate\b|std::bad_alloc|Aborted\(OOM\)/i.test(error?.message || String(error));
}

export function memoryError(error) {
  const failure = new Error('解析に必要なメモリーを確保できませんでした。他のタブを閉じ、ブラウザーを再起動してから、NAPだけを開いて再解析してください。同じエラーが出る場合は、同時に処理するサンプル数を減らしてください。');
  failure.name = 'MemoryAllocationError'; failure.code = 'WASM_MEMORY'; failure.cause = error;
  return failure;
}

export function errorDetails(error) {
  const details = [], seen = new Set();
  while (error && !seen.has(error)) {
    seen.add(error); details.push(error.stack || error.message || String(error));
    error = error.cause;
  }
  return details.join('\n原因:\n');
}
