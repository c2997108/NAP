import test from 'node:test';
import assert from 'node:assert/strict';
import { blastCounts, ConsensusPipeline, validateOptions } from '../public/get-consensus/app/pipeline.mjs';
import { BlastCache, blastRepresentative, compactBlastFasta } from '../public/get-consensus/app/blast-assignments.mjs';

const options=validateOptions({batchSize:1});
const input=new File([['ACGT','ACGA','ACGC','ACGG','AGGT'].map((seq,index)=>`@r${index}\n${seq}\n+\nIIII\n`).join('')],'sample.fq');
const job=file=>({file,name:'sample',sample:{reads:5,assigned:0},dbFiles:{}});
const mockHit=(query,ref)=>`${query}\t${ref}\t4\t100\t250\n`;

test('batch-local BLAST IDs preserve long IDs, misses, duplicate hits and fractional totals after a split retry',async()=>{
  const reps=['s2','q0','original_'+'x'.repeat(120)].map((id,i)=>({id,seq:['AAAA','CCCC','GGGG'][i]}));
  assert.equal(compactBlastFasta(reps,'s'),'>s0\nAAAA\n>s1\nCCCC\n>s2\nGGGG\n');
  const winners={AAAA:[2,0,1],CCCC:[],GGGG:[1,1,2],TTTT:[0]};
  const seqs=['AAAA','AAAA','CCCC','GGGG','TTTT','AAAA','CCCC','AAAA'];
  const file=readsFile(seqs);
  let retries=0;
  async function run(compactIds) {
    const tools={async run(tool,args,{files}){
      const queries=[...files['query.fa'].matchAll(/^>(\S+)\n(\w+)/gm)];
      if(compactIds) {
        assert.deepEqual(queries.map(m=>m[1]),queries.map((_,i)=>'q'+i));
        if(queries.length>1)throw new RangeError('Array buffer allocation failed');
      }
      return {exitCode:0,stdout:queries.flatMap(([,id,seq])=>winners[seq].map(i=>mockHit(id,compactIds?'s'+i:reps[i].id))).join('')};
    }};
    return new ConsensusPipeline({tools}).searchSample({
      ...job(file),sample:{reads:seqs.length},compactIds
    },validateOptions({batchSize:2}),undefined,undefined,{runBatch:(work,signal)=>work(signal,()=>{retries++;})});
  }
  const original=await run(false), compact=await run(true);
  assert.equal(retries,1);
  assert.equal(compact.sample.assigned,6);
  assert.equal(original.sample.assigned,compact.sample.assigned);
  assert.deepEqual([...compact.counts].map(([key,value])=>[blastRepresentative(key,reps).id,value]),[...original.counts]);
  for(const key of ['s3','s-1','s00','q0','s0.1','s'])assert.throws(()=>blastRepresentative(key,reps),/代表配列ID/);
  const cache=new BlastCache(), batch=[];
  cache.claim({id:'q3',seq:'AAAA'},batch);
  assert.throws(()=>cache.complete(batch,new Map([['q3',['s0']]]),true),/リードID/);
});

test('five-column BLAST preserves the best score, identity filter and shortest subject tie rule',()=>{
  const hits=[
    'q1\tlong\t210\t100\t250',
    'q1\ta\t170\t90.000\t250',
    'q1\tb\t170\t99.500\t250',
    'q1\tbelow\t165\t89.999\t250',
    'q2\tlow\t170\t100\t199',
    'q3\tsecond\t170\t100\t230',
    'q3\tbest\t170\t89\t240',
    'q4\tb\t170\t90\t200',
  ].join('\n');
  const {assigned,counts}=blastCounts(hits);
  assert.equal(assigned,2);
  assert.deepEqual([...counts],[['a',.5],['b',1.5]]);
  assert.equal(blastCounts('').assigned,0);
  assert.throws(()=>blastCounts('q1\ta\t170\t99'),/5列/);
  assert.throws(()=>blastCounts('q1\ta\t170\t99\t250\t0'),/5列/);
});

test('BLAST refills free slots and applies fractional counts in input order without retaining intermediate output',{timeout:5000},async()=>{
  const client=({before=()=>{},after=()=>{}}={})=>({async run(tool,args,{files}) {
    assert.equal(tool,'blastn');
    assert.equal(args[args.indexOf('-outfmt')+1],'6 qseqid sseqid slen pident bitscore');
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
  for(const result of [serial,parallel]) {
    assert.equal(result.local.files.size,0);
    assert.equal(result.local.logs,undefined);
  }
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

const readsFile = sequences => new File(sequences.map((seq,i)=>
  `@read${i} other header\n${seq}\n+\n${(i%2?'I':'#').repeat(seq.length)}\n`), 'repeat.fq');

async function searchReads(sequences, tools, settings = {}, progress = () => {}) {
  const file=readsFile(sequences);
  return new ConsensusPipeline({tools}).searchSample({
    file,name:'repeat',sample:{reads:sequences.length,assigned:0},dbFiles:{},
  }, validateOptions({batchSize:2}), undefined, progress, settings);
}

test('BLAST reuses pending and completed hits, ties and misses with exact original addition order', {timeout:5000}, async()=>{
  const seqs=['AAAA','CCCC','AAAA','GGGG','AAAA','TTTT','GGGG','CCCC','ACGT','AAAA','AAAA','AAAA'];
  const winners={AAAA:['a','b','c'],CCCC:[],GGGG:['a'],TTTT:['b','b','d'],ACGT:['c','a']};
  const started=[],progress=[];
  let release;
  const first=new Promise(resolve=>{release=resolve;});
  function client(delayed) {
    return {async run(tool,args,{files}){
      const queries=[...files['query.fa'].matchAll(/^>(\S+)\n(\w+)/gm)];
      const keys=queries.map(m=>m[2]);
      if(delayed) {
        started.push(...keys);
        if(keys.includes('AAAA'))await first;
        if(keys.includes('GGGG'))release();
      }
      return {exitCode:0,stdout:queries.flatMap(([,id,seq])=>winners[seq].map(s=>mockHit(id,s))).join('')};
    }};
  }
  const baseline=await searchReads(seqs,client(false),{cacheBytes:0});
  const parallel=await searchReads(seqs,client(true),{batchConcurrency:2,runBatch:(work,signal)=>work(signal)},
    p=>{if(p.step)progress.push(p.step.extra.processedReads);});
  assert.deepEqual(started,[...new Set(seqs)]);
  assert.deepEqual([...parallel.counts],[...baseline.counts]);
  assert.equal(parallel.sample.assigned,10);
  assert.equal(parallel.sample.blastReused,7);
  assert.equal(baseline.sample.blastReused,0);
  assert.equal(progress.at(-1),seqs.length);
  assert.deepEqual(progress,[...new Set(progress)].sort((a,b)=>a-b));
  const tiny=await searchReads(seqs,client(false),{cacheBytes:280});
  assert.deepEqual([...tiny.counts],[...baseline.counts]);
  assert.equal(tiny.sample.assigned,10);
});

test('cache caps both key and winner memory and never invalidates in-flight entries',()=>{
  const cache=new BlastCache(600), queries=[];
  const a=cache.claim({id:'r1',seq:'AAAA'},queries);
  assert.equal(a,cache.claim({id:'r2',seq:'AAAA'},queries));
  cache.claim({id:'r3',seq:'CCCC'},queries);
  cache.claim({id:'r4',seq:'GGGG'},queries);
  assert.ok(cache.bytes<=600);assert.equal(cache.size,1);
  cache.complete(queries,new Map([['r1',['a']],['r4',['x'.repeat(500)]]]));
  assert.deepEqual(a.targets,['a']);
  assert.equal(cache.bytes,0);
  const large=cache.claim({id:'r5',seq:'T'.repeat(501)},[]);
  assert.equal(cache.size,0);
  assert.equal(large.targets,null);
  cache.disable();
  cache.claim({id:'r6',seq:'C'},[]);
  assert.equal(cache.bytes,0);
});

test('BLAST allocation failure releases the cache and keeps previously shared entries valid',async()=>{
  const seqs=['AAAA','AAAA','CCCC','AAAA','CCCC','AAAA'];
  const calls=[];
  const tools={async run(tool,args,{files}){
    const ids=[...files['query.fa'].matchAll(/^>(\S+)/gm)].map(m=>m[1]);
    calls.push(ids);
    if(ids.length>1)throw Error('out of memory');
    return {exitCode:0,stdout:mockHit(ids[0],'a')};
  }};
  const result=await searchReads(seqs,tools);
  assert.deepEqual(calls,[['read0','read2'],['read0'],['read2'],['read3'],['read4'],['read5']]);
  assert.equal(result.sample.assigned,6);
  assert.equal(result.sample.blastReused,1);
  assert.equal(result.counts.get('a'),6);
  assert.equal(result.local.warnings.length,1);
});

test('a long run of cache hits is bounded behind a blocked search and cancels cleanly',{timeout:5000},async()=>{
  const controller=new AbortController(), file=readsFile(Array(1000).fill('AAAA'));
  let started=0,requests=0;
  const tools={async run(tool,args,{signal}){
    started++;
    await new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
  }};
  const pending=new ConsensusPipeline({tools}).searchSample({
    file,name:'x',sample:{reads:1000,assigned:0},dbFiles:{},
  },options,controller.signal,undefined,{batchConcurrency:2,runBatch:(work,signal)=>{
    if(++requests===5)setTimeout(()=>controller.abort(),15);
    return work(signal);
  }});
  await assert.rejects(pending,{name:'AbortError'});
  assert.equal(started,1);
  assert.equal(requests,5);
});
