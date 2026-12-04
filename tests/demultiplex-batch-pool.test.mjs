import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import { runFileBatches } from '../public/split-reads/app/demultiplex-batch-pool.mjs';
const text=Array.from({length:103},(_,i)=>`@read${i%4} qs:f:${i%10}\nACGTACGT\n+\nIIIIIIII\n`).join('');
const environment={hardwareConcurrency:8,deviceMemory:32},options={parallelMode:'manual',concurrency:3,batchSize:10};
const runSingleFileBatches=({file,...settings})=>runFileBatches({files:[file],...settings});
function slots({failure=false,permanent=false}={}) {
  let created=0,disposed=0,active=0,peak=0,failed=false;
  const attempts=[];
  return {get state(){return {created,disposed,active,peak,attempts};},createSlot:()=>{
    created++;const slotIndex=created;let rejectRunning;
    return {initialize:async()=>{await setTimeout(slotIndex===1?20:1);},dispose:()=>{disposed++;rejectRunning?.(Error('Disposed'));},run:async(file,notify)=>{
      const contents=await file.text(),count=contents.trimEnd().split('\n').length/4;attempts.push(file.name);
      active++;peak=Math.max(peak,active);
      notify({inputReads:count,totalReads:Math.floor(count/2),assignedReads:Math.floor(count/2),segments:Math.floor(count/2)});
      try {
        await new Promise((resolve,reject)=>{rejectRunning=reject;setTimeout(/\.part1\.fq$/.test(file.name)?15:4).then(resolve);});
        if((failure||permanent)&&!failed){failed=true;throw Error(permanent?'Invalid result':'WebAssembly.Memory(): could not allocate memory');}
        notify({totalReads:count,assignedReads:count,segments:count});
        return {contents,summary:{totalReads:count,assignedReads:count,segments:count,batches:1}};
      } finally {active--;rejectRunning=null;}
    }};
  }};
}
test('one FASTQ streams bounded batches into parallel slots, preserving names, qualities, order and read-based progress',async()=>{
  const tools=slots(),progress=[];
  const result=await runSingleFileBatches({file:new File([text],'one.fq'),options,environment,createSlot:tools.createSlot,onProgress:p=>progress.push(p)});
  assert.equal(result.results.map(r=>r.contents).join(''),text);
  assert.equal(tools.state.peak,3);assert.equal(tools.state.created,3);assert.equal(tools.state.disposed,3);
  assert.equal(result.execution.batchCount,11);assert.equal(result.execution.maxActiveBatches,3);assert.equal(result.execution.maxActiveFiles,1);
  assert.equal(result.execution.completedFiles,1);assert.equal(result.execution.files.length,1);
  assert.ok(result.execution.maxBufferedReads<=30);assert.ok(result.execution.maxBufferedReads>=10);
  assert.equal(result.execution.maxReadLength,8);assert.equal(progress.at(-1).fraction,1);
  assert.ok(progress.every(p=>p.fileCount===1&&p.files.length===1));
  assert.ok(progress.filter(p=>p.phase==='counting').every(p=>p.fraction===0));
  assert.ok(progress.some(p=>p.activeBatches===3&&p.totalReads===0),'Starting jobs alone must not advance progress');
  assert.ok(progress.some(p=>p.totalReads>0&&p.fraction>0&&p.fraction<1));
  assert.ok(progress.every((p,i)=>!i||p.fraction>=progress[i-1].fraction));
});
test('concatenated gzip is counted and streamed once into the same ordered batch outputs',async()=>{
  const gz=Buffer.concat([gzipSync(text.slice(0,127)),gzipSync(text.slice(127))]);
  const tools=slots(),result=await runSingleFileBatches({file:new File([gz],'one.fq.gz'),options,environment,createSlot:tools.createSlot});
  assert.equal(result.results.map(r=>r.contents).join(''),text);
  assert.equal(result.execution.files[0].totalReads,103);assert.equal(result.execution.files[0].consumed,gz.length);
  assert.ok(result.execution.maxBufferedReads<=30);
});
test('multiple FASTQs share batch slots past the file count and merge in input order',async()=>{
  const other=text.replaceAll('ACGTACGT','CACACACA').split('\n').slice(0,116).join('\n')+'\n';
  const files=[new File([text],'shared.fq'),new File([gzipSync(other)],'shared.fq.gz'),new File([],'empty.fq')];
  const tools=slots(),progress=[];
  const result=await runFileBatches({files,options:{...options,concurrency:4},environment,createSlot:tools.createSlot,onProgress:p=>progress.push(p)});
  assert.equal(result.results.map(r=>r.contents).join(''),text+other);
  assert.equal(tools.state.peak,4);
  assert.equal(result.execution.batchCount,14);
  assert.equal(result.execution.maxActiveBatches,4);
  assert.equal(result.execution.maxActiveFiles,2);
  assert.equal(result.execution.completedFiles,3);
  assert.deepEqual(result.execution.files.map(file=>[file.state,file.totalReads,file.consumed]),[
    ['complete',103,files[0].size],['complete',29,files[1].size],['complete',0,0],
  ]);
  assert.ok(result.execution.maxBufferedReads<=40);
  assert.ok(progress.some(p=>p.activeFiles===2&&p.activeBatches===4));
  assert.ok(progress.every((p,i)=>!i||p.fraction>=progress[i-1].fraction));
  const partlyProcessed=progress.find(p=>p.phase==='processing'&&p.files[0].fraction!==p.files[1].fraction);
  assert.ok(partlyProcessed);
  const expected=partlyProcessed.files.reduce((sum,file)=>sum+file.fraction*Math.max(1,file.size),0)/(files[0].size+files[1].size+1);
  assert.equal(partlyProcessed.fraction,expected);
});
test('idle slots move to the last FASTQ after starting with more files than CPU cores',{timeout:5000},async()=>{
  const short=text.split('\n').slice(0,20).join('\n')+'\n';
  const files=[new File([text],'long.fq'),...Array.from({length:4},(_,index)=>new File([short],`short-${index}.fq`))];
  const tools=slots(),progress=[];
  let finishShort,finishLong;
  const shortGate=new Promise(resolve=>{finishShort=resolve;});
  const longGate=new Promise(resolve=>{finishLong=resolve;});
  const result=await runFileBatches({files,options,environment:{...environment,hardwareConcurrency:3},
    createSlot(){
      const slot=tools.createSlot();
      return {...slot,async run(file,notify){
        await (file.name.startsWith('long.fq.') ? longGate : shortGate);
        return slot.run(file,notify);
      }};
    },
    onProgress(p){
      progress.push(p);
      // Observe the initial file lanes before allowing short files to finish.
      if(p.activeFiles===3)finishShort();
      // Keep the long source busy until it claims all three lanes in the tail.
      if(p.completedFiles===4&&p.files[0].activeBatches===3)finishLong();
    },
  });
  assert.equal(result.results.map(batch=>batch.contents).join(''),text+short.repeat(4));
  assert.equal(result.execution.maxActiveFiles,3);
  assert.equal(result.execution.maxActiveBatches,3);
  assert.ok(progress.some(p=>p.completedFiles===0&&p.files[0].activeBatches===1));
  assert.ok(progress.filter(p=>p.completedFiles<2).every(p=>p.files.every(file=>file.activeBatches<=1)));
  assert.ok(progress.some(p=>p.completedFiles===4&&p.files[0].activeBatches===3));
  assert.ok(result.execution.maxBufferedReads<=3*options.batchSize);
  assert.ok(progress.every((p,i)=>!i||p.fraction>=progress[i-1].fraction));
});
test('a FASTQ begins splitting while another input is still being counted',async()=>{
  const shortText=text.split('\n').slice(0,4).join('\n')+'\n';
  const long=new File([text],'long.fq'),short=new File([shortText],'short.fq');
  let unblock,opened=0,shortStarted=false;
  const gate=new Promise(resolve=>{unblock=resolve;});
  const delayed={name:long.name,size:long.size,slice:(...args)=>long.slice(...args),stream(){
    if(++opened>1)return long.stream();
    return new ReadableStream({async start(controller){await gate;controller.enqueue(new TextEncoder().encode(text));controller.close();}});
  }};
  const tools=slots();
  const createSlot=()=>{
    const slot=tools.createSlot();
    return {...slot,run(file,notify){
      if(file.name.startsWith('short.fq')){shortStarted=true;unblock();}
      return slot.run(file,notify);
    }};
  };
  const deadline=globalThis.setTimeout(unblock,1000);
  const progress=[];
  let result;
  try { result=await runFileBatches({files:[delayed,short],options,environment,createSlot,onProgress:p=>progress.push(p)}); }
  finally { clearTimeout(deadline); }
  assert.ok(shortStarted);
  assert.ok(progress.some(p=>p.files[0].phase==='counting'&&p.files[1].activeBatches===1));
  assert.equal(opened,2);
  assert.equal(result.execution.completedFiles,2);
});
test('batch allocation retry keeps its input and output position, reduces parallelism and releases every slot',async()=>{
  const tools=slots({failure:true}),progress=[];
  const result=await runSingleFileBatches({file:new File([text],'one.fq'),options:{...options,concurrency:4},environment,createSlot:tools.createSlot,retryDelay:0,onProgress:p=>progress.push(p)});
  assert.equal(result.results.map(r=>r.contents).join(''),text);
  assert.equal(result.execution.concurrency,2);assert.equal(result.execution.memoryRetries,1);
  assert.equal(tools.state.attempts.length,12);assert.equal(tools.state.created,tools.state.disposed);
  assert.ok(result.execution.maxBufferedReads<=40);assert.ok(progress.every((p,i)=>!i||p.fraction>=progress[i-1].fraction));
});
test('permanent batch failure drains peers and closes all slots; invalid or empty FASTQ launches no slots',async()=>{
  const tools=slots({permanent:true});
  await assert.rejects(runSingleFileBatches({file:new File([text],'one.fq'),options,environment,createSlot:tools.createSlot}),/Invalid result/);
  assert.equal(tools.state.active,0);assert.equal(tools.state.created,tools.state.disposed);
  for(const contents of ['',text+'@truncated\nACGT\n+\n']) {
    const unused=slots();await assert.rejects(runSingleFileBatches({file:new File([contents],'bad.fq'),options,environment,createSlot:unused.createSlot}));assert.equal(unused.state.created,0);
  }
});
test('allocation failure during the source stream does not retry at a different read offset',async()=>{
  const file=new File([text],'retry.fq'),tools=slots(),warnings=[];
  const firstRecord=text.split('\n').slice(0,4).join('\n')+'\n';
  let opens=0;
  const source={name:file.name,size:file.size,slice:(...args)=>file.slice(...args),stream(){
    if(++opens===1)return file.stream();
    let sent=false;
    return new ReadableStream({pull(controller){
      if(sent)throw Error('Array buffer allocation failed');
      sent=true;controller.enqueue(new TextEncoder().encode(firstRecord));
    }});
  }};
  await assert.rejects(runSingleFileBatches({file:source,options,environment,createSlot:tools.createSlot,onMemoryPressure:p=>warnings.push(p)}),/FASTQ 読込用のメモリー/);
  assert.equal(warnings.length,0);
  assert.equal(opens,2);
  assert.equal(tools.state.created,0);
});
test('a single small batch or a memory-limited device stays within the usable parallel budget',async()=>{
  const tools=slots(),result=await runSingleFileBatches({file:new File([text],'one.fq'),options:{...options,parallelMode:'auto',batchSize:300},environment,createSlot:tools.createSlot});
  assert.equal(result.execution.requested,8);assert.equal(result.execution.concurrency,1);assert.equal(result.execution.batchCount,1);
  const limited=slots(),budget=await runSingleFileBatches({file:new File([text],'one.fq'),options:{...options,parallelMode:'auto'},environment:{hardwareConcurrency:20,deviceMemory:1},createSlot:limited.createSlot});
  assert.equal(budget.execution.concurrency,1);assert.equal(limited.state.peak,1);
});
