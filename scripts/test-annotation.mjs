import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { readFile,writeFile,mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath,pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { createServer } from './serve.mjs';
import { unzipSync,strFromU8 } from '../public/get-consensus/vendor/fflate.mjs';
import { tableWorkbook } from '../public/shared/table-workbook.mjs';
const root=fileURLToPath(new URL('../',import.meta.url)),out=path.join(root,'test-results','annotation');await mkdir(out,{recursive:true});
const full=process.argv.includes('--full-db'),channel=process.env.BROWSER_CHANNEL||'chrome';
const demo=JSON.parse(await readFile(path.join(root,'public/examples/expected.json'),'utf8'));
const prefix='/nap-annotation-test',moduleRequests=new Map();
const server=createServer();await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const base=`http://127.0.0.1:${server.address().port}${prefix}`;
let injectedClient;
const serve=server.listeners('request')[0];server.removeListener('request',serve);
server.on('request',(req,res)=>{
  // Match GitHub Pages: a project subpath and service-worker isolation rather
  // than server COOP/COEP headers. The real-data crash occurred on this path.
  if(!req.url.startsWith(prefix+'/')) {res.writeHead(404).end();return;}
  req.url=req.url.slice(prefix.length);
  const writeHead=res.writeHead;
  res.writeHead=function(status,headers){const filtered={...headers};for(const key of Object.keys(filtered))if(/^cross-origin-/i.test(key))delete filtered[key];return writeHead.call(this,status,filtered);};
  if(/^\/shared\/wasm\/(blastn|makeblastdb)\.wasm$/.test(req.url))moduleRequests.set(req.url,(moduleRequests.get(req.url)||0)+1);
  const body=injectedClient&&req.url==='/get-consensus/tool-client.mjs'?injectedClient:null;
  if(body) {
    res.writeHead(200,{'Content-Type':'text/javascript','Cache-Control':'no-cache','Cross-Origin-Opener-Policy':'same-origin','Cross-Origin-Embedder-Policy':'require-corp','Cross-Origin-Resource-Policy':'same-origin'});res.end(body);
  } else serve(req,res);
});
let browser;
try {
  async function readManifest(file) {
    try { return JSON.parse(await readFile(path.join(root,file),'utf8')); }
    catch (error) { if(error.code!=='ENOENT') throw error; }
  }
  const defaultDb=(await readManifest('data/annotation/manifest.json')) ?? (await readManifest('docs/annotation/database/manifest.json'));
  if(defaultDb) {
    const dbUrl=`${base}/annotation/database/`;
    const manifestResponse=await fetch(dbUrl+'manifest.json');
    assert.equal(manifestResponse.status,200);
    assert.deepEqual(await manifestResponse.json(),defaultDb);
    for(const spec of [defaultDb.taxonomy,...defaultDb.shards[0].files]) {
      const response=await fetch(new URL(spec.url,dbUrl),{method:'HEAD'});
      assert.equal(response.status,200,`${spec.name} is served alongside the default DB manifest`);
    }
    console.log('PASS default reference DB serves its manifest, taxonomy mapping and first BLAST volume');
  }
  browser=await chromium.launch({channel,headless:true});
  const page=await browser.newPage({viewport:{width:1440,height:1000}}),errors=[];
  page.setDefaultTimeout(600000);page.on('pageerror',error=>errors.push(error.message));
  await page.goto(base+'/');await page.waitForFunction(()=>window.nap?.state.annotation && window.nap.state.consensus && window.nap.state.names);
  assert.equal(await page.evaluate(()=>crossOriginIsolated),true,'Service worker isolates headerless project hosting');
  const consensus=page.frame({name:'consensus-frame'}),annotation=page.frame({name:'annotation-frame'}),names=page.frame({name:'names-frame'});
  const finished=async()=>{await annotation.waitForFunction(()=>!window.napAnnotation.state.busy,null,{timeout:120000});assert.ok(await annotation.evaluate(()=>window.napAnnotation.result),await annotation.locator('#status').textContent());};
  const parseWorkbookRows=sheet=>page.evaluate(xml=>{
    const worksheet=new DOMParser().parseFromString(xml,'application/xml');
    return [...worksheet.getElementsByTagName('row')].map(row=>[...row.getElementsByTagName('c')].map(cell=>({
      value:cell.textContent,
      type:cell.getAttribute('t'),
    })));
  },sheet);
  const parseTsv=text=>text.replace(/^\uFEFF/,'').replace(/\r?\n$/,'').split(/\r?\n/).map(row=>row.split('\t'));
  const nameFields=['ja.name','ja.rank','ja.scientific_name','ja.source','ja.status','group'];
  const taxonomyColumns=(headers,fields)=>headers.flatMap(header=>header==='lca' || header==='top.taxpath'
    ? [header,...fields.map(field=>`${header}.${field}`)] : [header]);
  assert.ok(consensus && annotation && names);assert.equal(await page.getByRole('tab').count(),4);
  assert.equal(await page.locator('#transfer-annotation').isDisabled(),true);
  assert.equal(await names.locator('#names-demo').isEnabled({timeout:10000}),true,'Sample input is available before running earlier stages');
  const autoBudget=await annotation.evaluate(()=>Number.isFinite(navigator.deviceMemory)&&navigator.deviceMemory>0?Math.max(1,Math.floor(navigator.deviceMemory*(navigator.deviceMemory<=2?256:512))):4096);
  const autoParallel=await annotation.evaluate(()=>Number.isFinite(navigator.hardwareConcurrency)&&navigator.hardwareConcurrency>0?Math.max(1,Math.floor(navigator.hardwareConcurrency)):2);
  assert.equal(await annotation.locator('#memory-mode').inputValue(),'auto');
  assert.equal(Number(await annotation.locator('#memory-budget').inputValue()),autoBudget);
  assert.equal(await annotation.locator('#memory-budget').evaluate(element=>element.readOnly),true);
  await page.getByRole('tab',{name:/rRNA annotation/}).click();
  assert.equal(await annotation.locator('#parallel-mode').inputValue(),'auto');
  assert.equal(Number(await annotation.locator('#parallel-queries').inputValue()),autoParallel);
  assert.equal(await annotation.locator('#parallel-queries').evaluate(element=>element.readOnly),true);
  await annotation.locator('#parallel-mode').selectOption('manual');
  await annotation.locator('#parallel-queries').fill('2');
  await annotation.locator('#parallel-mode').selectOption('auto');
  assert.equal(Number(await annotation.locator('#parallel-queries').inputValue()),autoParallel);
  await annotation.locator('#parallel-mode').selectOption('manual');
  assert.equal(await annotation.locator('#parallel-queries').inputValue(),'2');
  await annotation.locator('#parallel-mode').selectOption('auto');
  await annotation.locator('#memory-mode').selectOption('manual');
  await annotation.locator('#memory-budget').fill('256');
  await annotation.locator('#memory-mode').selectOption('auto');
  assert.equal(Number(await annotation.locator('#memory-budget').inputValue()),autoBudget);
  await annotation.locator('#memory-mode').selectOption('manual');
  assert.equal(await annotation.locator('#memory-budget').inputValue(),'256','Manual value survives automatic mode');
  await annotation.locator('#memory-mode').selectOption('auto');
  await page.getByRole('tab',{name:/get-consensus/}).click();
  await consensus.evaluate(samples=>window.napConsensus.setFiles(samples.map((sample,index)=>new File([Array.from({length:6},(_,read)=>`@test_${index}_${read}\n${sample.sequence}\n+\n${'I'.repeat(sample.sequence.length)}\n`).join('')],`sample_${index}.fq`))),demo.samples);
  await consensus.locator('#start').click();await consensus.waitForFunction(()=>!window.napConsensus.busy && window.napConsensus.result);
  const original=await consensus.evaluate(()=>window.napConsensus.result.files.get('all.cnt.seq.qual.clust.txt').text());
  const consensusWorkbookName='all.cnt.seq.qual.clust.xlsx';
  const consensusWorkbook=await consensus.evaluate(async name=>[...new Uint8Array(await window.napConsensus.result.files.get(name).arrayBuffer())],consensusWorkbookName);
  assert.equal(await consensus.locator('#open-annotation').isDisabled(),false);
  await consensus.locator('#open-annotation').click();
  assert.equal(await page.getByRole('tab',{name:/rRNA annotation/}).getAttribute('aria-selected'),'true');
  assert.equal(await annotation.evaluate(()=>window.napAnnotation.result),null);
  assert.match(await annotation.locator('#input-summary').textContent(),/get-consensusから受け取り/);
  const ref=`>A\n${demo.samples[0].sequence}\n>A_tie\n${demo.samples[0].sequence}\n>B\n${demo.samples[1].sequence}\n`;
  const salamanders='Eukaryota;Metazoa;Chordata;Amphibia;Caudata;Hynobiidae;Hynobius';
  const honeybee='Eukaryota;Metazoa;Arthropoda;Insecta;Hymenoptera;Apidae;Apis;Apis mellifera';
  const expectedLcas=[salamanders,honeybee].sort();
  const taxonomy=`A\t${salamanders};Hynobius akiensis\nA_tie\t${salamanders};Hynobius abei\nB\t${honeybee}\n`;
  await annotation.locator('#reference-mode').selectOption('fasta');
  await annotation.locator('#reference-file').setInputFiles({name:'reference.fa',mimeType:'text/plain',buffer:Buffer.from(ref)});
  await annotation.locator('#taxonomy-file').setInputFiles({name:'reference.path',mimeType:'text/plain',buffer:Buffer.from(taxonomy)});
  await annotation.locator('#options details summary').click();await annotation.locator('input[name=shardBases]').fill('400');
  await annotation.locator('input[name=batchSize]').fill('1');
  const modulesBefore=new Map(moduleRequests);
  await annotation.locator('#start').click();await finished();
  const result=await annotation.evaluate(async()=>({manifest:window.napAnnotation.result.manifest,rows:window.napAnnotation.result.rows,input:await window.napAnnotation.result.files.get('all.cnt.seq.qual.txt').text()}));
  assert.equal(result.input,original,'Handoff retains complete seq/qual/count input bytes');
  assert.equal(result.manifest.execution.referenceVolumes,3);assert.equal(result.manifest.nap.stage,'get-consensus');
  assert.equal(result.manifest.summary.annotated,2);
  for(const tool of ['blastn','makeblastdb']) {
    const url=`/shared/wasm/${tool}.wasm`;
    assert.equal((moduleRequests.get(url)||0)-(modulesBefore.get(url)||0),1,`${tool} is loaded once across DB volumes and independent native jobs`);
  }
  assert.deepEqual(result.rows.map(row=>row.annotation.lca).sort(),expectedLcas);
  assert.deepEqual(result.rows.map(row=>row.counts).sort((a,b)=>a[0]-b[0]),[[0,6],[6,0]]);
  const tied=result.rows.find(row=>row.annotation.lca===salamanders).annotation.japaneseNames;
  assert.equal(tied.lca.japaneseName,'サンショウウオ属');
  assert.equal(tied.lca.rank,'genus');
  assert.equal(tied.topTaxpath.rank,'species');
  assert.deepEqual(result.rows.find(row=>row.annotation.lca===salamanders).annotation.groups,{lca:'両生類',topTaxpath:'両生類'});
  assert.deepEqual(result.rows.find(row=>row.annotation.lca===honeybee).annotation.groups,{lca:'昆虫',topTaxpath:'昆虫'});
  assert.equal(await annotation.getByRole('heading',{name:'配列別の分類',exact:true}).count(),0);
  assert.equal(await annotation.locator('#annotation-results, #open-names').count(),0);
  assert.equal(await annotation.locator('#species-results').getByRole('columnheader',{name:'LCAの大分類',exact:true}).count(),1);
  assert.match(await annotation.locator('#species-results').textContent(),/セイヨウミツバチ（種）/);
  assert.equal(await annotation.locator('#progress').evaluate(element=>element.value),1);
  console.log('PASS actual get-consensus WASM -> exact seq.qual.txt handoff -> sharded BLAST WASM -> global LCA and sample counts');
  console.log('PASS headerless project hosting and one WASM module load per tool across native jobs');
  console.log('Parallel execution:',JSON.stringify(result.manifest.execution.concurrency));
  assert.equal(result.manifest.execution.concurrency.peak,2);
  assert.equal(result.manifest.execution.concurrency.sharedReference,true);
  assert.equal(result.manifest.execution.concurrency.memoryMode,'auto');
  assert.equal(result.manifest.execution.concurrency.parallelMode,'auto');
  assert.equal(result.manifest.execution.concurrency.requested,autoParallel);
  assert.equal(result.manifest.execution.concurrency.memoryBudgetMB,autoBudget,'UI and pipeline worker resolve the same RAM budget');
  const comparable=()=>annotation.evaluate(async()=>Object.fromEntries(await Promise.all(['blast.tsv','blast.filtered.tsv','internalcontrol.blast.tsv','all.cnt.seq.qual.tax.txt','all.cnt.seq.qual.tax.sp.txt'].map(async name=>[name,await window.napAnnotation.result.files.get(name).text()]))));
  const parallelFiles=await comparable();
  console.log('PASS reading parallel result blobs');
  await annotation.locator('#parallel-mode').selectOption('manual');
  await annotation.locator('input[name=parallelQueries]').fill('1');
  await annotation.locator('#start').click();await finished();
  assert.deepEqual(await comparable(),parallelFiles,'Actual sequential and parallel BLAST outputs/classifications/counts are identical');
  console.log('PASS actual sequential/parallel result equality');
  await annotation.locator('#parallel-mode').selectOption('auto');
  const toolClient=await readFile(path.join(root,'public/get-consensus/tool-client.mjs'),'utf8');
  const injected=toolClient.replace("if (signal?.aborted)","if (tool === 'blastn' && !globalThis.annotationTestMemoryFailure) { globalThis.annotationTestMemoryFailure = true; return Promise.reject(Object.assign(new Error('WebAssembly.Memory(): could not allocate memory'), { code: 'WASM_MEMORY' })); }\n    if (signal?.aborted)");
  injectedClient=injected;
  await annotation.locator('#start').click();await finished();
  assert.deepEqual(await comparable(),parallelFiles,'Simulated allocation failure retries produce identical real WASM classifications/counts');
  const recovered = await annotation.evaluate(()=>window.napAnnotation.result.manifest.execution.concurrency);
  assert.equal(recovered.memoryRetries,1);
  assert.deepEqual(recovered.reference,{initialLimit:2,finalLimit:1,memoryRetries:1});
  assert.deepEqual(recovered.control,{initialLimit:2,finalLimit:2,memoryRetries:0});
  assert.equal(recovered.finalLimit,2);
  injectedClient=undefined;
  console.log('PASS concurrent native BLAST with shared immutable DB, sequential result equality and memory-failure reduction/retry');
  assert.match(await annotation.locator('#table-file').getAttribute('accept'),/\.xlsx/i);
  await annotation.locator('#table-file').setInputFiles({name:consensusWorkbookName,mimeType:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',buffer:Buffer.from(consensusWorkbook)});
  await annotation.locator('#start').click();await finished();
  assert.deepEqual(await comparable(),parallelFiles,'Uploaded get-consensus Excel workbook produces identical outputs to the TXT handoff');
  const workbookInput=await annotation.evaluate(()=>window.napAnnotation.result.manifest.input.name);
  assert.equal(workbookInput,consensusWorkbookName);
  console.log('PASS uploaded get-consensus XLSX matches TXT handoff classifications, counts and BLAST outputs');
  const event=page.waitForEvent('download');await annotation.locator('#zip').click();await (await event).saveAs(path.join(out,'annotation-results.zip'));
  const archive=unzipSync(await readFile(path.join(out,'annotation-results.zip')));
  assert.equal(strFromU8(archive['all.cnt.seq.qual.txt']),original);
  assert.ok(archive['all.cnt.seq.qual.tax.txt']);assert.ok(archive['all.cnt.seq.qual.tax.sp.txt']);assert.ok(archive['all.cnt.seq.qual.tax.sp.xlsx']);
  const namedTsv=strFromU8(archive['annotations.ja.tsv']);
  for(const name of ['all.cnt.seq.qual.tax.txt','annotations.tsv','annotations.ja.tsv']) {
    assert.equal(parseTsv(strFromU8(archive[name])).length,result.rows.length+1,`${name} includes all individual sequences`);
  }
  assert.match(namedTsv,/\tlca\.group\ttop\.taxpath\.group\t/);
  assert.match(namedTsv,/\t両生類\t両生類\tサンショウウオ属/);
  assert.match(namedTsv,/サンショウウオ属\tgenus\tHynobius/);
  assert.match(namedTsv,/セイヨウミツバチ\tspecies\tApis mellifera\tCatalogue of Life XR/);
  const xlsx=unzipSync(archive['all.cnt.seq.qual.tax.sp.xlsx']);
  const sheet=strFromU8(xlsx['xl/worksheets/sheet1.xml']);
  const groupedName='all.cnt.seq.qual.tax.sp.txt',groupedText=strFromU8(archive[groupedName]);
  const originalGroup=parseTsv(groupedText);
  const [annotationHeader,...annotationRows]=await parseWorkbookRows(sheet);
  assert.deepEqual(annotationHeader.map(cell=>cell.value),taxonomyColumns(originalGroup[0],nameFields),'Step 3 uses the same Excel taxonomy column layout as Step 4');
  const annotationColumn=key=>annotationHeader.findIndex(cell=>cell.value===key);
  const beeRow=annotationRows.find(row=>row[annotationColumn('lca')].value===honeybee);
  assert.equal(beeRow[annotationColumn('lca.ja.name')].value,'セイヨウミツバチ');
  assert.equal(beeRow[annotationColumn('lca.group')].value,'昆虫');

  await page.locator('#tab-names').click();
  assert.equal(await page.locator('#tab-names').getAttribute('aria-selected'),'true');
  assert.equal(new URL(page.url()).hash,'#names');
  assert.equal(await names.locator('#start').isDisabled(),true);
  await page.locator('#transfer-annotation').click();
  assert.equal(await names.locator('#start').isEnabled(),true);
  assert.equal(await names.locator('#names-result').isVisible(),false,'Handoff waits for the user to start enrichment');
  await names.locator('#start').click();
  await names.locator('#names-result').waitFor({state:'visible',timeout:30000});
  assert.match(await names.locator('#preview tbody').textContent(),/サンショウウオ属.*両生類/s);
  assert.match(await names.locator('#preview tbody').textContent(),/セイヨウミツバチ.*昆虫/s);

  const downloadFile=async (control, filename)=>{
    const [download]=await Promise.all([
      page.waitForEvent('download',{timeout:30000}),
      names.locator(control).click(),
    ]);
    assert.equal(download.suggestedFilename(),filename);
    const target=path.join(out,filename);
    await download.saveAs(target);
    return readFile(target);
  };
  const downloadWorkbookRows=async filename=>{
    const files=unzipSync(await downloadFile('#save-xlsx',filename));
    return parseWorkbookRows(strFromU8(files['xl/worksheets/sheet1.xml']));
  };
  const namedGroup=parseTsv(strFromU8(await downloadFile('#save-tsv','all.cnt.seq.qual.tax.sp.ja.tsv')));
  assert.deepEqual(namedGroup.map(row=>row.slice(0,originalGroup[0].length)),originalGroup,'Step 4 preserves every column and value from the original grouped TSV');
  assert.deepEqual(namedGroup[0].slice(originalGroup[0].length),['lca','top.taxpath'].flatMap(prefix=>nameFields.map(field=>`${prefix}.${field}`)),'TSV appends the enrichment columns in the existing order');
  const workbookRows=await downloadWorkbookRows('all.cnt.seq.qual.tax.sp.ja.xlsx');
  assert.equal(workbookRows.length,namedGroup.length);
  const [workbookHeader,...workbookData]=workbookRows;
  const workbookColumns=workbookHeader.map(cell=>cell.value);
  assert.deepEqual(workbookColumns,taxonomyColumns(originalGroup[0],nameFields),'Step 4 places each enrichment block immediately after its taxonomy column');
  const column=key=>namedGroup[0].indexOf(key);
  const numericColumns=new Set(['align.len','identity',...originalGroup[0].slice(7)]);
  for(const [index, cells] of workbookData.entries()) {
    const values=namedGroup[index+1];
    assert.equal(cells.length,values.length);
    for(const [position,cell] of cells.entries()) {
      const header=workbookColumns[position],value=values[column(header)];
      if(numericColumns.has(header)) {
        assert.ok(cell.type===null || cell.type==='n',`${header} is a numeric Excel cell`);
        assert.equal(Number(cell.value),Number(value));
      } else assert.equal(cell.value,value);
    }
    const expected=result.rows.find(row=>row.annotation.lca===values[column('lca')]).annotation;
    for(const [prefix,key] of [['lca','lca'],['top.taxpath','topTaxpath']]) {
      assert.equal(values[column(`${prefix}.group`)],expected.groups[key]);
      for(const [field,property] of [['name','japaneseName'],['rank','rank'],['scientific_name','scientificName'],['source','source'],['status','status']]) {
        assert.equal(values[column(`${prefix}.ja.${field}`)],expected.japaneseNames[key][property]);
      }
    }
  }
  await names.locator('#classification-file').setInputFiles({name:'previous-result.tsv',mimeType:'text/tab-separated-values',buffer:Buffer.from(groupedText)});
  assert.equal(await names.locator('#names-result').isVisible(),false);
  await names.locator('#start').click();
  await names.locator('#names-result').waitFor({state:'visible',timeout:30000});
  assert.deepEqual(parseTsv(strFromU8(await downloadFile('#save-tsv','previous-result.ja.tsv'))),namedGroup);

  const classificationFile=names.locator('#classification-file');
  const excelMimeType='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  assert.match(await classificationFile.getAttribute('accept'),/\.xlsx/i);
  await classificationFile.setInputFiles({name:'unclassified.xlsx',mimeType:excelMimeType,buffer:Buffer.from(consensusWorkbook)});
  await names.locator('#start').click();
  await names.locator('#status.error').waitFor({state:'visible',timeout:30000});
  assert.match(await names.locator('#status').textContent(),/分類列|分類パス|lca/i,'Excel without taxonomy columns should show an input error');
  assert.equal(await names.locator('#names-result').isVisible(),false);

  const groupedWorkbookName='all.cnt.seq.qual.tax.sp.xlsx';
  await classificationFile.setInputFiles({name:groupedWorkbookName,mimeType:excelMimeType,buffer:Buffer.from(archive[groupedWorkbookName])});
  assert.equal(await names.locator('#names-result').isVisible(),false,'Workbook upload waits for the user to start enrichment');
  await names.locator('#start').click();
  await names.locator('#names-result').waitFor({state:'visible',timeout:30000});
  const normalizeNumbers=([headers,...rows])=>[headers,...rows.map(row=>row.map((value,index)=>
    value!=='' && numericColumns.has(headers[index]) ? Number(value) : value))];
  const namedFromXlsx=parseTsv(strFromU8(await downloadFile('#save-tsv','all.cnt.seq.qual.tax.sp.ja.tsv')));
  assert.deepEqual(normalizeNumbers(namedFromXlsx),normalizeNumbers(namedGroup),'Native Stage 3 Excel input yields the same columns and values as grouped TSV');
  assert.deepEqual(await downloadWorkbookRows('all.cnt.seq.qual.tax.sp.ja.xlsx'),workbookRows,'Excel values and numeric cell types also match the TSV input route');
  console.log('PASS Stage 4 rejects an unclassified workbook and accepts native Stage 3 XLSX with the same enrichment as grouped TSV');

  const human='Eukaryota;Metazoa;Chordata;Mammalia;Primates;Hominidae;Homo;Homo sapiens';
  const staleHeaders=['id','lca','lca.ja.name','sample_A','top.taxpath','top.taxpath.group','lca.group','top.taxpath.ja.name','note'];
  const {blob:staleWorkbook}=await tableWorkbook(staleHeaders,[
    ['0012',human,'古いLCA和名',149.75,honeybee,'古い最上位大分類','古いLCA大分類','古い最上位和名','残す'],
  ],{sheetName:'既存の和名',rowCount:1,overflowLocation:'元の表'});
  await classificationFile.setInputFiles({name:'previous-enrichment.xlsx',mimeType:excelMimeType,buffer:Buffer.from(await staleWorkbook.arrayBuffer())});
  await names.locator('#start').click();
  await names.locator('#names-result').waitFor({state:'visible',timeout:30000});
  const [updatedHeaders,updatedRow]=parseTsv(strFromU8(await downloadFile('#save-tsv','previous-enrichment.ja.tsv')));
  const enrichmentHeaders=['lca','top.taxpath'].flatMap(prefix=>nameFields.map(field=>`${prefix}.${field}`));
  const expectedHeaders=[...new Set([...staleHeaders,...enrichmentHeaders])];
  assert.deepEqual([...updatedHeaders].sort(),expectedHeaders.sort(),'Existing enrichment headings are replaced without duplicate columns');
  for(const [header,expected] of Object.entries({
    id:'0012',lca:human,'top.taxpath':honeybee,sample_A:'149.75',note:'残す',
    'lca.ja.name':'ヒト','lca.group':'哺乳類','top.taxpath.ja.name':'セイヨウミツバチ','top.taxpath.group':'昆虫',
  })) assert.equal(updatedRow[updatedHeaders.indexOf(header)],expected,header);
  console.log('PASS Stage 4 replaces stale Japanese names and groups in XLSX while preserving taxonomy paths and sample counts');

  await page.setViewportSize({width:390,height:844});
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  assert.equal(await names.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await names.locator('#names-demo').click({timeout:10000});
  await names.waitForFunction(()=>!window.napNames.state.busy && window.napNames.state.input?.name==='sample-nt.tsv',null,{timeout:10000});
  assert.equal(await names.locator('#start').isEnabled(),true);
  assert.equal(await names.locator('#names-result').isVisible(),false,'Loading sample input waits for the user to start enrichment');
  await names.locator('#start').click();
  await names.locator('#names-result').waitFor({state:'visible',timeout:30000});
  const [sampleHeader,...sampleRows]=await downloadWorkbookRows('sample-nt.ja.xlsx');
  const sampleColumn=key=>sampleHeader.findIndex(cell=>cell.value===key);
  assert.equal(sampleRows.length,6);
  assert.deepEqual(sampleHeader.map(cell=>cell.value),taxonomyColumns([
    'id','seq','qual','lca','top.taxpath','nt.identity','nt.coverage','sample_A','sample_B','sample_C',
  ],nameFields));
  assert.equal(sampleRows[0][0].value,'demo_01');
  const metrics=['nt.identity','nt.coverage'].map(sampleColumn);
  assert.deepEqual(metrics.map(index=>sampleRows[0][index]),[{value:'100',type:null},{value:'100',type:null}]);
  assert.deepEqual(sampleRows[0][sampleColumn('sample_C')],{value:'149',type:null});
  assert.deepEqual(sampleRows[3][sampleColumn('sample_C')],{value:'690.999',type:null});
  const sampleLabels=['lca.ja.name','top.taxpath.ja.name','lca.group'].map(sampleColumn);
  assert.deepEqual(sampleRows.map(cells=>sampleLabels.map(index=>cells[index].value)),[
    ['チチブ','チチブ','魚類'],['ヒト','ヒト','哺乳類'],['ホタルイカ','ホタルイカ','頭足類'],
    ['コイ目','コイ','魚類'],['','','細菌'],['','',''],
  ]);
  assert.equal(sampleRows[3][sampleColumn('lca.ja.rank')].value,'order');
  console.log('PASS Step 4 sample is available on mobile, waits for enrichment and exports six NT rows including numeric counts and Japanese taxonomy labels');
  await page.setViewportSize({width:1440,height:1000});
  await page.locator('#transfer-annotation').click();
  assert.equal(await names.locator('#start').isEnabled(),true);
  assert.equal(await names.locator('#names-result').isVisible(),false);
  assert.equal(await annotation.evaluate(async name=>window.napAnnotation.result.files.get(name).text(),groupedName),groupedText);
  await page.locator('#tab-annotation').click();
  console.log('PASS Stage 4 handoff and saved upload preserve grouped columns/counts, independent names and groups, and numeric XLSX exports');

  const saved=path.join(out,'annotation-results.html');await writeFile(saved,archive['annotation-results.html']);
  const offline=await browser.newContext();await offline.setOffline(true);const savedPage=await offline.newPage(),network=[];
  savedPage.on('request',request=>{if(/^https?:/.test(request.url()))network.push(request.url());});
  await savedPage.goto(pathToFileURL(saved).href);
  assert.equal(await savedPage.getByRole('heading',{name:'配列別の分類',exact:true}).count(),0);
  assert.equal(await savedPage.locator('#species-results tbody tr').count(),2);
  assert.match(await savedPage.locator('#species-results').textContent(),/サンショウウオ属（属）/);
  assert.match(await savedPage.locator('#species-results').textContent(),/両生類/);
  const links=await savedPage.locator('a[download]').evaluateAll(elements=>elements.map(element=>decodeURIComponent(element.getAttribute('href').slice(2))));
  assert.ok(links.includes('annotations.ja.tsv'));
  assert.ok(links.every(link=>Object.hasOwn(archive,link)));assert.deepEqual(network,[]);await offline.close();
  await page.screenshot({path:path.join(out,'annotation-desktop.png'),fullPage:true});
  await page.setViewportSize({width:390,height:844});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  assert.equal(await annotation.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await page.screenshot({path:path.join(out,'annotation-mobile.png'),fullPage:true});await page.setViewportSize({width:1440,height:1000});
  await annotation.locator('#start').click();await annotation.waitForFunction(()=>window.napAnnotation.state.busy);
  assert.equal(await annotation.locator('#memory-mode').isDisabled(),true);
  assert.equal(await annotation.locator('#parallel-mode').isDisabled(),true);
  assert.equal(await page.locator('#transfer-consensus').isDisabled(),true);
  const overwrite=await annotation.evaluate(()=>{try {window.napAnnotation.setTable(new File([''],'empty.txt'));return false;}catch(error){return /解析中/.test(error.message);}});assert.equal(overwrite,true);
  await annotation.locator('#cancel').click();await annotation.waitForFunction(()=>!window.napAnnotation.state.busy);
  assert.match(await annotation.locator('#status').textContent(),/中止/);
  const cdp=await browser.newBrowserCDPSession();let activeWorkers;
  // Check real browser targets rather than counting terminate() calls. Workers
  // close themselves after successful jobs; cancellation also disposes children.
  const deadline=Date.now()+10000;
  do {
    const targets=await cdp.send('Target.getTargets');
    activeWorkers=targets.targetInfos.filter(target=>target.type==='worker');
    if(!activeWorkers.length)break;
    await new Promise(resolve=>setTimeout(resolve,100));
  } while(Date.now()<deadline);
  assert.deepEqual(activeWorkers,[],'Cancellation terminates analysis and native tool workers');await cdp.detach();
  console.log('PASS grouped annotation view and offline HTML, individual sequence downloads, mobile layout and cancel worker cleanup');
  const folder=path.join(out,'reference-folder');await mkdir(folder,{recursive:true});
  const generated=await annotation.evaluate(async text=>{
    const {ConsensusTools}=await import('../get-consensus/tool-client.mjs');
    const result=await new ConsensusTools().run('makeblastdb',['-in','reference.fa','-out','reference','-dbtype','nucl','-blastdb_version','4'],{files:{'reference.fa':text},outputs:['reference.nhr','reference.nin','reference.nsq']});
    if(result.exitCode!==0)throw Error(result.stderr);
    return Object.entries(result.files).map(([name,bytes])=>({name,bytes:[...bytes]}));
  },ref);
  const spec=(name,bytes)=>({name,url:name,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')});
  const specs=[];for(const file of generated){const bytes=Buffer.from(file.bytes);await writeFile(path.join(folder,file.name),bytes);specs.push(spec(file.name,bytes));}
  const taxBytes=Buffer.from(taxonomy);await writeFile(path.join(folder,'taxonomy.path'),taxBytes);
  await writeFile(path.join(folder,'manifest.json'),JSON.stringify({format:'nap-blast-v4-shards-1',database:'generated-demo',totalBases:1200,sequences:3,taxonomy:spec('taxonomy.path',taxBytes),shards:[{name:'reference',files:specs}]}));
  await annotation.locator('#reference-mode').selectOption('folder');await annotation.locator('#db-folder').setInputFiles(folder);
  await annotation.locator('#start').click();await annotation.waitForFunction(()=>!window.napAnnotation.state.busy && window.napAnnotation.result);
  assert.deepEqual(await annotation.evaluate(()=>window.napAnnotation.result.rows.map(row=>row.annotation.lca).sort()),expectedLcas);
  assert.equal(await annotation.evaluate(()=>window.napAnnotation.result.manifest.reference.mode),'folder');
  console.log('PASS browser-selected reference DB folder, SHA-256 checks and same taxonomy/count results');
  if(full) {
    await annotation.locator('#table-file').setInputFiles(path.join(root,'test-results/annotation-native/input.txt'));
    await annotation.locator('#reference-mode').selectOption('local');
    await annotation.locator('#start').click();
    const started=Date.now();let last='';
    while(await annotation.evaluate(()=>window.napAnnotation.state.busy)) {
      const status=await annotation.locator('#progress-detail').textContent();
      if(status!==last){console.log(status);last=status;}
      if(Date.now()-started>600000)throw Error('Full annotation timed out');
      await new Promise(resolve=>setTimeout(resolve,2000));
    }
    const final=await annotation.evaluate(async()=>window.napAnnotation.result?{manifest:window.napAnnotation.result.manifest,tax:await window.napAnnotation.result.files.get('all.cnt.seq.qual.tax.txt').text(),species:await window.napAnnotation.result.files.get('all.cnt.seq.qual.tax.sp.txt').text()}:null);
    assert.ok(final,await annotation.locator('#status').textContent());
    assert.equal(final.manifest.reference.totalBases,4479942144);assert.equal(final.manifest.reference.sequences,1599178);
    assert.equal(final.manifest.execution.referenceVolumes,36);
    const expected=await readFile(path.join(root,'test-results/annotation-native/all.cnt.seq.qual.tax.txt'),'utf8');
    const expectedSpecies=await readFile(path.join(root,'test-results/annotation-native/all.cnt.seq.qual.tax.sp.txt'),'utf8');
    await writeFile(path.join(out,'full-db.tax.txt'),final.tax);await writeFile(path.join(out,'full-db.tax.sp.txt'),final.species);
    assert.equal(final.tax,expected,'Full browser DB LCA/control/table matches original native script commands');
    assert.equal(final.species,expectedSpecies,'Grouped taxonomy sample counts match native output');
    await writeFile(path.join(out,'full-db.report.json'),JSON.stringify(final.manifest,null,2));
    console.log('PASS full container reference: 1,599,178 sequences / 4,479,942,144 bases / 36 volumes, taxonomy/control/No Hit/grouped counts exactly equal native scripts');
  }
  assert.deepEqual(errors,[]);
} finally {server.closeAllConnections();await browser?.close();await new Promise(resolve=>server.close(resolve));}
