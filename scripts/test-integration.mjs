import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { readFile,writeFile,mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath,pathToFileURL } from 'node:url';
import { createServer } from './serve.mjs';
import { unzipSync,strFromU8 } from '../public/split-reads/vendor/fflate.mjs';
import { parseFasta } from '../public/get-consensus/app/sequence.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
const output=path.join(root,'test-results');await mkdir(path.join(output,'split-output'),{recursive:true});
const expected=JSON.parse(await readFile(new URL('../public/examples/expected.json',import.meta.url),'utf8'));
const server=createServer();await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const base=`http://127.0.0.1:${server.address().port}`;
const channel=process.env.BROWSER_CHANNEL||'chrome';
const isConsensusIntermediate=name=>/^work(?:-blast)?(?:\/|$)/.test(name)||name.endsWith('.blastn')||['all.cnt.seq.qual.decisions.tsv','pipeline.log'].includes(name);
let browser;
async function checkHandoffBesideZip(frame, zipSelector, handoffSelector) {
  const [zip, handoff] = await Promise.all([
    frame.locator(zipSelector).boundingBox(),
    frame.locator(`${zipSelector} + ${handoffSelector}`).boundingBox(),
  ]);
  assert.ok(zip && handoff, 'The handoff is visible immediately after the ZIP action');
  assert.ok(handoff.x >= zip.x + zip.width && handoff.y < zip.y + zip.height && zip.y < handoff.y + handoff.height,
    'The handoff is displayed to the right of ZIP');
}

async function checkAlignmentScroll(view) {
  const scroll=view.locator('#alignment .viewer-scroll');
  assert.equal(await scroll.getAttribute('tabindex'),'0');
  assert.equal(await view.getByLabel('アラインメントの開始位置',{exact:true}).count(),0);
  const before=await view.locator('#alignment .viewer-info').textContent();
  assert.equal(await scroll.evaluate(element=>element.scrollWidth>element.clientWidth),true);
  await scroll.evaluate(element=>{element.scrollLeft=element.scrollWidth;});
  await view.waitForFunction(previous=>document.querySelector('#alignment .viewer-info').textContent!==previous,before);
  assert.ok(await scroll.evaluate(element=>element.scrollLeft)>0);
}

async function checkClusterAlignmentOptions(view,archive) {
  const alignmentIds=Object.keys(archive).flatMap(name=>{
    const match=/^output-consensus-alignments\/(.+)\.fasta\.mafft$/.exec(name);
    return match ? [match[1]] : [];
  });
  assert.ok(alignmentIds.length>0,'The ZIP includes the cluster alignments');
  const choices=view.getByLabel('アラインメントを選択',{exact:true});
  await choices.waitFor();
  const labels=await choices.locator('option').allTextContents();
  assert.deepEqual(labels.sort(),alignmentIds.sort());
  assert.ok(!labels.includes('全代表配列'));
}

async function checkSavedPage(name,html,archive,kind) {
  const directory=path.join(output,'saved-pages',name);await mkdir(directory,{recursive:true});
  const file=path.join(directory,'results.html');await writeFile(file,html);
  const context=await browser.newContext({viewport:{width:1440,height:1000}});await context.setOffline(true);
  const page=await context.newPage(),errors=[],network=[];
  page.on('pageerror',error=>errors.push(error.message));
  page.on('request',request=>{if(/^https?:/.test(request.url()))network.push(request.url());});
  try {
    await page.goto(pathToFileURL(file).href);
    if(kind==='split') {
      await page.waitForFunction(()=>document.querySelectorAll('.distribution-chart').length===4);
      assert.deepEqual(await page.locator('[data-statistic=mean]').allTextContents(),['400','400']);
      assert.deepEqual(await page.locator('[data-statistic=median]').allTextContents(),['400','400']);
      assert.deepEqual(await page.locator('.length-chart .chart-bar').evaluateAll(bars=>bars.map(bar=>Number(bar.dataset.value))),[2400,2400]);
      assert.deepEqual(await page.locator('.length-chart .chart-axis-label').allTextContents(),['塩基数 (bp)','リード長 (bp)','塩基数 (bp)','リード長 (bp)']);
      assert.equal(await page.locator('#saved-primer').textContent(),strFromU8(archive['primer.fa']));
      assert.equal(await page.locator('#saved-sample').textContent(),strFromU8(archive['sample.txt']));
      assert.equal(await page.locator('#saved-options tr').filter({hasText:'1バッチのリード数'}).locator('td').last().textContent(),'2','Report retains run conditions after UI edits');
      assert.equal(await page.locator('#saved-options tr').filter({hasText:'プライマー被覆率'}).locator('td').last().textContent(),'61%');
      assert.equal(await page.locator('#saved-options tr').filter({hasText:'バーコード被覆率'}).locator('td').last().textContent(),'91%');
    } else if(kind==='consensus') {
      await page.waitForFunction(()=>document.querySelector('#alignment canvas')?.width>0);
      await checkClusterAlignmentOptions(page,archive);
      assert.equal(await page.locator('#counts tbody tr').count(),2);
      for(const [label,value] of [['初回クラスタリングの同一率','96.5%'],['2回目クラスタリングの同一率','98%'],['全サンプル統合の同一率','99%'],['BLAST 最小同一率','70%']]) {
        assert.equal(await page.locator('#saved-options tr').filter({hasText:label}).locator('td').last().textContent(),value);
      }
      const first=await page.locator('.sequence-link').first().textContent();
      await page.locator('.sequence-link').first().click();
      assert.equal(await page.getByLabel('アラインメントを選択').inputValue(),first);
      await page.getByLabel('塩基の表示サイズ').evaluate(element=>{element.value='20';element.dispatchEvent(new Event('input'));});
      assert.equal(await page.getByLabel('塩基の表示サイズ').inputValue(),'20');
      await checkAlignmentScroll(page);
    } else {
      await page.locator('#viewer canvas').waitFor();
      await checkClusterAlignmentOptions(page,archive);
    }
    const links=await page.locator('a[download]').evaluateAll(elements=>elements.map(element=>decodeURIComponent(element.getAttribute('href').replace(/^\.\//,''))));
    if(kind==='split') {
      assert.ok(links.length>0);
      assert.ok(links.every(link=>Object.hasOwn(archive,link)),`Every output link must resolve within its ZIP: ${links.filter(link=>!Object.hasOwn(archive,link))}`);
    } else {
      assert.equal(await page.getByRole('heading',{name:'出力ファイル',exact:true}).count(),0);
      assert.deepEqual(links,[]);
    }
    await page.screenshot({path:path.join(output,`saved-${name}.png`),fullPage:true});
    await page.setViewportSize({width:390,height:844});
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,'Saved page fits mobile viewport');
    assert.deepEqual(errors,[]);assert.deepEqual(network,[],'Saved pages must not load network resources or start analysis workers');
  } finally {await context.close();}
}
try {
  browser=await chromium.launch({channel,headless:true});
  const page=await browser.newPage({viewport:{width:1440,height:1000}}),errors=[],requests=[],httpErrors=[];
  page.setDefaultTimeout(180000);
  page.on('pageerror',error=>errors.push(error.message));
  page.on('request',request=>requests.push({url:request.url(),method:request.method()}));
  page.on('response',response=>{if(response.status()>=400)httpErrors.push({url:response.url(),status:response.status()});});
  const response=await page.goto(base);
  assert.equal(response.headers()['cross-origin-opener-policy'],'same-origin');
  assert.equal(response.headers()['cross-origin-embedder-policy'],'require-corp');
  await page.waitForFunction(()=>window.nap?.state.split && window.nap.state.consensus);
  const split=page.frame({name:'split-frame'})||page.frames().find(frame=>frame.url()===base+'/split-reads/');
  const consensus=page.frames().find(frame=>frame.url()===base+'/get-consensus/');
  assert.ok(split && consensus);
  for(const frame of [page.mainFrame(),split,consensus])assert.equal(await frame.evaluate(()=>crossOriginIsolated),true);
  assert.equal(await page.locator('#transfer-selected').isDisabled(),true);
  assert.equal(await consensus.locator('input[name=minReads]').inputValue(),'3');
  assert.equal(await consensus.locator('input[name=minReadQuality]').inputValue(),'10');
  const consensusRates=[['firstIdentity','97','96.5',0.965],['secondIdentity','99','98',0.98],['allIdentity','100','99',0.99],['blastIdentity','90','70',0.7]];
  for(const [name,defaultPercent] of consensusRates) assert.equal(await consensus.locator(`input[name=${name}]`).inputValue(),defaultPercent);
  assert.equal(await split.locator('#primer-coverage').inputValue(),'60');
  assert.equal(await split.locator('#barcode-coverage').inputValue(),'90');
  const cores=await consensus.evaluate(()=>navigator.hardwareConcurrency || 2);
  for(const [frame,field] of [[split,'#concurrency'],[consensus,'input[name=parallelSamples]']]) {
    await page.getByRole('tab',{name:frame===split?/split-reads/:/get-consensus/}).click();
    assert.equal(await frame.locator('#parallel-mode').inputValue(),'auto');
    assert.equal(await frame.locator(field).inputValue(),String(cores));
    assert.equal(await frame.locator(field).evaluate(input=>input.readOnly),true);
    await frame.locator('#parallel-mode').selectOption('manual');await frame.locator(field).fill('3');
    await frame.locator('#parallel-mode').selectOption('auto');assert.equal(await frame.locator(field).inputValue(),String(cores));
    await frame.locator('#parallel-mode').selectOption('manual');assert.equal(await frame.locator(field).inputValue(),'3');
    await frame.locator('#parallel-mode').selectOption('auto');
  }
  await page.getByRole('tab',{name:/get-consensus/}).click();
  assert.equal(await page.locator('#handoff-empty').isVisible(),true);
  assert.equal(await consensus.locator('input[name=batchSize]').isVisible(),true,'BLAST settings are open initially');
  assert.equal(await consensus.locator('input[name=abundanceMinIdentity]').isVisible(),true,'Abundance clustering settings are open initially');
  await page.getByRole('tab',{name:/split-reads/}).click();
  await split.locator('#load-test').click();
  await split.waitForFunction(()=>!document.getElementById('split').disabled);
  await split.locator('#primer-coverage').fill('61');
  await split.locator('#barcode-coverage').fill('91');
  await split.locator('#batch-size').fill('2');
  const submittedDefinitions=await split.evaluate(()=>window.napDefinitions.export());
  await split.evaluate(()=>{
    window.splitProgressHistory=[];
    const original=window.demultiplexer.onProgress;
    window.demultiplexer.onProgress=progress=>{
      original(progress);
      window.splitProgressHistory.push({...progress,displayedFraction:document.getElementById('progress').value});
    };
  });
  await split.locator('#split').click();
  await split.waitForFunction(()=>window.napSplit.state.files.length===2 && !window.napSplit.state.busy);
  const splitReport=await split.evaluate(async()=>JSON.parse(await (await window.demultiplexer.readFile('run.json')).text()));
  assert.equal(splitReport.options.primerCoverage,0.61);
  assert.equal(splitReport.options.barcodeCoverage,0.91);
  assert.equal(splitReport.summary.totalReads,12);assert.equal(splitReport.summary.segments,12);
  assert.equal(splitReport.summary.assignedReads,12);assert.equal(splitReport.summary.samples.length,2);
  assert.equal(splitReport.execution.maxActiveFiles,2);assert.equal(splitReport.execution.requested,cores);assert.equal(splitReport.execution.parallelMode,'auto');
  assert.equal(splitReport.summary.batches,6);
  for(const sample of splitReport.summary.samples) {
    assert.equal(sample.meanLength,400);assert.equal(sample.medianLength,400);
    assert.deepEqual(sample.lengthHistogram,[{lower:400,upper:400,count:6,bases:2400}]);
    assert.deepEqual(sample.qualityHistogram,[{lower:30,upper:31,count:6}]);
    assert.equal(sample.qualityReads,6);assert.equal(sample.qualityMissing,0);
  }
  assert.equal(await split.locator('#sample-results .length-chart').count(),2);
  assert.equal(await split.locator('#sample-results .quality-chart').count(),2);
  assert.deepEqual(await split.locator('[data-statistic=mean]').allTextContents(),['400','400']);
  assert.deepEqual(await split.locator('[data-statistic=median]').allTextContents(),['400','400']);
  const chartCounts=await split.locator('.distribution-chart').evaluateAll(charts=>charts.map(chart=>[...chart.querySelectorAll('.chart-bar')].reduce((sum,bar)=>sum+Number(bar.dataset.count),0)));
  assert.deepEqual(chartCounts,[6,6,6,6]);
  const chartValues=await split.locator('.distribution-chart').evaluateAll(charts=>charts.map(chart=>[...chart.querySelectorAll('.chart-bar')].reduce((sum,bar)=>sum+Number(bar.dataset.value),0)));
  assert.deepEqual(chartValues,[2400,6,2400,6]);
  const qualityReport=await split.evaluate(async()=>await (await window.demultiplexer.readFile('quality-histogram.tsv')).text());
  for(const sample of expected.samples)assert.ok(qualityReport.includes(`${sample.name}\t30\t31\t6\n`));
  console.log('PASS exact mean/median, per-FASTQ charts and quality TSV from header qs:f:30, ignoring Q40 base quality characters');
  const progressHistory=await split.evaluate(()=>window.splitProgressHistory);
  assert.ok(progressHistory.some(message=>message.activeFiles===2 && message.totalReads===0 && message.displayedFraction===0),'Starting jobs alone must not advance progress');
  assert.ok(progressHistory.some(message=>message.files?.some(file=>file.consumed===file.size && file.totalReads===0 && file.inputReads===6 && file.fraction===0)),'Read-ahead to EOF must not count as completed analysis');
  assert.ok(progressHistory.some(message=>message.files?.some(file=>file.state==='running' && file.totalReads>0 && file.fraction>0 && file.fraction<1)),'Report progress within each running file');
  assert.ok(progressHistory.every((message,index)=>index===0 || message.displayedFraction>=progressHistory[index-1].displayedFraction),'Overall progress must not move backwards');
  assert.ok(progressHistory.every(message=>message.displayedFraction<1),'100% waits for merged output');
  assert.equal(await split.locator('#progress').evaluate(element=>element.value),1);
  assert.deepEqual(await split.locator('#file-progress progress').evaluateAll(elements=>elements.map(element=>element.value)),[1,1]);
  await writeFile(path.join(output,'split-progress-report.json'),JSON.stringify(progressHistory,null,2)+'\n');
  console.log('PASS per-file batch progress, no read-ahead/start jump, monotonic overall progress and final 100%');
  const splitFiles=await split.evaluate(async()=>Object.fromEntries(await Promise.all(window.napSplit.state.files.map(async file=>[file.name.split('/').at(-1),await (await window.demultiplexer.readFile(file.name)).text()]))));
  for(const sample of expected.samples) {
    const text=splitFiles[sample.name+'.fq'],lines=text.trimEnd().split('\n');
    assert.equal(lines.length,sample.reads*4);
    for(let i=0;i<lines.length;i+=4) {
      assert.match(lines[i],/qs:f:30/);assert.equal(lines[i+1],sample.sequence);
      assert.equal(lines[i+2],'+');assert.equal(lines[i+3],'I'.repeat(400));
    }
    await writeFile(path.join(output,'split-output',sample.name+'.fq'),text);
  }
  console.log('PASS actual BLAST WASM: 12 raw reads -> 2 samples, six intact 400-base reads each');
  await checkHandoffBesideZip(split,'#download-zip','#open-consensus');
  await split.locator('#batch-size').fill('17');
  assert.equal(await split.locator('#download-fastq-zip').count(),0);
  const fastqZipBytes=await split.evaluate(async()=>{
    const blob=await window.demultiplexer.zip({fastqOnly:true});
    return Array.from(new Uint8Array(await blob.arrayBuffer()));
  });
  const splitArchive=unzipSync(Uint8Array.from(fastqZipBytes));
  assert.deepEqual(Object.keys(splitArchive).sort(),[...Object.keys(splitFiles),'primer.fa','sample.txt','split-barcode-results.html'].sort());
  for(const [name,text] of Object.entries(splitFiles))assert.equal(strFromU8(splitArchive[name]),text);
  assert.equal(strFromU8(splitArchive['primer.fa']),submittedDefinitions.primerText);
  assert.equal(strFromU8(splitArchive['sample.txt']),submittedDefinitions.sampleText);
  await checkSavedPage('split-fastq',strFromU8(splitArchive['split-barcode-results.html']),splitArchive,'split');
  const splitAllZipEvent=page.waitForEvent('download');await split.getByRole('button',{name:'結果をダウンロード',exact:true}).click();
  const splitDownload=await splitAllZipEvent;
  assert.equal(splitDownload.suggestedFilename(),'nanopore-split.zip');
  await splitDownload.saveAs(path.join(output,'nap-split-all.zip'));
  const splitAllArchive=unzipSync(await readFile(path.join(output,'nap-split-all.zip')));
  assert.equal(strFromU8(splitAllArchive['primer.fa']),submittedDefinitions.primerText);
  assert.equal(strFromU8(splitAllArchive['sample.txt']),submittedDefinitions.sampleText);
  for(const [name,text] of Object.entries(splitFiles))assert.equal(strFromU8(splitAllArchive[`output/${name}`]),text);
  await checkSavedPage('split-all',strFromU8(splitAllArchive['split-barcode-results.html']),splitAllArchive,'split');
  await split.locator('#primer-coverage').fill('60');
  await split.locator('#barcode-coverage').fill('90');
  await split.locator('#batch-size').fill('2');
  console.log('PASS Results Download saves the complete split ZIP; both archive layouts include submitted definitions and offline HTML');
  await split.locator('#open-consensus').click();
  await page.getByRole('tab',{name:/get-consensus/}).focus();
  await page.keyboard.press('ArrowLeft');
  assert.equal(await page.getByRole('tab',{name:/split-reads/}).getAttribute('aria-selected'),'true');
  await page.keyboard.press('ArrowRight');
  assert.equal(await page.getByRole('tab',{name:/get-consensus/}).getAttribute('aria-selected'),'true');
  assert.deepEqual(await split.evaluate(()=>window.napSplit.state.files.map(file=>file.meanLength)),[400,400]);
  assert.deepEqual(await page.locator('#split-output-list td:nth-child(4)').allTextContents(),['400','400']);
  await page.locator('#min-reads-filter').fill('7');
  assert.equal(await page.locator('#split-output-list tr:visible').count(),0);
  assert.equal(await page.locator('#transfer-selected').isDisabled(),true);
  assert.equal(await page.locator('#selection-empty').isVisible(),true);
  assert.match(await page.locator('#selection-count').textContent(),/^0 /);
  await page.locator('#min-reads-filter').fill('6');
  await page.locator('#min-length-filter').fill('400');await page.locator('#max-length-filter').fill('400');
  assert.equal(await page.locator('#split-output-list tr:visible').count(),2,'Filter boundaries include exact matches');
  await page.locator('#min-length-filter').fill('401');
  assert.match(await page.locator('#selection-summary').textContent(),/上限は下限以上/);
  assert.equal(await page.locator('#transfer-selected').isDisabled(),true);
  await page.locator('#max-length-filter').fill('');
  assert.equal(await page.locator('#split-output-list tr:visible').count(),0);
  await page.locator('#min-length-filter').fill('');await page.locator('#max-length-filter').fill('399.99');
  assert.equal(await page.locator('#split-output-list tr:visible').count(),0);
  await page.locator('#min-reads-filter').fill('1.5');
  assert.match(await page.locator('#selection-summary').textContent(),/0以上の整数/);
  assert.equal(await page.locator('#transfer-selected').isDisabled(),true);
  await page.locator('#min-reads-filter').fill('-1');
  assert.equal(await page.locator('#transfer-selected').isDisabled(),true);
  await page.locator('#reset-filters').click();
  assert.equal(await page.locator('#split-output-list tr:visible').count(),2);
  assert.deepEqual(await Promise.all(['min-reads-filter','min-length-filter','max-length-filter'].map(id=>page.locator(`#${id}`).inputValue())),['','','']);
  await page.locator('#sample-sort').selectOption('sample-desc');
  assert.deepEqual(await page.locator('#split-output-list tr:visible').evaluateAll(rows=>rows.map(row=>row.dataset.outputName)),['output/nap_demo_B.fq','output/nap_demo_A.fq']);
  await page.locator('#transfer-selected').click();
  await consensus.waitForFunction(()=>window.napConsensus.inputs.length===2);
  assert.deepEqual(await consensus.evaluate(()=>window.napConsensus.inputs.map(file=>file.name)),['nap_demo_B.fq','nap_demo_A.fq'],'Handoff follows display order');
  await page.locator('#reset-filters').click();
  await page.locator('#sample-filter').fill('nap_demo_A');
  assert.equal(await page.locator('#split-output-list tr:visible').count(),1);
  assert.match(await page.locator('#selection-count').textContent(),/^1 /);
  await page.locator('#transfer-selected').click();
  await consensus.waitForFunction(()=>window.napConsensus.inputs.length===1);
  assert.deepEqual(await consensus.evaluate(()=>window.napConsensus.inputs.map(file=>file.name)),['nap_demo_A.fq'],'Hidden checked files are excluded from handoff');
  await page.getByRole('tab',{name:/split-reads/}).click();await page.getByRole('tab',{name:/get-consensus/}).click();
  assert.equal(await page.locator('#sample-filter').inputValue(),'nap_demo_A','Filters survive tab switches');
  await page.locator('#select-none').click();await page.locator('#select-all').click();
  assert.equal(await page.locator('#split-output-list input:checked').count(),1,'Select all applies to displayed files');
  await page.screenshot({path:path.join(output,'fastq-selection.png'),fullPage:true});
  await page.setViewportSize({width:390,height:844});
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,'FASTQ filters fit a mobile viewport');
  await page.screenshot({path:path.join(output,'fastq-selection-mobile.png'),fullPage:true});
  await page.setViewportSize({width:1440,height:1000});
  console.log('PASS FASTQ count/mean filters, inclusive boundaries, validation, sorted handoff, hidden-file exclusion, selection controls and responsive layout');
  await page.locator('#sample-filter').fill('');
  await page.locator('#select-none').click();assert.equal(await page.locator('#transfer-selected').isDisabled(),true);
  await page.getByRole('checkbox',{name:'nap_demo_A.fq',exact:true}).check();
  await page.locator('#transfer-selected').click();
  await consensus.waitForFunction(()=>window.napConsensus.inputs.length===1);
  assert.equal(await consensus.evaluate(()=>window.getConsensus.result),null,'Handoff must not start analysis');
  assert.equal(await consensus.evaluate(async()=>window.napConsensus.inputs[0].text()),splitFiles['nap_demo_A.fq'],'Handoff preserves the entire FASTQ byte content');
  assert.equal(await consensus.locator('input[name=minReads]').inputValue(),'3','Handoff retains analysis thresholds');
  await consensus.locator('#start').click();
  await consensus.waitForFunction(()=>window.getConsensus.busy);
  assert.equal(await page.locator('#transfer-selected').isDisabled(),true);
  const rejected=await consensus.evaluate(()=>{try {window.napConsensus.setFiles([]);return false;}catch(error) {return /解析中/.test(error.message);}});
  assert.equal(rejected,true,'Do not overwrite an active consensus input');
  await page.getByRole('tab',{name:/split-reads/}).click();
  assert.equal(await consensus.evaluate(()=>window.getConsensus.busy),true,'Tab switches retain the running worker');
  await page.getByRole('tab',{name:/get-consensus/}).click();
  await consensus.waitForFunction(()=>!window.getConsensus.busy && !!window.getConsensus.result);
  const subset=await consensus.evaluate(()=>window.getConsensus.result.manifest);
  assert.equal(subset.samples.length,1);assert.equal(subset.samples[0].filename,'nap_demo_A.fq');
  assert.equal(subset.samples[0].reads,6);assert.equal(subset.samples[0].assigned,6);
  assert.equal(subset.representatives,1);assert.deepEqual(subset.nap.selectedFiles,['nap_demo_A.fq']);
  assert.equal(subset.abundanceClustering.applied,false);
  assert.equal(await consensus.evaluate(async()=>{
    const {files}=window.getConsensus.result;
    return await files.get('all.cnt.seq.qual.txt').text()===await files.get('all.cnt.seq.qual.clust.txt').text();
  }),true,'One sample has the same raw and clustered counts');
  console.log('PASS selected subset, no automatic run, in-memory FASTQ transfer, tab retention, active input guard');
  await page.locator('#select-all').click();await page.locator('#transfer-selected').click();
  await consensus.waitForFunction(()=>window.napConsensus.inputs.length===2 && !window.getConsensus.result);
  const transferred=await consensus.evaluate(async()=>Object.fromEntries(await Promise.all(window.napConsensus.inputs.map(async file=>[file.name,await file.text()]))));
  assert.deepEqual(transferred,splitFiles);
  for(const [name,,percent] of consensusRates) await consensus.locator(`input[name=${name}]`).fill(percent);
  await consensus.locator('input[name=batchSize]').fill('2');
  await consensus.evaluate(()=>{
    window.consensusProgressHistory=[];
    window.consensusProgressObserver=new MutationObserver(()=>{
      window.consensusProgressHistory.push({
        fraction:document.getElementById('consensus-progress').value,
        label:document.getElementById('consensus-progress-value').textContent,
        busy:window.getConsensus.busy,
        files:[...document.getElementById('consensus-file-progress').children].map(row=>({name:row.dataset.sample,fraction:row.querySelector('progress').value,detail:row.querySelector('small').textContent}))
      });
    });
    window.consensusProgressObserver.observe(document.getElementById('consensus-progress-panel'),{subtree:true,attributes:true,childList:true,characterData:true});
  });
  await consensus.locator('#start').click();
  await consensus.waitForFunction(()=>!window.getConsensus.busy && !!window.getConsensus.result);
  const consensusProgress=await consensus.evaluate(()=>{window.consensusProgressObserver.disconnect();return window.consensusProgressHistory;});
  assert.equal(consensusProgress[0].fraction,0,'Starting consensus jobs does not advance the bar');
  assert.ok(consensusProgress.some(message=>message.files.some(file=>/MAFFT .* [1-3]\/4/.test(file.detail) && file.fraction>0 && file.fraction<1)),'Native MAFFT stages advance running samples');
  // Closely spaced completed batches can share one UI update.
  for(const {name} of consensusProgress.at(-1).files) {
    const readProgress=consensusProgress.flatMap(message=>{
      const detail=message.files.find(file=>file.name===name)?.detail;
      const count=/\b(\d+)\/6 reads 処理済み/.exec(detail||'');
      return count ? [Number(count[1])] : [];
    });
    assert.equal(readProgress.at(-1),6,'The browser displays the completed read count for each sample');
    assert.ok(readProgress.every((count,index)=>[2,4,6].includes(count)&&(!index||count>=readProgress[index-1])));
  }
  assert.ok(consensusProgress.every((message,index)=>!index || message.fraction>=consensusProgress[index-1].fraction),'Consensus progress is monotonic');
  assert.ok(consensusProgress.filter(message=>message.busy).every(message=>message.fraction<1),'Consensus reaches 100% after Excel and result rendering');
  assert.equal(await consensus.locator('#consensus-progress').evaluate(element=>element.value),1);
  assert.deepEqual(await consensus.locator('#consensus-file-progress progress').evaluateAll(elements=>elements.map(element=>element.value)),[1,1]);
  await writeFile(path.join(output,'consensus-progress-report.json'),JSON.stringify(consensusProgress,null,2)+'\n');
  console.log('PASS consensus native-stage and completed-BLAST-batch progress, monotonic percentages and 100% after output rendering');
  const complete=await consensus.evaluate(()=>({manifest:window.getConsensus.result.manifest,rows:window.getConsensus.result.rows}));
  assert.equal(complete.manifest.samples.length,2);assert.equal(complete.manifest.consensuses,2);assert.equal(complete.manifest.representatives,2);
  assert.deepEqual(complete.manifest.samples.map(sample=>sample.assigned),[6,6]);
  assert.equal(await consensus.locator('#counts tbody tr').first().getAttribute('id'),'counts-hit-summary');
  assert.deepEqual(await consensus.locator('#counts-hit-summary > *').allTextContents(),['ヒットリード数（合計）','','6','6','12']);
  assert.equal(await consensus.locator('#counts tbody .sequence-link').count(),2);
  assert.deepEqual(complete.rows.map(row=>row.counts).sort((a,b)=>a[0]-b[0]),[[0,6],[6,0]]);
  assert.deepEqual(complete.rows.map(row=>row.seq).sort(),expected.samples.map(sample=>sample.sequence).sort());
  assert.equal(complete.manifest.concurrency.samplePeak,2);assert.equal(complete.manifest.concurrency.requested,cores);assert.equal(complete.manifest.concurrency.parallelMode,'auto');
  await checkAlignmentScroll(consensus);
  await checkHandoffBesideZip(consensus,'#zip','#open-annotation');
  assert.equal(await consensus.locator('#txt-download').count(),0);
  const txtOutput=consensus.locator('#outputs').getByRole('button',{name:'all.cnt.seq.qual.clust.txt',exact:true});
  const txtEvent=page.waitForEvent('download');await txtOutput.click();
  const txtDownload=await txtEvent;assert.equal(txtDownload.suggestedFilename(),'all.cnt.seq.qual.clust.txt');
  const txtPath=path.join(output,'all.cnt.seq.qual.clust.txt');await txtDownload.saveAs(txtPath);
  const table=await consensus.evaluate(async()=>({blob:await window.getConsensus.result.files.get('all.cnt.seq.qual.clust.txt').text(),handoff:await window.napConsensus.exportTable().file.text()}));
  assert.equal(await readFile(txtPath,'utf8'),table.blob);assert.equal(table.blob,table.handoff);
  console.log('PASS handoffs sit beside ZIP; downloading TXT from the output list matches the exact rRNA annotation handoff');
  assert.equal(complete.manifest.nap.split.summary.totalReads,12);
  const archiveEvent=page.waitForEvent('download');await consensus.locator('#zip').click();
  const archiveDownload=await archiveEvent;await archiveDownload.saveAs(path.join(output,'nap-consensus.zip'));
  const archive=unzipSync(await readFile(path.join(output,'nap-consensus.zip')));
  assert.deepEqual(Object.keys(archive).filter(isConsensusIntermediate),[]);
  assert.equal(strFromU8(archive['all.cnt.seq.qual.clust.txt']),await readFile(txtPath,'utf8'));
  assert.ok(archive['all.cnt.seq.qual.txt']);
  assert.ok(archive['output-consensus.fasta']);assert.ok(archive['all.cnt.seq.qual.clust.xlsx']);assert.ok(archive['output-consensus-viewer.html']);assert.ok(archive['get-consensus-results.html']);
  assert.ok(archive['output-all-clusters.max.uc.fasta'],'The unaligned representatives remain available');
  assert.deepEqual(parseFasta(strFromU8(archive['output-all-clusters.max.uc.fasta'])).map(row=>row.seq).sort(),expected.samples.map(sample=>sample.sequence).sort());
  assert.ok(!Object.hasOwn(archive,'output-all-clusters.max.uc.fasta.mafft'));
  await checkClusterAlignmentOptions(consensus,archive);
  await checkSavedPage('get-consensus',strFromU8(archive['get-consensus-results.html']),archive,'consensus');
  await checkSavedPage('get-consensus-viewer',strFromU8(archive['output-consensus-viewer.html']),archive,'viewer');
  console.log('PASS consensus ZIP excludes intermediate outputs; saved HTML has offline counts, run options, and alignment controls');
  const manifest=JSON.parse(strFromU8(archive['run.json']));assert.equal(manifest.nap.selectedFiles.length,2);
  for(const [name,defaultPercent,,fraction] of consensusRates) {
    assert.equal(manifest.options[name],fraction);
    await consensus.locator(`input[name=${name}]`).fill(defaultPercent);
  }
  console.log('PASS percentage inputs and saved HTML use percent units; run.json preserves fractional thresholds');
  console.log('PASS full WASM consensus pipeline: two representatives, [6,0]/[0,6] counts, ZIP/Excel/viewer/provenance');
  await page.screenshot({path:path.join(output,'nap-consensus-desktop.png'),fullPage:true});
  await page.setViewportSize({width:390,height:844});await page.screenshot({path:path.join(output,'nap-consensus-mobile.png'),fullPage:true});
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,'Shell must fit mobile viewport');
  for(const frame of [split,consensus])assert.equal(await frame.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,'Engine must fit mobile viewport');
  await page.setViewportSize({width:1440,height:1000});
  await page.getByRole('tab',{name:/split-reads/}).click();
  const state=await split.evaluate(()=>window.napSplit.state);
  const stale=await split.evaluate(async({names,revision})=>{try {await window.napSplit.exportFastq(names,revision-1);return false;}catch(error) {return /更新/.test(error.message);}},{names:state.files.map(file=>file.name),revision:state.revision});
  assert.equal(stale,true);
  await page.screenshot({path:path.join(output,'nap-split-desktop.png'),fullPage:true});
  await split.locator('#cancel').click();
  await page.getByRole('tab',{name:/get-consensus/}).click();
  assert.equal(await page.locator('#handoff-empty').isVisible(),true);
  assert.equal(await page.locator('#transfer-selected').isDisabled(),true);
  assert.equal(await consensus.evaluate(()=>window.getConsensus.result.manifest.samples.length),2,'Imported files/result remain valid after splitter reset');
  await consensus.locator('#files').setInputFiles(path.join(output,'split-output/nap_demo_A.fq'));
  assert.equal(await consensus.evaluate(()=>window.napConsensus.state.provenance),null,'Disk input must not retain stale split provenance');
  assert.equal(await txtOutput.isVisible(),false,'Input changes hide the previous run’s downloads');
  await consensus.locator('#start').click();await consensus.locator('#cancel').click();
  await consensus.waitForFunction(()=>!window.getConsensus.busy);assert.match(await consensus.locator('#status').textContent(),/中止/);
  await consensus.locator('#start').click();await consensus.waitForFunction(()=>!window.getConsensus.busy && !!window.getConsensus.result);
  assert.equal(await consensus.evaluate(()=>window.getConsensus.result.manifest.samples[0].assigned),6);
  await consensus.evaluate(sequence=>{
    const reads=[12,12.1,12.9,11.99,10,null].map((quality,index)=>
      `@quality_${index}${quality===null?'':` qs:f:${quality}`}\n${sequence}\n+\n${'I'.repeat(sequence.length)}\n`);
    window.napConsensus.setFiles([new File(reads,'quality-threshold.fq')]);
  },expected.samples[0].sequence);
  await consensus.locator('input[name=minReadQuality]').fill('12');
  await consensus.locator('#start').click();
  await consensus.waitForFunction(()=>!window.getConsensus.busy && !!window.getConsensus.result);
  const qualityRun=await consensus.evaluate(()=>window.getConsensus.result.manifest);
  assert.equal(qualityRun.options.minReadQuality,12);
  assert.equal(qualityRun.samples[0].clusterMode,'quality');
  assert.equal(qualityRun.samples[0].skipped,3,'Reads below Q12 or lacking a header Q are excluded from quality clustering');
  assert.equal(qualityRun.samples[0].assigned,6,'The final BLAST counts still include all six reads');
  console.log('PASS user-selected Q12 clustering minimum, inclusive threshold and unchanged final read counts');
  await page.getByRole('tab',{name:/split-reads/}).click();
  await split.evaluate(async()=>{
    const {reverseComplement}=await import('./app/demultiplex-core.mjs');
    const primerText=(await (await fetch('../examples/primer.fa')).text()).match(/>[^\n]+\n[^\n]+\n/g).slice(0,2).join('');
    const [forward,reverse]=[...primerText.matchAll(/>[^\n]+\n([^\n]+)\n/g)].map(match=>match[1]);
    const demo=(await (await fetch('../examples/expected.json')).json()).samples[0];
    const lengths=[[350,360],[390,400,400]],qualities=[[10,20],[30,40,40]];
    const annotations=[['qs:f:10.2',''],['qscore=30.5','qs:f:NaN','mean_qscore_template=40.1']];
    const inputs=lengths.map((group,file)=>new File([group.map((length,index)=>{
      let sequence=forward+demo.sequence.slice(0,length)+reverseComplement(reverse);
      let quality='!'.repeat(forward.length)+String.fromCharCode(33+qualities[file][index]).repeat(length)+'!'.repeat(reverse.length);
      if(index%2) {sequence=reverseComplement(sequence);quality=[...quality].reverse().join('');}
      return `@varied_${file}_${index}${annotations[file][index]?' '+annotations[file][index]:''}\n${sequence}\n+\n${quality}\n`;
    }).join('')],`varied-${file}.fq`));
    const primerFile=new File([primerText],'primer.fa'),sampleFile=new File([`${demo.name}\t${demo.name}_F\t${demo.name}_R\t0\t0\n`],'sample.txt');
    window.noQualityTestInputs={fastqFiles:await Promise.all(inputs.map(async file=>new File([(await file.text()).replace(/^(@\S+)[^\n]*$/gm,'$1')],file.name))),primerFile,sampleFile};
    window.napSplit.setInputs({fastqFiles:inputs,primerFile,sampleFile});
  });
  await split.waitForFunction(()=>!document.getElementById('split').disabled);
  await split.locator('#split').click();
  await split.waitForFunction(()=>!window.napSplit.state.busy && window.napSplit.state.files.length===1);
  const varied=await split.evaluate(async()=>JSON.parse(await (await window.demultiplexer.readFile('run.json')).text()));
  const sample=varied.summary.samples[0];
  assert.equal(varied.execution.maxActiveFiles,2);assert.equal(sample.segments,5);
  assert.equal(sample.minLength,350);assert.equal(sample.maxLength,400);
  assert.equal(sample.meanLength,380);assert.equal(sample.medianLength,390);
  const lengthBars=await split.locator('.length-chart .chart-bar').evaluateAll(bars=>bars.map(bar=>({value:Number(bar.dataset.value),height:Number(bar.getAttribute('height')),tooltip:bar.querySelector('title').textContent})));
  assert.deepEqual(lengthBars.map(bar=>bar.value),[350,360,390,800]);
  assert.ok(Math.abs(lengthBars[3].height/lengthBars[0].height-800/350)<1e-10,'Bar heights scale with actual bases, including two 400 bp reads');
  assert.match(lengthBars[3].tooltip,/800 bp \/ 2 配列 \(42\.1%\)/,'Length percentages use the 1900 output bases');
  assert.deepEqual(await split.locator('.length-chart .chart-axis-label').allTextContents(),['塩基数 (bp)','リード長 (bp)']);
  assert.deepEqual(sample.qualityHistogram,[{lower:10,upper:11,count:1},{lower:30,upper:31,count:1},{lower:40,upper:41,count:1}]);
  assert.equal(sample.qualityReads,3);assert.equal(sample.qualityMissing,2);
  assert.equal(await split.locator('.quality-coverage').textContent(),'品質情報あり 3 / 5 配列');
  const qualityTooltips=await split.locator('.quality-chart .chart-bar title').allTextContents();
  assert.ok(qualityTooltips.every(text=>text.includes('33.3%')),'Quality percentages use only the three annotated reads');
  assert.equal(await split.locator('[data-statistic=mean]').textContent(),'380');
  assert.equal(await split.locator('[data-statistic=median]').textContent(),'390');
  await split.locator('.sample-results-scroll').screenshot({path:path.join(output,'nap-split-distributions.png')});
  await page.setViewportSize({width:390,height:844});
  await split.locator('.sample-results-scroll').evaluate(element=>element.scrollLeft=element.scrollWidth);
  assert.equal(await split.locator('.quality-chart').isVisible(),true);
  assert.equal(await split.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await split.locator('.sample-results-scroll').screenshot({path:path.join(output,'nap-split-distributions-mobile.png')});
  console.log('PASS mixed header annotations and missing/invalid scores across two concurrent files, correct coverage/percentages and mobile charts');
  await page.setViewportSize({width:1440,height:1000});
  await split.evaluate(()=>window.napSplit.setInputs(window.noQualityTestInputs));
  assert.deepEqual(await split.evaluate(()=>({files:window.demultiplexer.files.size,report:window.demultiplexer.fastqReport,bytes:window.napSplit.state.resultBytes})),{files:0,report:null,bytes:0},'Replacing split inputs releases outputs that are no longer displayed');
  await split.waitForFunction(()=>!document.getElementById('split').disabled);
  await split.locator('#split').click();
  await split.waitForFunction(()=>!window.napSplit.state.busy && window.napSplit.state.files.length===1);
  const noQuality=await split.evaluate(async()=>JSON.parse(await (await window.demultiplexer.readFile('run.json')).text()));
  assert.equal(noQuality.summary.samples[0].qualityReads,0);
  assert.equal(noQuality.summary.samples[0].qualityMissing,5);
  assert.deepEqual(noQuality.summary.samples[0].qualityHistogram,[]);
  assert.equal(await split.locator('.quality-chart').count(),0);
  assert.equal(await split.locator('.length-chart').count(),1);
  assert.equal(await split.locator('.quality-coverage').textContent(),'ヘッダーに有効な品質情報なし');
  await split.locator('.sample-results-scroll').screenshot({path:path.join(output,'nap-split-no-quality.png')});
  console.log('PASS no quality graph when headers have no quality annotations, regardless of FASTQ base quality characters');
  await page.getByRole('tab',{name:/get-consensus/}).click();
  await consensus.evaluate(sequence=>{
    const alternative=[...sequence].map((base,index)=>index%20===0 ? 'TGCA'['ACGT'.indexOf(base)] : base).join('');
    const third=[...sequence].map((base,index)=>index%23===10 ? 'TGCA'['ACGT'.indexOf(base)] : base).join('');
    const readsPerVariant=[[6,4,4],[9,6,6]];
    const inputs=readsPerVariant.map((counts,sample)=>new File([[sequence,alternative,third].map((seq,variant)=>Array.from({length:counts[variant]},(_,read)=>`@test_${sample}_${variant}_${read}\n${seq}\n+\n${'I'.repeat(seq.length)}\n`).join('')).join('')],`pattern_${sample+1}.fq`));
    window.napConsensus.setFiles(inputs);
    document.querySelector('input[name=haplotypes]').checked=false;
  },expected.samples[0].sequence);
  await consensus.locator('#start').click();
  await consensus.waitForFunction(()=>!window.napConsensus.busy && !!window.napConsensus.result);
  const readMerged=()=>consensus.evaluate(async()=>{
    const {rows,files,manifest}=window.napConsensus.result;
    const handoff=window.napConsensus.exportTable().file;
    return {rows,summary:manifest.abundanceClustering,execution:manifest.concurrency.abundance,fileNames:[...files.keys()],raw:await files.get('all.cnt.seq.qual.txt').text(),handoff:await handoff.text(),name:handoff.name,excel:[...new Uint8Array(await files.get('all.cnt.seq.qual.clust.xlsx').arrayBuffer())]};
  });
  const merged=await readMerged();
  assert.deepEqual(merged.summary,{applied:true,inputRows:3,clusters:1,mergedRows:2,exactTests:2,simulatedTests:0});
  assert.equal(merged.execution.fallback,false);
  assert.equal(merged.execution.peak,merged.execution.limit===2 ? 2 : 0);
  assert.deepEqual(merged.rows.map(row=>row.counts),[[14,21]]);
  assert.deepEqual(merged.raw.trimEnd().split('\n').slice(1).map(line=>line.split('\t').slice(-2)),[['6','9'],['4','6'],['4','6']]);
  assert.deepEqual(merged.fileNames.filter(isConsensusIntermediate),[]);
  assert.equal(merged.name,'all.cnt.seq.qual.clust.txt');
  assert.match(merged.handoff,/\t14\t21\n$/);
  assert.match(strFromU8(unzipSync(Uint8Array.from(merged.excel))['xl/worksheets/sheet1.xml']),/<c r="D2"><v>14<\/v><\/c><c r="E2"><v>21<\/v><\/c>/);
  assert.deepEqual((await consensus.locator('#counts thead th').allTextContents()).slice(2,-1),['pattern_1','pattern_2']);
  assert.deepEqual(await consensus.locator('#counts-hit-summary > *').allTextContents(),['ヒットリード数（合計）','','14','21','35']);
  assert.match(await consensus.locator('#clustering-summary').textContent(),/3 → 1/);
  await consensus.locator('#parallel-mode').selectOption('manual');
  await consensus.locator('input[name=parallelSamples]').fill('1');
  await consensus.locator('#start').click();
  await consensus.waitForFunction(()=>!window.napConsensus.busy && !!window.napConsensus.result);
  const serial=await readMerged();
  assert.equal(serial.execution.limit,1);
  assert.deepEqual(serial.rows,merged.rows);
  assert.equal(serial.raw,merged.raw);
  assert.equal(serial.handoff,merged.handoff);
  console.log('PASS abundance clustering gives identical rows, counts TSV and annotation handoff in serial and parallel runs');
  assert.deepEqual(errors,[]);
  assert.deepEqual(httpErrors,[],'All application and WASM resources must load');
  assert.ok(requests.every(request=>(request.url.startsWith(base+'/') || request.url.startsWith('blob:')) && request.method==='GET'),'Input data never leaves the browser or uses upload requests');
  await writeFile(path.join(output,'integration-report.json'),JSON.stringify({testedAt:new Date().toISOString(),browser:browser.version(),split:splitReport.summary,subset,complete:complete.manifest,errors,externalRequests:0,checks:['COOP/COEP and iframe isolation','actual split BLAST WASM','file subset selection','exact FASTQ transfer','threshold retention','worker retention between tabs','active input protection','actual multi-sample consensus WASM','ZIP/Excel/HTML outputs','provenance','mobile layout','stale result rejection','split reset','disk FASTQ input','cancel/restart','no upload or external requests']},null,2)+'\n');
  console.log('PASS reset, disk FASTQ, cancel/restart, mobile layout and local-only traffic');
} finally {await browser?.close();await new Promise(resolve=>server.close(resolve));}
