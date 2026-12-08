import { loadJapaneseNames } from '../app/japanese-names.mjs';
import { isXlsx } from '../app/xlsx-input.mjs';
import { outputTransfers } from '../../shared/output-blob.mjs';
import { enrichTable, pastedPathsToTable } from './table.mjs';

async function readUtf8(file) {
  const bytes = await file.arrayBuffer();
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw Error(`${file.name} をUTF-8で読み込めません。`);
  }
}

async function readClassificationInput(file, paths) {
  if (!file) return { text: pastedPathsToTable(paths) };
  if (isXlsx(file)) {
    const { readClassificationXlsx } = await import('./classification-xlsx.mjs');
    return readClassificationXlsx(file);
  }
  return { text: await readUtf8(file) };
}

self.onmessage = async ({ data }) => {
  try {
    if (data.workbook) {
      const { namesWorkbook } = await import('./workbook.mjs');
      const result = await namesWorkbook(data.workbook, {
        inputFileName: data.inputFileName,
        rowCount: data.rowCount,
        excelColumnOrder: data.excelColumnOrder,
      });
      self.postMessage({ result }, outputTransfers([result]));
      return;
    }
    const [{ text, rowNumbers }, dictionary, dbclsText] = await Promise.all([
      readClassificationInput(data.file, data.paths),
      loadJapaneseNames({ supplementalFiles: data.supplementalFiles }),
      data.dbclsFile ? readUtf8(data.dbclsFile) : null,
    ]);
    const result = enrichTable(text, dictionary, { dbclsText, rowNumbers });
    self.postMessage({ result }, outputTransfers([result]));
  } catch (error) {
    self.postMessage({ error: error.message });
  } finally {
    self.close();
  }
};
