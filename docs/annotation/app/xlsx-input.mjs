const xlsxType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

export function isXlsx(file) {
  return /\.xlsx$/i.test(file.name) || file.type === xlsxType;
}

export async function readXlsxWorkbook(file) {
  const { read, utils } = await import('../vendor/xlsx.mjs');
  const bytes = new Uint8Array(await file.arrayBuffer());
  try {
    if (bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 3 || bytes[3] !== 4) throw Error('Missing ZIP signature');
    const workbook = read(bytes, { type: 'array', cellDates: true, cellFormula: false, cellHTML: false, cellText: false });
    return { workbook, decodeCell: utils.decode_cell };
  } catch (error) {
    throw Error('XLSXファイルを読み込めません。Excelで開ける .xlsx ファイルを指定してください。', { cause: error });
  }
}

export function xlsxCellText({ t, v }, sheetName, address) {
  if (t === 'z' || v === '') return '';
  if (!(t === 's' && typeof v === 'string') && !(t === 'n' && Number.isFinite(v))) {
    throw Error(`XLSXの「${sheetName}」${address}: 文字列または数値のセルを指定してください。`);
  }
  const value = String(v);
  if (/[\t\r\n]/.test(value)) {
    throw Error(`XLSXの「${sheetName}」${address}: セル内のタブや改行を除いてください。`);
  }
  return value;
}
