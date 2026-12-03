import { loadJapaneseNames } from '../app/japanese-names.mjs';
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

self.onmessage = async ({ data }) => {
  try {
    if (data.workbook) {
      const { namesWorkbook } = await import('./workbook.mjs');
      const result = await namesWorkbook(data.workbook, {
        inputFileName: data.inputFileName,
        rowCount: data.rowCount,
        napCountWidth: data.napCountWidth,
        excelColumnOrder: data.excelColumnOrder,
      });
      self.postMessage({ result }, outputTransfers([result]));
      return;
    }
    const [text, dictionary, dbclsText] = await Promise.all([
      data.file ? readUtf8(data.file) : pastedPathsToTable(data.paths),
      loadJapaneseNames({ supplementalFiles: data.supplementalFiles }),
      data.dbclsFile ? readUtf8(data.dbclsFile) : null,
    ]);
    const result = enrichTable(text, dictionary, { dbclsText });
    self.postMessage({ result }, outputTransfers([result]));
  } catch (error) {
    self.postMessage({ error: error.message });
  } finally {
    self.close();
  }
};
