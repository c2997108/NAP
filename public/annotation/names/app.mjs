import { asBlob } from '../../shared/output-blob.mjs';

const $ = id => document.getElementById(id);
if (new URLSearchParams(location.search).get('embedded') === '1') {
  $('embedded-style').media = 'all';
}

const form = $('names-form');
const fileInput = $('classification-file');
const previewBody = $('preview').tBodies[0];
const dbclsBody = $('dbcls-preview').tBodies[0];
const modes = [$('file-mode'), $('paste-mode')];
const optionInputs = [...modes, $('supplemental-files'), $('dbcls-file')];
const inputs = [...optionInputs, fileInput, $('pasted-paths'), $('names-demo')];
const ranks = { species: '種', genus: '属', family: '科', order: '目' };
const statuses = {
  matched: '一致',
  fallback: '上位階級を採用',
  ambiguous: '候補を確定できず',
  unmatched: '未登録',
  not_applicable: '照合対象外',
};
const count = value => value.toLocaleString('ja-JP');
let tableFile, provenance, result, workbook, inputFileName;
let fromAnnotation = false;
let busy = false;
let revision = 0;
const notify = () => window.dispatchEvent(new Event('nap:names-state'));

function status(message, error = false) {
  $('status').textContent = message;
  $('status').classList.toggle('error', error);
}

function updateControls() {
  const paste = $('paste-mode').checked;
  $('file-input').hidden = paste;
  $('paste-input').hidden = !paste;
  $('handoff-summary').hidden = !fromAnnotation;
  const groupCount = Number.isFinite(provenance?.groups) ? ` · ${count(provenance.groups)} 分類グループ` : '';
  $('handoff-summary').textContent = fromAnnotation ? `分類解析から受け取り · ${tableFile.name}${groupCount}` : '';
  $('classification-file-label').textContent = fromAnnotation ? '別の分類結果ファイルを選択（UTF-8）' : '分類結果ファイル（UTF-8）';
  for (const input of inputs) {
    input.disabled = busy;
  }
  $('clear-dbcls').hidden = !$('dbcls-file').files.length;
  $('clear-dbcls').disabled = busy;
  $('start').disabled = busy || (paste ? !$('pasted-paths').value.trim() : !tableFile);
  $('save-xlsx').disabled = busy || !result;
  $('save-tsv').disabled = busy || !result;
  form.setAttribute('aria-busy', String(busy));
  notify();
}

function clearResult() {
  revision++;
  result = workbook = null;
  previewBody.replaceChildren();
  dbclsBody.replaceChildren();
  $('names-result').hidden = true;
  $('dbcls-result').hidden = true;
  $('dictionary-warning').hidden = true;
  $('export-status').hidden = true;
}

function inputChanged() {
  clearResult();
  status($('paste-mode').checked
    ? '分類パスを貼り付けて「和名・大分類を付与」を押してください。'
    : tableFile ? `${tableFile.name} を読み込みました。「和名・大分類を付与」を押してください。` : '分類結果ファイルを選択してください。');
  updateControls();
}

function loadTable(file, inputProvenance, handoff) {
  provenance = inputProvenance ? structuredClone(inputProvenance) : null;
  tableFile = file;
  fromAnnotation = handoff;
  fileInput.value = '';
  $('file-mode').checked = true;
  inputChanged();
}

function setTable(file, inputProvenance = null) {
  if (busy) throw Error('処理中です。完了してから分類結果を受け渡してください。');
  if (typeof file?.arrayBuffer !== 'function' || typeof file.name !== 'string') {
    throw Error('分類結果のFileが必要です。');
  }
  loadTable(file, inputProvenance, true);
}

function showResult(result, pasted) {
  $('preview-row-label').textContent = pasted ? '入力順' : '入力行';
  const rows = result.preview.map(match => {
    const row = document.createElement('tr');
    for (const value of [count(pasted ? match.line - 1 : match.line), match.column, match.japaneseName, match.group, ranks[match.rank], statuses[match.status], match.path, match.scientificName, match.source]) {
      row.insertCell().textContent = value || '—';
    }
    return row;
  });
  previewBody.replaceChildren(...rows);
  const summary = Object.entries(statuses).map(([key, label]) => `${label} ${count(result.counts[key])}件`).join(' / ');
  $('result-count').textContent = `${count(result.rowCount)}行を処理、照合結果の先頭${count(result.preview.length)}件を表示。 ${summary}`;
  $('names-result').hidden = false;
  $('dictionary-warning').textContent = result.warnings.join('\n');
  $('dictionary-warning').hidden = !result.warnings.length;
  if (result.dbcls) showDbclsResult(result.dbcls, pasted);
}

function showDbclsResult(dbcls, pasted) {
  $('dbcls-row-label').textContent = pasted ? '入力順' : '入力行';
  const rows = dbcls.preview.map(({ line, column, scientificName, candidates }) => {
    const row = document.createElement('tr');
    row.insertCell().textContent = count(pasted ? line - 1 : line);
    row.insertCell().textContent = column;
    const names = document.createElement('ul');
    names.className = 'dbcls-names';
    const citations = document.createElement('ul');
    for (const { name, citations: sources } of candidates) {
      const label = document.createElement('li');
      label.textContent = name;
      names.append(label);
      for (const source of sources) {
        const item = document.createElement('li');
        item.textContent = `${name}（${source}）`;
        citations.append(item);
      }
    }
    const sourceDetails = document.createElement('details');
    const sourceSummary = document.createElement('summary');
    sourceSummary.textContent = `掲載資料（${count(citations.children.length)}件）`;
    sourceDetails.append(sourceSummary, citations);
    row.insertCell().append(names, sourceDetails);
    row.insertCell().textContent = scientificName;
    return row;
  });
  dbclsBody.replaceChildren(...rows);
  $('dbcls-count').textContent = dbcls.count
    ? `候補あり ${count(dbcls.count)}件（先頭${count(rows.length)}件を表示）。全件をTSVで確認できます。`
    : '一致した確認用候補はありません。';
  $('dbcls-preview-wrap').hidden = !rows.length;
  $('dbcls-result').hidden = false;
}

for (const control of optionInputs) {
  control.addEventListener('change', inputChanged);
}
fileInput.addEventListener('change', () => {
  tableFile = fileInput.files[0] || null;
  provenance = null;
  fromAnnotation = false;
  inputChanged();
});
$('names-demo').addEventListener('click', async () => {
  if (busy) return;
  busy = true;
  updateControls();
  status('サンプルデータを読み込んでいます…');
  try {
    const url = new URL('./sample-nt.tsv', import.meta.url);
    const response = await fetch(url);
    if (!response.ok) throw Error(`HTTP ${response.status}`);
    const file = new File([await response.blob()], 'sample-nt.tsv', { type: 'text/tab-separated-values;charset=utf-8' });
    loadTable(file, null, false);
  } catch {
    status('サンプルデータを読み込めませんでした。もう一度お試しください。', true);
  } finally {
    busy = false;
    updateControls();
  }
});
$('pasted-paths').addEventListener('input', inputChanged);
$('clear-dbcls').addEventListener('click', () => {
  $('dbcls-file').value = '';
  inputChanged();
  $('dbcls-file').focus();
});

async function runWorker(message) {
  const worker = new Worker(new URL('./worker.mjs', import.meta.url), { type: 'module' });
  try {
    return await new Promise((resolve, reject) => {
      worker.onmessage = ({ data }) => data.error ? reject(Error(data.error)) : resolve(data.result);
      worker.onerror = () => reject(Error('処理を開始できませんでした。ページを再読み込みしてください。'));
      worker.onmessageerror = () => reject(Error('処理結果を読み込めませんでした。'));
      worker.postMessage(message);
    });
  } finally {
    worker.terminate();
  }
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (busy || $('start').disabled) return;
  clearResult();
  busy = true;
  updateControls();
  const file = $('file-mode').checked ? tableFile : null;
  const paths = file ? '' : $('pasted-paths').value;
  const supplementalFiles = [...$('supplemental-files').files];
  const dbclsFile = $('dbcls-file').files[0];
  status('辞書を読み込み、分類パスを照合しています…');
  try {
    const data = await runWorker({ file, paths, supplementalFiles, dbclsFile });
    data.blob = asBlob(data.blob);
    showResult(data, !file);
    result = data;
    inputFileName = file?.name || 'taxonomy-paths.tsv';
    status('和名・大分類の付与が完了しました。');
  } catch (error) {
    status(error.message, true);
  } finally {
    busy = false;
    updateControls();
  }
});

function download(blob, extension) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = inputFileName.replace(/\.(?:tsv|txt)$/i, '') + `.ja.${extension}`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function exportStatus(message, state = '') {
  const element = $('export-status');
  element.hidden = false;
  element.textContent = message;
  element.classList.toggle('warning', state === 'warning');
  element.classList.toggle('error', state === 'error');
}

$('save-tsv').addEventListener('click', () => {
  if (!busy && result) download(result.blob, 'tsv');
});
$('save-xlsx').addEventListener('click', async () => {
  if (busy || !result) return;
  if (workbook) {
    download(workbook.blob, 'xlsx');
    return;
  }
  busy = true;
  updateControls();
  exportStatus('Excelファイルを作成しています…');
  try {
    workbook = await runWorker({
      workbook: result.blob,
      inputFileName,
      rowCount: result.rowCount,
      napCountWidth: result.napCountWidth,
      excelColumnOrder: result.excelColumnOrder,
    });
    workbook.blob = asBlob(workbook.blob);
    download(workbook.blob, 'xlsx');
    if (workbook.warnings?.length) exportStatus(workbook.warnings.join('\n'), 'warning');
    else exportStatus('Excelファイルを作成しました。');
  } catch (error) {
    workbook = null;
    exportStatus(error.message, 'error');
  } finally {
    busy = false;
    updateControls();
  }
});

window.napNames = {
  setTable,
  get state() {
    return {
      busy,
      revision,
      resultBytes: (result?.blob.size || 0) + (workbook?.blob.size || 0),
      input: tableFile && $('file-mode').checked ? { name: tableFile.name, size: tableFile.size, provenance, fromAnnotation } : null,
      result: result ? { rowCount: result.rowCount, counts: { ...result.counts }, dbclsCount: result.dbcls?.count || 0 } : null,
    };
  },
};
updateControls();
window.dispatchEvent(new Event('nap:ready'));
