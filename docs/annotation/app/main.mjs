import { defaults, validateOptions } from './core.mjs';
import { memoryBudget, cpuParallelism } from './parallel.mjs';
import { makeZipInWorker } from '../../shared/zip-client.mjs';
import { resultBytes, retainedResultBytes } from '../../shared/result-memory.mjs';
import { outputBlobs } from '../../shared/output-blob.mjs';
import { annotationGroupTable } from './result-page.mjs';
const $ = id => document.getElementById(id);
const groupedTaxonomyTable = 'all.cnt.seq.qual.tax.sp.txt';
let tableFile, referenceFile, pathFile, dbFiles = [], provenance = null, worker, result, busy = false, generation = 0, timer, started;
let manualBudgetMB = defaults.memoryBudgetMB;
let manualParallelQueries = defaults.parallelQueries;
const notify = () => window.dispatchEvent(new Event('nap:annotation-state'));
function status(message, error = false) { $('status').textContent = message; $('status').classList.toggle('error', error); }
function controls() {
  $('start').disabled = busy || !tableFile || !crossOriginIsolated;
  $('cancel').disabled = !busy;
  for (const input of document.querySelectorAll('#options input,#options textarea,#options select,#reference-mode,input[type=file],#demo')) input.disabled = busy;
  $('input-summary').textContent = tableFile ? `${tableFile.name} · ${(tableFile.size / 1024).toFixed(1)} KB${provenance ? ' · get-consensusから受け取り' : ''}` : 'id・seq・qual・サンプル別カウントを含むExcel（.xlsx）またはタブ区切り表（.txt、.tsv）を指定してください。';
  notify();
}
function memorySettings() {
  const automatic = $('memory-mode').value === 'auto', plan = memoryBudget({ memoryMode: 'auto' });
  $('memory-budget').readOnly = automatic;
  $('memory-budget').min = automatic ? '1' : '256';
  $('memory-budget').value = automatic ? plan.budgetMB : manualBudgetMB;
  $('memory-budget-summary').textContent = automatic
    ? `${plan.deviceMemoryGB === null ? '端末RAM情報を取得できないため512 MiBで設定' : `RAM概算 ${plan.deviceMemoryGB} GiBの25%から自動設定`}。空きRAMの実測値ではありません。不足時は並列数を減らします。`
    : '手動の予算で並列数を調整します。実メモリーの上限を保証する値ではありません。不足時は並列数を減らします。';
}
function parallelSettings() {
  const automatic = $('parallel-mode').value === 'auto', cpu = cpuParallelism({ parallelMode: 'auto' });
  $('parallel-queries').readOnly = automatic;
  $('parallel-queries').value = automatic ? cpu.requested : manualParallelQueries;
  $('parallel-summary').textContent = automatic
    ? `${cpu.processorSource === 'device' ? `CPU ${cpu.cores} 論理コアから自動設定` : 'CPU情報を取得できないため2グループで設定'}。DB・メモリー・配列数に応じて実際の並列数を調整します。`
    : 'CPU・DBサイズ・メモリー予算に合わせて実際の並列数を調整します。1で逐次検索。';
}
$('parallel-mode').onchange = parallelSettings;
$('parallel-queries').oninput = () => { if ($('parallel-mode').value === 'manual') manualParallelQueries = $('parallel-queries').value; };
$('memory-mode').onchange = memorySettings;
$('memory-budget').oninput = () => { if ($('memory-mode').value === 'manual') manualBudgetMB = $('memory-budget').value; };
function busyState(value) { busy = value; controls(); clearInterval(timer); if (value) { started = Date.now(); timer = setInterval(() => $('elapsed').textContent = `${Math.floor((Date.now() - started) / 1000)} 秒`, 1000); } else $('elapsed').textContent = started ? `${((Date.now() - started) / 1000).toFixed(1)} 秒` : ''; }
function clearResult() { generation++; result = null; $('results').hidden = true; $('progress-panel').hidden = true; $('progress').value = 0; $('progress-value').textContent = '0%'; $('progress-detail').textContent = ''; $('log').textContent = ''; }
function setTable(file, inputProvenance = null) {
  if (busy) throw Error('分類解析中です。終了または中止してから入力を変更してください。');
  if (!file || typeof file.text !== 'function') throw Error('コンセンサス集計表のFileが必要です。');
  tableFile = file; provenance = inputProvenance ? structuredClone(inputProvenance) : null;
  clearResult(); controls(); status('コンセンサス集計表を読み込みました。参照DBと条件を確認して「分類解析を開始」を押してください。');
}
function referenceMode() {
  for (const mode of ['local','folder','fasta']) $(`${mode}-reference`).hidden = $('reference-mode').value !== mode;
  $('reference-summary').textContent = $('reference-mode').value === 'fasta' ? [referenceFile?.name,pathFile?.name].filter(Boolean).join(' · ') : $('reference-mode').value === 'folder' ? `${dbFiles.length} ファイルを選択` : '';
}
$('table-file').onchange = () => { if ($('table-file').files[0]) setTable($('table-file').files[0]); };
$('reference-mode').onchange = referenceMode;
$('reference-file').onchange = () => { referenceFile = $('reference-file').files[0]; referenceMode(); };
$('taxonomy-file').onchange = () => { pathFile = $('taxonomy-file').files[0]; referenceMode(); };
$('db-folder').onchange = () => { dbFiles = [...$('db-folder').files]; referenceMode(); };
function table(id, headers, rows) {
  const element = $(id); element.replaceChildren();
  const head = document.createElement('thead'), tr = document.createElement('tr');
  for (const label of headers) { const th = document.createElement('th'); th.textContent = label; tr.append(th); }
  head.append(tr); element.append(head);
  const body = document.createElement('tbody');
  for (const cells of rows) { const row = document.createElement('tr'); for (const value of cells) { const td = document.createElement('td'); td.textContent = typeof value === 'number' ? value.toLocaleString('ja-JP',{maximumFractionDigits:5}) : value; row.append(td); } body.append(row); }
  element.append(body);
}
function download(name, blob) { const url = URL.createObjectURL(blob), link = document.createElement('a'); link.href = url; link.download = name; link.click(); setTimeout(() => URL.revokeObjectURL(url), 60000); }
function releaseWorker(terminate = true) {if(worker){worker.onmessage=worker.onerror=null;if(terminate)worker.terminate();worker=null;}}
function finish(data) {
  data.files = outputBlobs(data.files);
  result = data; $('results').hidden = false;
  $('save-xlsx').disabled = !result.files.has('all.cnt.seq.qual.tax.sp.xlsx');
  const s = result.manifest.summary;
  $('metrics').textContent = `${s.representatives} 代表配列 / ${s.annotated} 配列に分類情報 / ${s.internalControls} 内部コントロール / ${s.groups} 分類グループ`;
  $('warnings').textContent = result.manifest.warnings.join('\n');
  const { id, headers, rows } = annotationGroupTable(result);
  table(id, headers, rows);
  $('outputs').replaceChildren();
  for (const [name, blob] of result.files) { const button = document.createElement('button'); button.className = 'file-button'; button.textContent = name; button.onclick = () => download(name, blob); $('outputs').append(button); }
  $('progress').value = 1; $('progress-value').textContent = '100% · 完了';
  status(`分類解析が完了しました。${result.files.size} ファイルを保存できます。`); busyState(false);
}
$('start').onclick = () => {
  if (busy || !tableFile) return;
  try {
    const values = new FormData($('options')), options = validateOptions(Object.fromEntries(Object.entries(defaults).map(([key,value]) => [key,typeof value === 'number' ? Number(values.get(key)) : values.get(key)])));
    const mode = $('reference-mode').value;
    if (mode === 'fasta' && (!referenceFile || !pathFile)) throw Error('参照FASTAと分類対応表を選択してください。');
    if (mode === 'folder' && !dbFiles.length) throw Error('参照DBフォルダーを選択してください。');
    clearResult(); const token = generation; busyState(true); $('progress-panel').hidden = false; status('分類解析を開始しています…');
    worker = new Worker(new URL('./pipeline-worker.mjs', import.meta.url), { type: 'module' });
    const fail = error => { if (token !== generation) return; releaseWorker(); busyState(false); status(error.name === 'AbortError' ? '分類解析を中止しました。' : error.message,error.name !== 'AbortError'); };
    worker.onerror = event => fail(new Error(event.message));
    worker.onmessage = ({ data }) => {
      if (token !== generation) return;
      if (data.error) fail(data.error);
      else if (data.result) { releaseWorker(false); finish(data.result); }
      else if (data.progress) {
        const p = data.progress; $('progress').value = Math.max($('progress').value,p.fraction); $('progress-value').textContent = `${Math.floor($('progress').value * 100)}% · ${p.phase}`; $('progress-detail').textContent = p.detail;
        const line = `${p.phase}: ${p.detail}`; status(line); $('log').textContent += line + '\n';
      }
    };
    worker.postMessage({ tableFile, mode, referenceFile, pathFile, dbFiles, options, provenance, retainedBytes: retainedResultBytes('annotation') });
  } catch (error) { status(error.message,true); }
};
$('cancel').onclick = () => { $('cancel').disabled = true; status('分類解析を中止しています…'); worker?.postMessage({cancel:true}); };
$('save-xlsx').onclick = () => {
  const name = 'all.cnt.seq.qual.tax.sp.xlsx', blob = result?.files.get(name);
  if (blob) download(name, blob);
};
$('zip').onclick = async () => {
  $('zip').disabled = true;
  try { download('annotation-results.zip', await makeZipInWorker([...result.files].map(([name,blob]) => ({ name,blob })))); }
  catch (error) { status(error.message,true); }
  finally { $('zip').disabled = false; }
};
$('demo').onclick = async () => {
  try {
    const response = await fetch('../examples/expected.json'); if (!response.ok) throw Error('デモを読み込めません。');
    const demo = await response.json(), samples = demo.samples;
    setTable(new File(['id\tseq\tqual\tsample_A\tsample_B\n' + samples.map((sample,index) => [`demo_${index+1}`,sample.sequence,'I'.repeat(sample.sequence.length),index ? 0 : 6,index ? 6 : 0].join('\t')).join('\n') + '\n'],'demo.seq.qual.txt'));
    referenceFile = new File([samples.map((sample,index)=>`>demo_ref_${index+1}\n${sample.sequence}\n`).join('')],'demo-reference.fa');
    pathFile = new File([samples.map((sample,index)=>`demo_ref_${index+1}\tDemo;Group_${index+1}\n`).join('')],'demo-reference.path');
    $('reference-mode').value = 'fasta'; referenceMode(); status('合成デモを読み込みました。Demo分類の動作確認用データです。');
  } catch (error) { status(error.message,true); }
};
window.napAnnotation = {
  setTable,
  exportTable(revision = generation) {
    const blob = result?.files.get(groupedTaxonomyTable);
    if (busy || revision !== generation || !blob) throw Error('分類解析の完了後に集計表を渡してください。');
    const { groups, samples } = result.manifest.summary;
    return {
      file: new File([blob], groupedTaxonomyTable, { type: 'text/tab-separated-values;charset=utf-8' }),
      provenance: { application: 'NAP', stage: 'annotation', groups, samples },
    };
  },
  get result() { return result; },
  get state() {
    const table = result?.files.get(groupedTaxonomyTable);
    const summary = result?.manifest.summary;
    return {
      busy, revision: generation, resultBytes: resultBytes(result?.files),
      input: tableFile ? { name: tableFile.name, size: tableFile.size } : null,
      result: summary,
      table: table ? { name: groupedTaxonomyTable, size: table.size, groups: summary.groups, samples: summary.samples } : null,
    };
  },
};
referenceMode(); memorySettings(); parallelSettings(); controls();
