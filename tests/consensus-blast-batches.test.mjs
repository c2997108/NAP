import test from 'node:test';
import assert from 'node:assert/strict';
import { ConsensusPipeline, validateOptions } from '../public/get-consensus/app/pipeline.mjs';

const options=validateOptions({batchSize:1});
const input=new File([Array.from({length:5},(_,index)=>`@r${index}\nACGT\n+\nIIII\n`).join('')],'sample.fq');
const job=file=>({file,name:'sample',sample:{reads:5,assigned:0},dbFiles:{}});
const output=async ({local})=>Promise.all([...local.files].map(async ([name,file])=>[name,await file.text()]));
const mockHit=(query,ref)=>`${query}\t${ref}\t4\t4\t100\t4\t0\t0\t1\t4\t1\t4\t0\t250\t0\t${ref}\n`;

test('BLAST refills free slots and applies fractional counts in input order without saving raw hits',{timeout:5000},async()=>{
  const client=({before=()=>{},after=()=>{}}={})=>({async run(tool,args,{files}) {
    assert.equal(tool,'blastn');
    const id=/^>(\S+)/.exec(files['query.fa'])[1];
    await before(id);
    const refs=id==='r0' ? ['a'] : id==='r4' ? [] : ['a','b','c'];
    after(id);
    return {exitCode:0,stderr:id,stdout:refs.map(ref=>mockHit(id,ref)).join('')};
  }});
  const serial=await new ConsensusPipeline({tools:client()}).searchSample(job(input),options);
  let release,held=0,peak=0;
  const blocked=new Promise(resolve=>{release=resolve;});
  const completed=[],progress=[];
  const parallelTools=client({before:id=>id==='r0' ? blocked : undefined,after:id=>{completed.push(id);if(id==='r4')release();}});
  const file={name:input.name,size:input.size,slice:(...args)=>input.slice(...args),stream(){assert.ok(held>0);return input.stream();}};
  const runBatch=async (work,signal)=>{
    held++;peak=Math.max(peak,held);
    try {return await work(signal);} finally {held--;}
  };
  const parallel=await new ConsensusPipeline({tools:parallelTools}).searchSample(job(file),options,undefined,
    event=>{if(event.step)progress.push(event.step.extra.processedReads);}, {runBatch,batchConcurrency:2});
  assert.equal(peak,2);
  assert.equal(held,0);
  assert.ok(completed.indexOf('r4')<completed.indexOf('r0'),'A later batch used a freed slot while the first still ran');
  assert.deepEqual(progress,[0,1,2,3,4,5]);
  assert.deepEqual(parallel.sample,serial.sample);
  assert.equal(parallel.sample.assigned,4);
  assert.equal(serial.counts.get('a'),1.9999999999999998);
  assert.deepEqual([...parallel.counts],[...serial.counts]);
  assert.deepEqual(parallel.local.logs,serial.local.logs);
  assert.deepEqual(await output(serial),[['work-blast/sample.cnt','id\tsample\na\t1.9999999999999998\nb\t1\nc\t1\n']]);
  assert.deepEqual(await output(parallel),await output(serial));
});

test('cancelling parallel BLAST drains its native calls before rejecting',{timeout:5000},async()=>{
  const controller=new AbortController();
  let active=0,starts=0;
  const tools={async run(_tool,_args,{signal}) {
    active++;starts++;
    try {
      await new Promise((_,reject)=>{
        signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
        if(active===2)controller.abort();
      });
    } finally {active--;}
  }};
  const pipeline=new ConsensusPipeline({tools});
  await assert.rejects(pipeline.searchSample(job(input),options,controller.signal,undefined,
    {batchConcurrency:2,runBatch:(work,signal)=>work(signal)}), {name:'AbortError'});
  assert.equal(starts,2);
  assert.equal(active,0);
});
