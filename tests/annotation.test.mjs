import test from 'node:test';
import assert from 'node:assert/strict';
import { defaults, validateOptions, parseTable, parseBlast, HitPool, filterHits, lowestCommonAncestor, annotate, taxTable } from '../public/annotation/app/core.mjs';
import { readAnnotationTable } from '../public/annotation/app/input-table.mjs';
import { inspectFasta, fastaShards, readTaxonomy } from '../public/annotation/app/reference.mjs';
import { annotationResultPage } from '../public/annotation/app/result-page.mjs';
import { workbook } from '../public/get-consensus/app/workbook.mjs';
import { strToU8, zipSync } from '../public/get-consensus/vendor/fflate.mjs';
const blob = text => new Blob([text]);
const row = (id, counts) => ({ id,seq:'ACGT'.repeat(50),qual:'I'.repeat(200),counts,total:counts.reduce((a,b)=>a+b,0) });
const hit = (query, subject, bit=400, identity=100, length=200, start=1, end=200) => parseBlast(`${query}\t${subject}\t${identity}\t${length}\t0\t0\t${start}\t${end}\t1\t${length}\t1e-90\t${bit}\n`)[0];

function workbookFile({ sequence = 'ACGT', includeCount = true } = {}) {
  const spreadsheet = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const relationships = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const packageNamespace = 'http://schemas.openxmlformats.org/package/2006/relationships';
  const parts = {
    '[Content_Types].xml': `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/notes.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/counts.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/></Types>`,
    '_rels/.rels': `<Relationships xmlns="${packageNamespace}"><Relationship Id="rId1" Type="${relationships}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `<workbook xmlns="${spreadsheet}" xmlns:r="${relationships}"><sheets><sheet name="説明" sheetId="1" r:id="rId1"/><sheet name="集計" sheetId="2" r:id="rId2"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="${packageNamespace}"><Relationship Id="rId1" Type="${relationships}/worksheet" Target="worksheets/notes.xml"/><Relationship Id="rId2" Type="${relationships}/worksheet" Target="worksheets/counts.xml"/><Relationship Id="rId3" Type="${relationships}/sharedStrings" Target="sharedStrings.xml"/></Relationships>`,
    'xl/worksheets/notes.xml': `<worksheet xmlns="${spreadsheet}"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>説明</t></is></c></row></sheetData></worksheet>`,
    'xl/worksheets/counts.xml': `<worksheet xmlns="${spreadsheet}"><sheetData>` +
      `<row r="1">${Array.from('ABCDE',(column,index)=>`<c r="${column}1" t="s"><v>${index}</v></c>`).join('')}</row>` +
      `<row r="2"><c r="A2" t="s"><v>5</v></c><c r="B2" t="s"><v>6</v></c><c r="C2" t="s"><v>7</v></c>${includeCount ? '<c r="D2"><v>0.75</v></c>' : ''}<c r="E2"><f>1.25*2</f><v>2.5</v></c></row></sheetData></worksheet>`,
    'xl/sharedStrings.xml': `<sst xmlns="${spreadsheet}" count="8" uniqueCount="8"><si><t>id</t></si><si><t>seq</t></si><si><t>qual</t></si><si><r><t>試料</t></r><r><t>&amp;甲</t></r></si><si><t>B</t></si><si><t>0001</t></si><si><t>${sequence}</t></si><si><t>I&amp;!&lt;</t></si></sst>`,
  };
  return new File([zipSync(Object.fromEntries(Object.entries(parts).map(([name,xml])=>[name,strToU8(xml)])))],'集計.XLSX');
}

test('annotation reads exact consensus table schema and preserves fractional sample counts and sequences', () => {
  const text = 'id\tseq\tqual\tA\tB\nq\tACGT\tI!I!\t0.5\t2\n';
  const table = parseTable(text);
  assert.deepEqual(table.names,['A','B']);assert.deepEqual(table.rows[0].counts,[.5,2]);assert.equal(table.rows[0].qual,'I!I!');
  for (const bad of [text.replace('id\tseq','name\tseq'),text.replace('0.5',''),text.replace('0.5','-1'),text.replace('I!I!','II'),text.replace('A\tB','A\tA'),text+text.split('\n')[1]+'\n']) assert.throws(()=>parseTable(bad));
});
test('annotation workbook uses the matching sheet, shared strings and cached fractional counts', async () => {
  const sourceText = 'id\tseq\tqual\t試料&甲\tB\n0001\tACGT\tI&!<\t0.75\t2.5\n';
  assert.deepEqual(await readAnnotationTable(workbookFile()),{sourceText,table:parseTable(sourceText),sheetName:'集計'});
  const originalText = sourceText.replaceAll('\n','\r\n');
  assert.deepEqual(await readAnnotationTable(new File([originalText],'counts.txt')),{sourceText:originalText,table:parseTable(sourceText)});
});
test('annotation rejects missing workbook counts, unreadable files and the truncated-sequence placeholder', async () => {
  await assert.rejects(readAnnotationTable(workbookFile({includeCount:false})),/カウント/);
  await assert.rejects(readAnnotationTable(new File(['broken'],'counts.xlsx')),/XLSX/i);
  await assert.rejects(readAnnotationTable(workbookFile({sequence:'[全文は all.cnt.seq.qual.clust.txt を参照]'})),/TXT/i);
});
test('get-consensus workbooks preserve literal XML escape patterns in sample names and IDs', async () => {
  const names = ['sample_x0041_'];
  const rows = [{id:'sample_x0041__cluster1',seq:'ACGT',qual:'ZZZZ',counts:[1.25]}];
  const xlsx = await workbook({names,rows,manifest:{warnings:[]},files:new Map()});
  const sourceText = 'id\tseq\tqual\tsample_x0041_\nsample_x0041__cluster1\tACGT\tZZZZ\t1.25\n';
  assert.deepEqual(await readAnnotationTable(new File([xlsx],'all.cnt.seq.qual.clust.xlsx')),
    {sourceText,table:parseTable(sourceText),sheetName:'Consensus counts'});
});
test('default annotation filters use first qualifying hit and query-coordinate span, before top-score LCA selection', () => {
  const rows=[row('a',[1]),row('b',[1])], options=validateOptions();
  assert.deepEqual([options.topScore,options.minBitscore,options.minIdentity,options.minLength,options.minCoverage],[1,100,90,100,0]);
  const hits=[hit('q0','fails_identity',500,89),hit('q0','first_valid',400),hit('q0','near',399),hit('q0','span_short',400,100,150,1,99),hit('q1','bit_short',99)];
  assert.deepEqual(filterHits(hits,rows,options).map(hit=>hit.subject),['first_valid']);
  assert.deepEqual(filterHits(hits,rows,{...options,topScore:.95}).map(hit=>hit.subject),['first_valid','near']);
  assert.equal(filterHits([hit('q0','gapped',400,100,150,1,100)],rows,{...options,minCoverage:75}).length,0);
});
test('LCA finds the common prefix and preserves the script chloroplast preference only when roots conflict', () => {
  assert.equal(lowestCommonAncestor(['Eukaryota;Animal;A','Eukaryota;Animal;B']),'Eukaryota;Animal');
  assert.equal(lowestCommonAncestor(['Eukaryota;Plant','Bacteria;Cyanobacteria;Cyanobacteriia;Chloroplast;X']),'Bacteria;Cyanobacteria;Cyanobacteriia;Chloroplast;X');
  assert.equal(lowestCommonAncestor(['Eukaryota;Plant','Bacteria;Cyanobacteria;Cyanobacteriia;Chloroplast;X','Bacteria;Cyanobacteria;Cyanobacteriia;Chloroplast;Y']),'Bacteria;Cyanobacteria;Cyanobacteriia;Chloroplast');
  assert.equal(lowestCommonAncestor(['Bacteria;Other','Bacteria;Cyanobacteria;Cyanobacteriia;Chloroplast;X']),'Bacteria');
  assert.equal(lowestCommonAncestor(['Eukaryota','Bacteria']),'unknown');
  assert.equal(lowestCommonAncestor(['Eukaryota;;Leaf']),'Eukaryota');
  assert.equal(lowestCommonAncestor(['']),'unknown');
});
test('subject limit is enforced globally across DB volumes before downstream filters and retains multiple HSPs', () => {
  const pool=new HitPool();pool.add(Array.from({length:500},(_,i)=>hit('q0','old'+i,100+i)));
  pool.add([{...hit('q0','new',1000),shard:1},{...hit('q0','new',900),shard:1}]);
  assert.equal(pool.hits().length,501);assert.equal(pool.hits()[0].subject,'new');
  assert.ok(!pool.hits().some(hit=>hit.subject==='old0'));
});
test('control overrides taxonomy with its last qualifying HSP; grouping uses both LCA and top path, preserving No Hit counts', () => {
  const table={names:['A','B'],rows:[row('a',[2,.5]),row('b',[3,0]),row('c',[0,4]),row('d',[0,1]),row('e',[6,0])]};
  const hits=[hit('q0','r1'),hit('q1','r1'),hit('q2','r2'),hit('q4','r1')], taxonomy=new Map([['r1','Eukaryota;A'],['r2','Eukaryota;B']]);
  const controls=[hit('q4','internalcontrol',200,80,60),hit('q4','internalcontrol',190,79,70),hit('q4','internalcontrol',180,90,61)];
  const result=annotate(table,hits,taxonomy,controls);
  assert.equal(result.rows[4].annotation.lca,'internal_control');assert.equal(result.rows[4].annotation.length,61);
  assert.equal(result.species.length,4);assert.deepEqual(result.species.find(row=>row.id==='a').counts,[5,.5]);
  assert.match(taxTable(result),/d\t[ACGT]+\tI+\t\t\t\t\t0\t1\n/);
});
test('FASTA shards never split a reference record, use exact DB size, and stream only needed taxonomy IDs', async () => {
  const reference=blob('>a description\nACGT\nAC\n>b\nTGCA\n>c\nCCCCCCCC\n');
  assert.deepEqual(await inspectFasta(reference,null,8),{sequences:3,totalBases:18,volumes:3});
  const shards=[];for await(const shard of fastaShards(reference,8))shards.push(shard);
  assert.equal(shards.length,3);assert.deepEqual([...shards[1].subjects],[['r1','b']]);
  const taxonomy=await readTaxonomy(blob('a\tRoot;A\nb\tRoot;B\nc\tRoot;C\n'),new Set(['b']));assert.deepEqual([...taxonomy],[['b','Root;B']]);
});
test('saved annotation report escapes input identifiers and taxonomy in the grouped result table', () => {
  const result=annotate({names:['A'],rows:[row('</script>',[1])]},[hit('q0','r')],new Map([['r','Root;<img src=x>']]),[]);
  result.files=new Map();result.manifest={summary:{representatives:1,annotated:1,groups:1},options:defaults,reference:{name:'DB'},warnings:[]};
  const html=annotationResultPage(result);assert.ok(html.includes('&lt;img src=x&gt;'));assert.ok(html.includes('&lt;/script&gt;'));assert.ok(!html.includes('<script>'));assert.ok(html.includes('species-results'));
  assert.ok(!html.includes('annotation-results'));
});
