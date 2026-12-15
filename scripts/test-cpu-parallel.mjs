import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { readFile,writeFile,mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createServer } from './serve.mjs';

// Audit synchronous native calls inside nested workers. Only this test server
// rewrites responses; the application and WASM binaries are used unchanged.
// Each triplet records active calls, peak overlap and calls started. Offsets
// are 0 for all commands, 4 for MAFFT, 8 for consensus BLAST and 12 for the
// long FASTQ in the BLAST fixture. Counter 3 is the split failure switch.
// Batch-local query IDs no longer contain the original sample name.
const audit=`self.addEventListener('message',({data})=>{
  if(data.__cpuAudit)globalThis.__cpuAudit=new Int32Array(data.__cpuAudit);
  if(data.kind==='blast')globalThis.__cpuSample=data.job.file.name;
  if(data.__cpuSample)globalThis.__cpuSample=data.__cpuSample;
});
if(globalThis.Worker){const NativeWorker=globalThis.Worker;globalThis.Worker=class extends NativeWorker{postMessage(data,...args){return super.postMessage({...data,__cpuAudit:globalThis.__cpuAudit?.buffer,__cpuSample:globalThis.__cpuSample},...args);}};}
function recordNativeStart(a,offset){const active=Atomics.add(a,offset,1)+1;let old=Atomics.load(a,offset+1);while(active>old){const seen=Atomics.compareExchange(a,offset+1,old,active);if(seen===old)break;old=seen;}Atomics.add(a,offset+2,1);}
function auditedCall(module,args,tool,query){
  const a=globalThis.__cpuAudit;if(!a)return module.callMain(args);
  const offsets=[0];
  if(tool?.startsWith('mafft-'))offsets.push(4);
  if(tool==='blastn'){
    offsets.push(8);
    if(globalThis.__cpuSample==='blast-0.fq' && query?.startsWith('>q0\\n'))offsets.push(12);
  }
  for(const offset of offsets)recordNativeStart(a,offset);
  try{return module.callMain(args);}finally{for(const offset of offsets)Atomics.sub(a,offset,1);}
}
`;
const sources=new Map();
for(const name of ['/split-reads/app/demultiplex-worker.mjs','/split-reads/app/demultiplex-file-worker.mjs','/split-reads/app/blast-worker.mjs','/get-consensus/app/pipeline-worker.mjs','/get-consensus/app/sample-worker.mjs','/get-consensus/tool-worker.mjs']) {
  const source=await readFile(new URL('../public'+name,import.meta.url),'utf8');
  sources.set(name,audit+source.replace('module.callMain([...normalized])','auditedCall(module,[...normalized])').replace('instance.callMain(checkedArgs)','auditedCall(instance,checkedArgs,tool,files[\'query.fa\'])'));
}
let splitFailure=false;
const server=createServer(),staticHandler=server.listeners('request')[0];server.removeListener('request',staticHandler);
server.on('request',(req,res)=>{
  const pathname=new URL(req.url,'http://localhost').pathname;let body=sources.get(pathname);
  if(body && pathname.endsWith('/split-reads/app/blast-worker.mjs')) body=body.replace('const module = await factory(',`if(command==='blastn' && ${splitFailure} && Atomics.compareExchange(globalThis.__cpuAudit,3,0,1)===0)throw new RangeError('WebAssembly.Memory(): could not allocate memory');\n  const module = await factory(`);
  if(!body)return staticHandler(req,res);
  res.writeHead(200,{'Content-Type':'text/javascript','Cross-Origin-Opener-Policy':'same-origin','Cross-Origin-Embedder-Policy':'require-corp','Cross-Origin-Resource-Policy':'same-origin','Cache-Control':'no-store'});res.end(body);
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const base=`http://127.0.0.1:${server.address().port}`;
const output=new URL('../test-results/',import.meta.url);await mkdir(output,{recursive:true});
let browser;
try {
  browser=await chromium.launch({channel:process.env.BROWSER_CHANNEL||'chrome',headless:true});
  const page=await browser.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));page.setDefaultTimeout(180000);
  await page.addInitScript(()=>{
    window.__cpuAudit=new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT*15));const NativeWorker=window.Worker;
    window.Worker=class extends NativeWorker{postMessage(data,...args){return super.postMessage({...data,__cpuAudit:window.__cpuAudit.buffer},...args);}};
  });
  await page.goto(base+'/split-reads/');await page.waitForFunction(()=>window.napSplit);
  const device=await page.evaluate(()=>({cores:navigator.hardwareConcurrency||2,ram:navigator.deviceMemory||null}));
  const splitRun=async (mode,fileCount=24,gzip=false,concurrency=1)=>page.evaluate(async ({mode,fileCount,gzip,concurrency})=>{
    window.__cpuAudit.fill(0);const began=performance.now();
    const [gz,primerText,sampleText]=await Promise.all([fetch('../examples/raw-A.fastq.gz').then(r=>r.blob()),fetch('../examples/primer.fa').then(r=>r.text()),fetch('../examples/sample.txt').then(r=>r.text())]);
    const template=await new Response(gz.stream().pipeThrough(new DecompressionStream('gzip'))).text();
    let files=Array.from({length:24},(_,index)=>new File([Array.from({length:50},(_,copy)=>template.replace(/^(@\S+)/gm,`$1_file${index}_copy${copy}`)).join('')],`reads-${index}.fq`));
    if(fileCount===1){let file=new File(files,'reads-single.fq');if(gzip)file=new File([await new Response(file.stream().pipeThrough(new CompressionStream('gzip'))).blob()],'reads-single.fq.gz');files=[file];window.__singleInputs={fastqFiles:files,primerFile:new File([primerText],'primer.fa'),sampleFile:new File([sampleText],'sample.txt')};}
    if(fileCount===2){
      const first=new File(files.slice(0,7),'reads-first.fq');
      const second=new Blob(files.slice(7));
      const compressed=await new Response(second.stream().pipeThrough(new CompressionStream('gzip'))).blob();
      files=[first,new File([compressed],'reads-second.fq.gz')];
    }
    if(fileCount==='tail') {
      const long=new File(files.slice(0,12),'reads-long.fq');
      const shortCount=Math.max(3,navigator.hardwareConcurrency||2);
      files=[long,...Array.from({length:shortCount},(_,index)=>new File([template.replace(/^(@\S+)/gm,`$1_short${index}`)],`reads-short-${index}.fq`))];
    }
    const {fileParallelPlan}=await import('../shared/parallel-settings.mjs');
    const plan=fileParallelPlan({parallelMode:mode,parallelCount:concurrency},files,{jobs:24});
    const progress=[],original=window.demultiplexer.onProgress;
    window.demultiplexer.onProgress=p=>{
      original(p);
      progress.push({fraction:p.fraction||0,activeBatches:p.activeBatches,fileCount:p.fileCount,files:p.files?.length,totalReads:p.totalReads,
        completedFiles:p.completedFiles,longFileBatches:p.files?.[0]?.activeBatches,label:document.getElementById('progress-label').textContent});
    };
    const result=await window.demultiplexer.run({fastqFiles:files,primerText,sampleText,options:{parallelMode:mode,concurrency},diagnostics:true});
    window.demultiplexer.onProgress=original;
    const report=JSON.parse(await (await window.demultiplexer.readFile('run.json')).text());
    const names=result.files.filter(f=>/^output\//.test(f.name)||['assignments.tsv','sample-counts.tsv'].includes(f.name)).map(f=>f.name);
    const science=await Promise.all(names.map(async name=>[name,await (await window.demultiplexer.readFile(name)).text()]));
    const hash=[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(science))))].map(v=>v.toString(16).padStart(2,'0')).join('');
    return {elapsedMs:performance.now()-began,plan,execution:report.execution,summary:report.summary,progress,totalReads:report.summary.totalReads,hash,native:[...window.__cpuAudit]};
  },{mode,fileCount,gzip,concurrency});
  const splitAuto=await splitRun('auto');
  assert.equal(splitAuto.execution.maxActiveFiles,splitAuto.plan.limit);assert.equal(splitAuto.execution.requested,device.cores);
  assert.ok(splitAuto.native[1]>=Math.min(2,splitAuto.plan.limit));assert.equal(splitAuto.native[0],0);
  console.log(`PASS split automatic: CPU ${device.cores}, file jobs ${splitAuto.execution.maxActiveFiles}, native overlap ${splitAuto.native[1]}, ${splitAuto.totalReads} reads`);
  const splitSerial=await splitRun('manual');assert.equal(splitSerial.hash,splitAuto.hash);assert.equal(splitSerial.native[1],1);
  splitFailure=true;const splitRetry=await splitRun('auto');assert.equal(splitRetry.hash,splitAuto.hash);assert.equal(splitRetry.execution.memoryRetries,1);assert.ok(splitRetry.execution.concurrency<splitRetry.execution.initialLimit);splitFailure=false;
  console.log('PASS split serial/automatic/retried output hashes match; real allocation error reduces file concurrency');
  const singleAuto=await splitRun('auto',1),singleSerial=await splitRun('manual',1),singleGzip=await splitRun('auto',1,true);
  for(const report of [singleAuto,singleSerial,singleGzip]) {
    assert.equal(report.hash,splitAuto.hash);assert.equal(report.summary.completedFiles,1);assert.equal(report.execution.files.length,1);
    assert.equal(report.execution.batchCount,24);assert.ok(report.execution.maxBufferedReads<=report.execution.initialLimit*300);
    assert.ok(report.progress.every((p,i)=>!i||p.fraction>=report.progress[i-1].fraction));
    assert.ok(report.progress.filter(p=>p.activeBatches!==undefined).every(p=>p.fileCount===1&&p.files===1));
  }
  assert.equal(singleAuto.execution.maxActiveBatches,singleAuto.plan.limit);assert.ok(singleAuto.native[1]>=Math.min(2,singleAuto.plan.limit));
  assert.equal(singleSerial.native[1],1);assert.ok(singleAuto.progress.some(p=>p.activeBatches>1&&p.label.includes('バッチ')));
  splitFailure=true;const singleRetry=await splitRun('auto',1);splitFailure=false;
  assert.equal(singleRetry.hash,splitAuto.hash);assert.equal(singleRetry.execution.memoryRetries,1);assert.ok(singleRetry.execution.concurrency<singleRetry.execution.initialLimit);
  console.log(`PASS single FASTQ: 7200 reads / 24 batches of 300, ${singleAuto.execution.maxActiveBatches} concurrent batch jobs, native overlap ${singleAuto.native[1]}, buffered reads <= ${singleAuto.execution.initialLimit*300}`);
  console.log('PASS single FASTQ serial/parallel/gzip/allocation-retry outputs match multi-file outputs exactly');
  const fewFiles=await splitRun('auto',2);
  assert.equal(fewFiles.hash,splitAuto.hash);
  assert.deepEqual(fewFiles.execution.files.map(file=>file.totalReads),[2100,5100]);
  assert.equal(fewFiles.summary.completedFiles,2);
  if(device.cores>=2){
    assert.equal(fewFiles.execution.mode,'batches');
    assert.equal(fewFiles.execution.batchCount,24);
    assert.equal(fewFiles.execution.maxActiveBatches,fewFiles.execution.initialLimit);
    assert.ok(fewFiles.execution.maxBufferedReads<=fewFiles.execution.initialLimit*300);
    assert.ok(fewFiles.progress.filter(p=>p.activeBatches!==undefined).every(p=>p.fileCount===2&&p.files===2));
    assert.ok(fewFiles.progress.every((p,i)=>!i||p.fraction>=fewFiles.progress[i-1].fraction));
    if(fewFiles.execution.initialLimit>2){
      assert.ok(fewFiles.native[1]>2,'The actual BLAST overlap should exceed the two-file count');
      assert.ok(fewFiles.progress.some(p=>p.activeBatches>2));
    }
  }
  console.log(`PASS two unequal FASTQ/FASTQ.gz inputs: ${fewFiles.execution.maxActiveBatches ?? fewFiles.execution.maxActiveFiles} concurrent jobs with identical output`);
  const tailParallel=await splitRun('manual','tail',false,3),tailSerial=await splitRun('manual','tail');
  assert.ok(tailParallel.summary.completedFiles>device.cores,'The input starts with more files than CPU cores');
  assert.equal(tailParallel.hash,tailSerial.hash);
  if(tailParallel.execution.initialLimit>1) {
    assert.ok(tailParallel.progress.filter(p=>p.completedFiles===0).every(p=>(p.longFileBatches||0)<=1));
    assert.ok(tailParallel.progress.some(p=>p.completedFiles>0&&p.longFileBatches>=2),'Idle slots split the long file after shorter files finish');
  }
  console.log('PASS split scheduling shares the long remaining FASTQ across slots and preserves serial output');
  await page.evaluate(()=>window.napSplit.setInputs(window.__singleInputs));await page.waitForFunction(()=>!document.getElementById('split').disabled);
  await page.locator('#split').click();await page.waitForFunction(()=>window.napSplit.state.busy&&document.getElementById('progress-label').textContent.includes('バッチ'));
  await page.locator('#cancel').click();await page.waitForFunction(()=>!window.napSplit.state.busy);assert.equal(await page.evaluate(()=>window.napSplit.state.files.length),0);
  await page.locator('#split').click();await page.waitForFunction(()=>!window.napSplit.state.busy&&window.napSplit.state.files.length===2);
  assert.equal(await page.locator('#file-progress tbody tr').count(),1);assert.equal(await page.locator('#progress').evaluate(p=>p.value),1);
  const uiReport=await page.evaluate(async()=>JSON.parse(await (await window.demultiplexer.readFile('run.json')).text()));
  assert.equal(uiReport.summary.completedFiles,1);assert.equal(uiReport.execution.maxActiveBatches,singleAuto.plan.limit);assert.equal(uiReport.summary.assignedReads,7200);
  await page.screenshot({path:fileURLToPath(new URL('single-fastq-batches.png',output)),fullPage:true});
  console.log('PASS single-file UI: batch progress, one input row, completion at 100%, cancel/restart');
  await page.goto(base+'/get-consensus/');await page.waitForFunction(()=>window.napConsensus);
  const consensusRun=async mode=>page.evaluate(async mode=>{
    window.__cpuAudit.fill(0);const started=performance.now();
    const expected=await fetch('../examples/expected.json').then(r=>r.json());
    const files=Array.from({length:24},(_,index)=>{const seq=expected.samples[index%2].sequence;return new File([Array.from({length:200},(_,n)=>`@read${n}\n${seq}\n+\n${'I'.repeat(seq.length)}\n`).join('')],`sample${index}.fq`);});
    const {fileParallelPlan}=await import('../shared/parallel-settings.mjs');const plan=fileParallelPlan({parallelMode:mode,parallelCount:1},files,{readsInMemory:true});
    window.napConsensus.setFiles(files);const select=document.querySelector('[name=parallelMode]');select.value=mode;select.dispatchEvent(new Event('change'));
    if(mode==='manual')document.querySelector('[name=parallelSamples]').value='1';
    document.querySelector('[name=maxReads]').value='3';document.querySelector('[name=haplotypes]').checked=false;document.getElementById('start').click();
    const result=await new Promise((resolve,reject)=>{const timer=setInterval(()=>{if(window.getConsensus.busy)return;clearInterval(timer);window.getConsensus.result?resolve(window.getConsensus.result):reject(Error(document.getElementById('status').textContent));},50);});
    const text=await result.files.get('all.cnt.seq.qual.txt').text();
    const hash=[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text)))].map(v=>v.toString(16).padStart(2,'0')).join('');
    return {elapsedMs:performance.now()-started,plan,concurrency:result.manifest.concurrency,hash,native:[...window.__cpuAudit]};
  },mode);
  const consensusAuto=await consensusRun('auto');assert.equal(consensusAuto.concurrency.samplePeak,consensusAuto.plan.limit);assert.equal(consensusAuto.concurrency.blastPeak,consensusAuto.plan.limit);assert.equal(consensusAuto.concurrency.requested,device.cores);
  assert.ok(consensusAuto.native[1]>=Math.min(2,consensusAuto.plan.limit));assert.equal(consensusAuto.native[0],0);
  console.log(`PASS consensus automatic: CPU ${device.cores}, sample jobs ${consensusAuto.concurrency.samplePeak}, BLAST jobs ${consensusAuto.concurrency.blastPeak}, native overlap ${consensusAuto.native[1]}`);
  const consensusSerial=await consensusRun('manual');assert.equal(consensusAuto.hash,consensusSerial.hash);assert.equal(consensusSerial.native[1],1);
  console.log('PASS consensus automatic and serial TXT files match exactly');

  const mafftRun=(parallelSamples,fileCount=1,cancelDuringAlignment=false)=>page.evaluate(async ({parallelSamples,fileCount,cancelDuringAlignment})=>{
    const { fileParallelPlan }=await import('../shared/parallel-settings.mjs');
    const { getWorkerMemory }=await import('../shared/worker-host.mjs');
    const clusterCount=4, clusterSize=16, length=800, bases='ACGT';
    let seed=937;
    const files=Array.from({length:fileCount},(_,sample)=>{
      const clusters=Array.from({length:clusterCount},(_,cluster)=>{
        const original=Array.from({length},()=>{
          seed^=seed<<13;seed^=seed>>>17;seed^=seed<<5;
          return bases[seed>>>30];
        });
        return Array.from({length:clusterSize},(_,read)=>{
          const sequence=original.slice(),position=read*29;
          sequence[position]=bases[(bases.indexOf(sequence[position])+1)%4];
          return `@s${sample}_c${cluster}_r${read}\n${sequence.join('')}\n+\n${'I'.repeat(length)}\n`;
        }).join('');
      });
      return new File(clusters,`mafft-${sample}.fq`);
    });
    const plan=fileParallelPlan({parallelMode:'manual',parallelCount:parallelSamples},files,{readsInMemory:true,jobs:clusterCount*fileCount});
    const started=performance.now();
    window.__cpuAudit.fill(0);
    window.napConsensus.setFiles(files);
    const mode=document.querySelector('[name=parallelMode]');mode.value='manual';mode.dispatchEvent(new Event('change'));
    document.querySelector('[name=parallelSamples]').value=String(parallelSamples);
    document.querySelector('[name=maxReads]').value=String(clusterSize);
    document.querySelector('[name=haplotypes]').checked=false;
    document.getElementById('start').click();
    if(cancelDuringAlignment) {
      return new Promise((resolve,reject)=>{
        const timer=setInterval(()=>{
          if(!window.getConsensus.busy) {
            clearInterval(timer);reject(Error('The fixture finished before concurrent MAFFT could be cancelled'));return;
          }
          const nativePeak=Atomics.load(window.__cpuAudit,5);
          if(nativePeak<Math.min(2,plan.limit))return;
          clearInterval(timer);document.getElementById('cancel').click();
          resolve({nativePeak,busy:window.getConsensus.busy,hasResult:Boolean(window.getConsensus.result),remainingWorkers:getWorkerMemory().workers});
        },10);
      });
    }
    const result=await new Promise((resolve,reject)=>{
      const timer=setInterval(()=>{
        if(window.getConsensus.busy)return;
        clearInterval(timer);
        window.getConsensus.result?resolve(window.getConsensus.result):reject(Error(document.getElementById('status').textContent));
      },50);
    });
    const elapsedMs=performance.now()-started;
    const artifacts=await Promise.all([...result.files]
      .filter(([name])=>/^(output-consensus|output-all|all\.cnt)/.test(name) && !name.endsWith('.html'))
      .map(async ([name,blob])=>[name,[...new Uint8Array(await crypto.subtle.digest('SHA-256',await blob.arrayBuffer()))].map(v=>v.toString(16).padStart(2,'0')).join('')]));
    return {elapsedMs,plan,samples:result.manifest.samples,concurrency:result.manifest.concurrency,artifacts,
      native:[...window.__cpuAudit.slice(0,3)],mafft:[...window.__cpuAudit.slice(4)],remainingWorkers:getWorkerMemory().workers};
  },{parallelSamples,fileCount,cancelDuringAlignment});
  const mafftSerial=await mafftRun(1),mafftParallel=await mafftRun(4),mafftMultiple=await mafftRun(2,2);
  assert.deepEqual(mafftSerial.samples.map(sample=>sample.round1),[4]);
  assert.deepEqual(mafftParallel.samples,mafftSerial.samples);
  assert.equal(mafftSerial.artifacts.filter(([name])=>/^output-consensus-alignments\/.*\.fasta\.mafft$/.test(name)).length,4);
  assert.deepEqual(mafftParallel.artifacts,mafftSerial.artifacts,'Cluster alignments and scientific outputs match in the original file order');
  assert.equal(mafftSerial.mafft[1],1);
  assert.ok(mafftParallel.mafft[1]>=Math.min(2,mafftParallel.plan.limit),'A single FASTQ runs independent native MAFFT jobs at the same time');
  assert.deepEqual(mafftMultiple.samples.map(sample=>sample.round1),[4,4]);
  assert.equal(mafftMultiple.concurrency.samplePeak,mafftMultiple.plan.limit);
  for(const report of [mafftSerial,mafftParallel,mafftMultiple]) {
    assert.equal(report.concurrency.alignmentLimit,report.plan.limit);
    assert.ok(report.concurrency.alignmentPeak>=Math.min(2,report.plan.limit));
    assert.ok(report.concurrency.alignmentPeak<=report.concurrency.alignmentLimit);
    assert.ok(report.native[1]<=report.plan.limit,'All native jobs share the CPU/memory limit');
    assert.ok(report.mafft[2]>0);
    assert.equal(report.native[0],0);assert.equal(report.mafft[0],0);
    assert.equal(report.remainingWorkers,0);
  }
  console.log(`PASS clustered MAFFT overlaps ${mafftParallel.mafft[1]} native calls in one FASTQ (${Math.round(mafftSerial.elapsedMs)} ms serial, ${Math.round(mafftParallel.elapsedMs)} ms parallel); saved outputs match serial and ${mafftMultiple.concurrency.samplePeak} sample workers share a cap`);
  const mafftCancelled=await mafftRun(4,1,true);
  assert.equal(mafftCancelled.busy,false);assert.equal(mafftCancelled.hasResult,false);assert.equal(mafftCancelled.remainingWorkers,0);
  console.log('PASS cancelling an active clustered MAFFT run releases every worker');

  const blastRun=(parallelSamples,fileCount=1,cancelDuringBlast=false)=>page.evaluate(async ({parallelSamples,fileCount,cancelDuringBlast})=>{
    const { fileParallelPlan }=await import('../shared/parallel-settings.mjs');
    const { getWorkerMemory }=await import('../shared/worker-host.mjs');
    const batchSize=300, length=1200, bases='ACGT';
    let seed=1093;
    const files=Array.from({length:fileCount},(_,sample)=>{
      const sequence=Array.from({length},()=>{
        seed^=seed<<13;seed^=seed>>>17;seed^=seed<<5;
        return bases[seed>>>30];
      }).join('');
      // Keep all queries distinct so the native overlap test still exercises eight batches.
      const suffix=`${sequence.slice(6)}\n+\n${'I'.repeat(length)}\n`;
      const reads=Array.from({length:sample ? batchSize : 8*batchSize},(_,read)=>{
        const prefix=Array.from({length:6},(_,i)=>bases[(read>>(2*i))&3]).join('');
        return `@blast${sample}_${read}\n${prefix}${suffix}`;
      });
      return new File(reads,`blast-${sample}.fq`);
    });
    const plan=fileParallelPlan({parallelMode:'manual',parallelCount:parallelSamples},files,{jobs:Infinity});
    const started=performance.now();
    const audit=window.__cpuAudit;audit.fill(0);
    window.napConsensus.setFiles(files);
    const mode=document.querySelector('[name=parallelMode]');mode.value='manual';mode.dispatchEvent(new Event('change'));
    document.querySelector('[name=parallelSamples]').value=String(parallelSamples);
    document.querySelector('[name=maxReads]').value='3';
    document.querySelector('[name=batchSize]').value=String(batchSize);
    document.querySelector('[name=haplotypes]').checked=false;
    const label=document.getElementById('consensus-progress-value');
    let blastStarted,blastFinished;
    const observer=new MutationObserver(()=>{
      if(label.textContent.endsWith('· BLAST集計')) blastStarted??=performance.now();
      else if(blastStarted!==undefined) blastFinished??=performance.now();
    });
    if(!cancelDuringBlast) observer.observe(label,{childList:true});
    document.getElementById('start').click();
    if(cancelDuringBlast){
      return new Promise((resolve,reject)=>{
        const timer=setInterval(()=>{
          if(!window.getConsensus.busy){
            clearInterval(timer);reject(Error('The fixture finished before BLAST could be cancelled'));return;
          }
          if(Atomics.load(audit,8)<1 || Atomics.load(audit,9)<Math.min(2,plan.limit))return;
          clearInterval(timer);document.getElementById('cancel').click();
          resolve({busy:window.getConsensus.busy,hasResult:Boolean(window.getConsensus.result),remainingWorkers:getWorkerMemory().workers});
        },10);
      });
    }
    const result=await new Promise((resolve,reject)=>{
      const timer=setInterval(()=>{
        if(window.getConsensus.busy)return;
        clearInterval(timer);observer.disconnect();
        window.getConsensus.result?resolve(window.getConsensus.result):reject(Error(document.getElementById('status').textContent));
      },50);
    });
    const elapsedMs=performance.now()-started;
    const intermediateFiles=[...result.files.keys()].filter(name=>/^work(?:-blast)?\//.test(name)||name.endsWith('.blastn'));
    const artifacts=await Promise.all([...result.files]
      .filter(([name])=>/^all\.cnt.*\.txt$/.test(name))
      .map(async ([name,blob])=>[name,[...new Uint8Array(await crypto.subtle.digest('SHA-256',await blob.arrayBuffer()))].map(v=>v.toString(16).padStart(2,'0')).join('')]));
    const countsTable=await result.files.get('all.cnt.txt').text();
    const [countHeader,...countRows]=countsTable.trimEnd().split('\n').map(line=>line.split('\t').slice(1));
    const countTotals=Object.fromEntries(countHeader.map((name,index)=>[name,countRows.reduce((sum,row)=>sum+Number(row[index]),0)]));
    return {elapsedMs,blastElapsedMs:blastFinished-blastStarted,plan,samples:result.manifest.samples,concurrency:result.manifest.concurrency,artifacts,intermediateFiles,countTotals,
      blast:[...audit.slice(8,11)],longBlast:[...audit.slice(12,15)],remainingWorkers:getWorkerMemory().workers};
  },{parallelSamples,fileCount,cancelDuringBlast});
  const blastSerial=await blastRun(1),blastParallel=await blastRun(4),blastTail=await blastRun(2,2);
  assert.deepEqual(blastSerial.samples.map(sample=>sample.assigned),[2400]);
  assert.deepEqual(blastParallel.samples,blastSerial.samples);
  assert.deepEqual(blastParallel.artifacts,blastSerial.artifacts,'Saved count files match serial in the original file order');
  assert.equal(blastSerial.blast[1],1);
  assert.ok(blastParallel.longBlast[1]>=Math.min(2,blastParallel.concurrency.blastBatchLimit),'One FASTQ overlaps independent native BLAST batches');
  assert.deepEqual(blastTail.samples.map(sample=>sample.assigned),[2400,300]);
  assert.ok(blastTail.longBlast[1]>=Math.min(2,blastTail.concurrency.blastBatchLimit),'The long FASTQ uses freed slots when the short FASTQ completes');
  for(const report of [blastSerial,blastParallel,blastTail]){
    assert.deepEqual(report.intermediateFiles,[],'Intermediate output is omitted from saved results');
    assert.deepEqual(report.countTotals,Object.fromEntries(report.samples.map(sample=>[sample.name,sample.assigned])));
    assert.equal(report.blast[2],report.samples.length===1 ? 8 : 9);
    assert.ok(report.blastElapsedMs>0,'The displayed BLAST stage began and completed');
    const {blastBatchLimit,blastBatchPeak}=report.concurrency;
    assert.ok(blastBatchLimit>=1&&blastBatchLimit<=report.plan.limit,'The batch limit respects available CPU and RAM');
    assert.ok(report.blast[1]<=blastBatchPeak&&blastBatchPeak<=blastBatchLimit,'Independent samples share the global native BLAST cap');
    assert.equal(report.blast[0],0);
    assert.equal(report.remainingWorkers,0);
  }
  console.log(`PASS BLAST overlaps ${blastParallel.longBlast[1]} native calls in one FASTQ (BLAST stage ${Math.round(blastSerial.blastElapsedMs)} ms serial, ${Math.round(blastParallel.blastElapsedMs)} ms parallel), identical saved counts and tail slot reuse without intermediate files`);
  const blastCancelled=await blastRun(4,1,true);
  assert.equal(blastCancelled.busy,false);assert.equal(blastCancelled.hasResult,false);assert.equal(blastCancelled.remainingWorkers,0);
  console.log('PASS cancelling an active BLAST batch run releases every worker');

  const abundanceWorkers=[];
  const recordWorker=worker=>{if(worker.url().endsWith('/abundance-worker.mjs')) abundanceWorkers.push(worker);};
  page.on('worker',recordWorker);
  const abundance=await page.evaluate(async()=>{
    const {clusterAbundance}=await import('./app/abundance-clustering.mjs');
    const {getWorkerMemory}=await import('../shared/worker-host.mjs');
    const bases='ACGT', length=900;
    let state=234;
    const sequence=Array.from({length},()=>{
      state=(Math.imul(1664525,state)+1013904223)>>>0;
      return bases[state>>>30];
    });
    const rows=Array.from({length:105},(_,index)=>{
      const seq=sequence.slice();
      for(let position=index;position<length;position+=113) seq[position]=bases[(bases.indexOf(seq[position])+1)%4];
      return {id:`row_${index}`,seq:seq.join(''),qual:'I'.repeat(length),counts:[20-index%7,10-index%3]};
    });
    rows.push({id:'different',seq:'T'.repeat(length),qual:'I'.repeat(length),counts:[1,1]});
    const unitRows=[
      [27,21,19,16,21,22], [7,19,27,24,19,18], [7,19,27,24,19,18], [13,19,21,24,19,18],
    ].map((counts,index)=>({id:`simulation_${index}`,seq:'ACGT'.repeat(10),qual:'I'.repeat(40),counts}));
    const options={minIdentity:90,alpha:.01};
    const compare=async(input, sampleCount, parallelLimit)=>{
      const started=performance.now();
      let peakMonteCarlo=0;
      const result=await clusterAbundance(input,sampleCount,{...options,parallelLimit,onProgress:(_done,_total,info)=>{peakMonteCarlo=Math.max(peakMonteCarlo,info.monteCarloWorkers||0);}});
      return {elapsedMs:performance.now()-started,summary:result.summary,execution:result.execution,
        rows:result.rows,decisions:await result.decisions.text(),peakMonteCarlo,remainingWorkers:getWorkerMemory().workers};
    };
    const serial=await compare(rows,2,1), parallel=await compare(rows,2,4);
    const simulationSerial=await compare(unitRows,6,1), simulationParallel=await compare(unitRows,6,4);
    const beforeFailure=globalThis.Worker;
    let fallback;
    try {
      globalThis.Worker=class extends beforeFailure {
        constructor(url, init) {
          if(String(url).endsWith('/abundance-worker.mjs')) throw Error('Simulated abundance Worker startup failure');
          super(url,init);
        }
      };
      fallback=await compare(unitRows,6,4);
    } finally {globalThis.Worker=beforeFailure;}
    const controller=new AbortController();
    const cancelled=clusterAbundance(rows,2,{...options,parallelLimit:4,signal:controller.signal}).then(()=>false,error=>error.name==='AbortError');
    setTimeout(()=>controller.abort(),0);
    return {serial,parallel,simulationSerial,simulationParallel,fallback,cancelled:await cancelled,remainingWorkers:getWorkerMemory().workers};
  });
  page.off('worker',recordWorker);
  for(const [baseline,compared] of [[abundance.serial,abundance.parallel],[abundance.simulationSerial,abundance.simulationParallel],[abundance.simulationSerial,abundance.fallback]]) {
    assert.deepEqual(compared.rows,baseline.rows);
    assert.deepEqual(compared.summary,baseline.summary);
    assert.equal(compared.decisions,baseline.decisions);
    assert.equal(compared.remainingWorkers,0);
  }
  assert.equal(abundance.serial.summary.clusters,2);
  assert.equal(abundance.parallel.execution.peak,4);
  assert.ok(abundanceWorkers.length>=4);
  assert.equal(abundance.simulationParallel.summary.simulatedTests,3);
  assert.ok(abundance.simulationParallel.execution.peak>=2);
  assert.ok(abundance.simulationParallel.peakMonteCarlo>=2,'Multiple Monte Carlo workers must be active concurrently');
  const simulatedDecisions=abundance.simulationParallel.decisions.trimEnd().split('\n').map(line=>line.split('\t')).filter(row=>row[12]==='monte_carlo');
  assert.deepEqual(simulatedDecisions.map(row=>[row[1],...row.slice(11)]),[
    ['simulation_1','0.00905990940090599','monte_carlo','100000','0.01','keep'],
    ['simulation_2','0.00918990810091899','monte_carlo','100000','0.01','keep'],
    ['simulation_3','0.2521747825217478','monte_carlo','10000','0.01','merge'],
  ]);
  assert.equal(abundance.fallback.execution.fallback,true);
  assert.equal(abundance.cancelled,true);
  assert.equal(abundance.remainingWorkers,0);
  console.log(`PASS deterministic abundance decisions, concurrent Monte Carlo, startup fallback and cancellation (${Math.round(abundance.simulationSerial.elapsedMs)} ms serial, ${Math.round(abundance.simulationParallel.elapsedMs)} ms parallel for Monte Carlo)`);
  assert.deepEqual(errors,[]);
  const abundanceTimings={serialMs:abundance.serial.elapsedMs,parallelMs:abundance.parallel.elapsedMs,peak:abundance.parallel.execution.peak,
    simulationSerialMs:abundance.simulationSerial.elapsedMs,simulationParallelMs:abundance.simulationParallel.elapsedMs,simulationPeak:abundance.simulationParallel.peakMonteCarlo};
  await writeFile(new URL('cpu-parallel-report.json',output),JSON.stringify({testedAt:new Date().toISOString(),device,browser:browser.version(),splitAuto,splitSerial,splitRetry,singleAuto,singleSerial,singleGzip,singleRetry,fewFiles,tailParallel,tailSerial,uiReport,consensusAuto,consensusSerial,mafftSerial,mafftParallel,mafftMultiple,mafftCancelled,blastSerial,blastParallel,blastTail,blastCancelled,abundanceTimings,errors},null,2)+'\n');
} finally {await browser?.close();await new Promise(resolve=>server.close(resolve));}
