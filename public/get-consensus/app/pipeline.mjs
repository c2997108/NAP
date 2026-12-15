import { ConsensusTools } from '../tool-client.mjs';
import { readFastq,streamFastq,fasta,fastq,parseUc,consensus,decode,sampleName,safeName,compare } from './sequence.mjs';
import { DEFAULT_MIN_READ_QUALITY, qualityClusters } from './qcluster.mjs';
import { callVariants } from './variants.mjs';
import { haplotypes,phasePositions } from './haplotype.mjs';
import { mapParallel } from './parallel.mjs';
import { mapReads } from './mapping.mjs';
import { BlastCache, BlastTotals, blastMatches, blastRepresentative, compactBlastFasta, countOutfmt, BLAST_CACHE_BYTES } from './blast-assignments.mjs';
import { SampleSlots } from './sample-slots.mjs';
import { ConsensusProgress } from './progress.mjs';
import { ConsensusSamples } from './sample-client.mjs';
import { fileParallelPlan } from '../../shared/parallel-settings.mjs';
import { resultBytes } from '../../shared/result-memory.mjs';
import { toolScope } from './tool-scope.mjs';
import { isMemoryAllocationError, waitForMemory } from './memory.mjs';
import { clusterAbundance, RAW_COUNT_TABLE, CLUSTERED_COUNT_TABLE } from './abundance-clustering.mjs';
export const defaults={firstIdentity:.97,minReadQuality:DEFAULT_MIN_READ_QUALITY,minReads:3,maxReads:30,secondIdentity:.99,allIdentity:1,blastIdentity:.9,minBitscore:200,minDepth:30,batchSize:300,abundanceMinIdentity:90,abundanceMinPValue:.01,parallelMode:'auto',parallelSamples:8,strand:'plus',adjustDirection:false,haplotypes:true};
export function validateOptions(options={}) {
  const o={...defaults,...options};
  if(options.parallelMode===undefined && options.parallelSamples!==undefined)o.parallelMode='manual';
  if(!['auto','manual'].includes(o.parallelMode))throw new Error('並列数の設定方法が不正です。');
  for(const key of ['firstIdentity','secondIdentity','blastIdentity']) if(!Number.isFinite(o[key]) || o[key]<=0 || o[key]>1) throw new Error(`${key}: 0 より大きく 1 以下にしてください。`);
  if(!Number.isFinite(o.allIdentity) || o.allIdentity<.4 || o.allIdentity>1) throw new Error('CD-HIT の閾値は 0.4〜1 です。');
  // Below Q5 the upstream identity formula gives a negative VSEARCH cutoff.
  if(!Number.isSafeInteger(o.minReadQuality) || o.minReadQuality<5) throw new Error('クラスタリングに使うリードの最小品質は 5 以上の整数にしてください。');
  for(const key of ['minReads','maxReads','minDepth','batchSize','parallelSamples']) if(!Number.isSafeInteger(o[key]) || o[key]<1) throw new Error(`${key}: 正の整数にしてください。`);
  if(o.maxReads>=20000) throw new Error('MAFFT に用いるリード数は 20000 未満にしてください。');
  if(!Number.isFinite(o.minBitscore) || o.minBitscore<0) throw new Error('Bitscore は 0 以上にしてください。');
  if(!Number.isFinite(o.abundanceMinIdentity) || o.abundanceMinIdentity<0 || o.abundanceMinIdentity>100) throw new Error('統合する配列の最小同一率は 0〜100% にしてください。');
  if(!Number.isFinite(o.abundanceMinPValue) || o.abundanceMinPValue<=0 || o.abundanceMinPValue>=1) throw new Error('統合する p 値の下限は 0 より大きく 1 未満にしてください。');
  if(!['plus','both'].includes(o.strand)) throw new Error('strand が不正です。');
  return o;
}
const textEncoder=new TextEncoder(),textDecoder=new TextDecoder('utf-8',{ignoreBOM:true});
const copyText=text=>textDecoder.decode(textEncoder.encode(text));

export { blastCounts } from './blast-assignments.mjs';
export class ConsensusPipeline {
  constructor({tools=new ConsensusTools(),sampleJobs=new ConsensusSamples(),onProgress=()=>{},environment=globalThis.navigator||{}}={}) {this.tools=tools;this.sampleJobs=sampleJobs;this.onProgress=onProgress;this.environment=environment;}
  async analyseSample({file,name},o,signal,onProgress=()=>{},{runAlignment:schedule,alignmentConcurrency=1}={}) {
      const local=toolScope(this.tools,{label:name,signal,options:o,onProgress,onCommand:()=>onProgress({command:true})}),{save,emit,warn,run,align}=local,entries=[];
      const step=(stage,fraction,detail='',extra={})=>onProgress({step:{stage,fraction,detail,extra},message:`[${name}] ${file.name}: ${detail}`});
      const alignGroups=(groups,{stage,label,start,span,passes=1},makeAlignment)=>{
        const fractions=new Float64Array(groups.length);
        let total=0,completed=0;
        const recordProgress=(index,fraction)=>{
          if(fraction>fractions[index]) {
            total+=fraction-fractions[index];
            fractions[index]=fraction;
          }
          return start+span*(completed===groups.length ? 1 : Math.min(1,total/groups.length));
        };
        return mapParallel(groups,schedule ? alignmentConcurrency : 1,async(group,index,taskSignal)=>{
          const warnings=[];
          const work=(alignmentSignal=taskSignal,retrySlot)=>makeAlignment(group,(records,offset=0)=>align(records,p=>{
            step(stage,recordProgress(index,(offset+p.fraction)/passes),`${label} ${index+1}/${groups.length} · MAFFT ${p.command} ${p.completedSteps}/${p.totalSteps??'?'}`);
          },{signal:alignmentSignal,warnings,retrySlot}));
          const result=schedule ? await schedule(work,taskSignal,'mafft') : await work();
          taskSignal.throwIfAborted();
          completed++;
          step(stage,recordProgress(index,1),`${completed}/${groups.length} ${label}完了`,stage==='aligning' ? {completedClusters:completed} : {});
          return {result,warnings};
        },{signal,budget:{limit:alignmentConcurrency},onMemoryPressure:({limit})=>{
          this.tools.disableMafftReuse?.();
          warn(`メモリー不足のため MAFFT を並列上限 ${limit} で再試行します。`);
        }}).finally(()=>this.tools.releaseMafftWorkers?.());
      };
      let ties=0;
      step('reading',0,'FASTQを読み込み');
      const reads=await readFastq(file,{signal,onProgress:p=>step('reading',p.fraction,`${p.reads.toLocaleString()} reads 読み込み`)});
      step('reading',1,`${reads.length.toLocaleString()} reads 読み込み完了`,{totalReads:reads.length});
      const maxReadLength=reads.reduce((length,read)=>Math.max(length,read.seq.length),0);
      const sample={name,filename:file.name,reads:reads.length,maxReadLength,round1:0,round2:0,haplotypes:0,assigned:0};
      let clusters;
      step('clustering',0,'初回クラスタリング');
      // The shell detects any qs:f: tag, including malformed tags. Missing or
      // malformed numeric tags must then be skipped instead of legacy fallback.
      if(reads.some(r=>/(?:^|\s)qs:f:/.test(r.header))) {
        const report=await qualityClusters(reads,name,o,run,emit,undefined,p=>step('clustering',p.fraction,`品質別 ${p.iteration}/${p.iterations} 回目: ${p.processedReads}/${p.stageReads} reads 処理済み`));
        clusters=report.groups; Object.assign(sample,{clusterMode:'quality',skipped:report.skipped,leftover:report.leftover});
      } else {
        const result=await run('vsearch',['--cluster_fast','reads.fq','--id',String(o.firstIdentity),'--strand',o.strand,'--uc','clusters.uc'],{files:{'reads.fq':fastq(reads)},outputs:['clusters.uc']});
        const byId=new Map(reads.map(r=>[r.id,r]));
        clusters=parseUc(result.files['clusters.uc']).filter(g=>g.members.length>=o.minReads).map(g=>({id:g.id,members:g.members.map(id=>byId.get(id))}));
        sample.clusterMode='legacy'; sample.leftover=reads.length-clusters.reduce((n,g)=>n+g.members.length,0);
      }
      sample.round1=clusters.length;
      step('clustering',1,`${clusters.length} クラスターを検出`,{totalClusters:clusters.length});
      if(!clusters.length) {warn(`${file.name}: ${o.minReads} reads 以上のクラスターがありません。BLAST 集計には使用します。`);step('analysed',1,'サンプル解析完了・BLAST待ち');return {local:{files:local.files,warnings:local.warnings},sample,entries,ties};}
      // File glob ordering in the shell determines round1 input order.
      clusters.sort((a,b)=>compare(`cluster${a.id}_${a.members.length}reads`,`cluster${b.id}_${b.members.length}reads`));
      const firstAlignments=await alignGroups(clusters,{stage:'aligning',label:'クラスター',start:0,span:1},async(cluster,alignOne)=>{
        const clusterId=`cluster${cluster.id}_${cluster.members.length}reads`,subset=cluster.members.slice(0,o.maxReads);
        const msa=await alignOne(subset),c=consensus(msa,`consensus_${safeName(file.name)}_${clusterId}`);
        return {...c,count:cluster.members.length,source:cluster};
      });
      const first=firstAlignments.map(({result:entry,warnings})=>{
        local.warnings.push(...warnings);ties+=entry.ties;
        return entry;
      });
      const firstMap=new Map(first.map(r=>[r.id,r]));
      step('merging',0,'クラスターを統合');
      const merged=await run('vsearch',['--notrunclabels','--cluster_fast','first.fa','--id',String(o.secondIdentity),'--strand',o.strand,'--uc','clusters.uc'],{files:{'first.fa':fasta(first)},outputs:['clusters.uc']});
      const second=parseUc(merged.files['clusters.uc']).map(g=>{
        const members=g.members.map(id=>firstMap.get(id));
        // AWK @val_num_desc: choose the largest round1 read count; lexical
        // order settles ties that were implementation-dependent upstream.
        const representative=[...members].sort((a,b)=>b.count-a.count || compare(a.id,b.id))[0];
        return {members,representative,count:members.reduce((n,r)=>n+r.count,0)};
      }).sort((a,b)=>b.count-a.count || compare(a.representative.id,b.representative.id));
      // The display alignment is not used for clustering. Only retained
      // representatives need one, with their original ID and original reads.
      const displays=await alignGroups(second,{stage:'merging',label:'代表配列の表示用アラインメント',start:.05,span:.95},({representative},alignOne)=>
        alignOne([representative,...representative.source.members.slice(0,o.maxReads)]));
      const references=second.map((g,i)=>{
        const {source,...representative}=g.representative;
        const {result,warnings}=displays[i];
        local.warnings.push(...warnings);
        return {...representative,id:`${name}_cluster${i+1}_${g.count}reads`,count:g.count,sample:name,type:'cluster',
          alignment:result.replace(/^>consensus_.*$/m,'>consensus')};
      });
      sample.round2=references.length; entries.push(...references);
      for(const c of references) {save(`output-consensus-alignments/${c.id}.fasta.mafft`,c.alignment);save(`output-consensus-fastq/${c.id}.fq`,fastq([c]));}
      step('merging',1,`${references.length} コンセンサスへ統合完了`);
      if(o.haplotypes) {
        let haplotypeGroups;
        {
          const ref=fasta(references);
          let bam;
          {
            const {sam,batches,retries}=await mapReads(reads,ref,run,{
              schedule,limit:alignmentConcurrency,signal,warn,
              onProgress:(fraction,done,total)=>step('mapping',.2*fraction,`minimap2 マッピング ${done}/${total} 分割完了`),
            });
            sample.mappingBatches=batches;
            sample.mappingRetries=retries;
            step('mapping',.2,'マッピング完了・BAMをソート');
            const sorted=await run('samtools',['sort','-@','0','-m','64M','-o','reads.bam','reads.sam'],{files:{'reads.sam':sam},outputs:['reads.bam']});
            bam=sorted.files['reads.bam'];
          }
          step('mapping',.35,'BAMのソート完了');
          if(!bam?.length) throw new Error('samtools が BAM を生成しませんでした。');
          const indexed=await run('samtools',['index','reads.bam'],{files:{'reads.bam':bam},outputs:['reads.bam.bai']});
          step('mapping',.45,'BAMインデックス完了');
          const faidx=await run('samtools',['faidx','ref.fa'],{files:{'ref.fa':ref},outputs:['ref.fa.fai']});
          step('mapping',.5,'参照インデックス完了');
          const shared={'reads.bam':bam,'reads.bam.bai':indexed.files['reads.bam.bai'],'ref.fa':ref,'ref.fa.fai':faidx.files['ref.fa.fai']};
          let variants;
          {
            const {stdout}=await run('samtools',['mpileup','-f','ref.fa','-q','10','-Q','13','-B','reads.bam'],{files:shared});
            step('mapping',.65,'pileup完了・変異を判定');
            variants=callVariants(stdout,{minDepth:o.minDepth}).variants;
            // Keep variant strings independent of the full pileup buffer.
            for(const variant of variants) {
              variant.chrom=copyText(variant.chrom);
              variant.ref=copyText(variant.ref);
              variant.alt=copyText(variant.alt);
            }
          }
          sample.variants=variants.length;
          step('mapping',.75,`${variants.length} 変異を判定`);
          if(variants.length) {
            const sam=await run('samtools',['view','-h','reads.bam'],{files:shared});
            step('mapping',.8,'ハプロタイプ用SAM生成完了');
            const phase=await run('samtools',['mpileup','-f','ref.fa','-q','0','-Q','0','-B','-A','-d','8000','--output-QNAME','-l','variants.positions','reads.bam'],{files:{...shared,'variants.positions':phasePositions(variants)}});
            step('mapping',.85,'ハプロタイプ用pileup完了');
            const {haplotypes:groups}=haplotypes(sam.stdout,variants,references,{minDepth:o.minDepth,phasePileup:phase.stdout});
            // MAFFT needs only the selected IDs and sequences, detached from SAM stdout.
            haplotypeGroups=groups.map(({id,seq,count,members})=>({id,seq,count,members:members.slice(0,o.maxReads).map(read=>({
              id:copyText(read.id),seq:copyText(read.seq),
            }))}));
          }
        }
        if(haplotypeGroups) {
          step('mapping',.88,`${haplotypeGroups.length} ハプロタイプを検出`);
          const hapAlignments=await alignGroups(haplotypeGroups,{stage:'mapping',label:'ハプロタイプ',start:.88,span:.12,passes:2},async(h,alignPair)=>{
            const msa=await alignPair(h.members,0),c=consensus(msa,h.id);
            const alignment=await alignPair([{id:`haplotype_${h.id}.fasta`,seq:h.seq},...h.members],1);
            return {...c,count:h.count,sample:name,type:'haplotype',alignment};
          });
          for(const {result:entry,warnings} of hapAlignments) {
            local.warnings.push(...warnings);ties+=entry.ties;
            entries.push(entry);
            save(`output-consensus-fastq/${entry.id}.fq`,fastq([entry])); save(`output-consensus-alignments/${entry.id}.fasta.mafft`,entry.alignment);
          }
          sample.haplotypes=haplotypeGroups.length;
        }
      }
      step('analysed',1,'サンプル解析完了・BLAST待ち');

      return {local:{files:local.files,warnings:local.warnings},sample,entries,ties};
  }
  async searchSample({file,name,sample,dbFiles,compactIds=false},o,signal,onProgress=()=>{},{runBatch,batchConcurrency=1,cacheBytes=BLAST_CACHE_BYTES}={}) {
    signal?.throwIfAborted();
    const controller=new AbortController(), workSignal=controller.signal;
    const abort=()=>controller.abort(signal.reason);
    const scope=batchSignal=>toolScope(this.tools,{label:name,signal:batchSignal,options:o,onProgress,onCommand:()=>onProgress({command:true})});
    const {files,warnings}=scope(workSignal),totals=new BlastTotals(o.batchSize);
    const finished=new Map(),cache=new BlastCache(cacheBytes);
    const limit=runBatch ? Math.max(1,Math.min(batchConcurrency,Math.ceil(sample.reads/o.batchSize))) : 1;
    let batchLimit=o.batchSize,exhausted=false,splitRetries=0;
    // Bound the reorder buffer even when a slow first query is followed by
    // many all-cache-hit batches. Wait outside the shared sample slots.
    const waiting=new Set();
    const wake=()=>{for(const resolve of waiting) resolve();waiting.clear();};

    const commit=()=>{
      while(finished.has(totals.processed)) {
        const result=finished.get(totals.processed);
        finished.delete(totals.processed);
        warnings.push(...result.warnings);
        // A duplicate can only depend on this batch or an earlier batch.
        for(const entry of result.order) totals.add(entry.targets);
        const completed=totals.processed;
        onProgress({step:{stage:'blast',fraction:completed/sample.reads,detail:`${completed}/${sample.reads} reads 処理済み`,extra:{processedReads:completed}},message:`${name}: BLAST ${completed}/${sample.reads} reads 完了`});
      }
      if(finished.size<2*limit)wake();
    };

    const batches=(async function*(){
      let records=[],order=[],start=0;
      for await(const record of streamFastq(file,{signal:workSignal})) {
        order.push(cache.claim(record,records));
        if(records.length<batchLimit && order.length<Math.min(4096,4*batchLimit))continue;
        yield {records,order,start};
        start+=order.length;records=[];order=[];
      }
      if(order.length)yield {records,order,start};
    })();

    // Reserve a shared permit before advancing the one reader. Async iterator
    // requests are serialized, so idle lanes cannot queue full FASTQ batches.
    const work=async (batchSignal=workSignal,retrySlot)=>{
      batchSignal.throwIfAborted();
      if(exhausted)return null;
      const {value,done}=await batches.next();
      if(done){exhausted=true;return null;}
      const {records,order,start}=value;
      const {run,warn,warnings}=scope(batchSignal);
      onProgress({message:`${name}: BLAST ${start+1}〜${start+order.length} / ${sample.reads} reads（検索 ${records.length} 件）`});
      const search=async reads=>{
        try {
          const query=compactIds ? compactBlastFasta(reads,'q') : fasta(reads);
          const result=await run('blastn',['-db','db','-query','query.fa','-num_threads','1','-outfmt',countOutfmt],{files:{...dbFiles,'query.fa':query}});
          batchSignal.throwIfAborted();
          cache.complete(reads,blastMatches(result.stdout,o),compactIds);
        } catch(error) {
          batchSignal.throwIfAborted();
          if(!isMemoryAllocationError(error))throw error;
          cache.disable();
          if(reads.length===1)throw error;
          const half=Math.ceil(reads.length/2);batchLimit=Math.min(batchLimit,half);
          warn(`メモリー不足: BLASTの${reads.length}リードを${half}リード以下に分けて再試行します。`);
          splitRetries++;
          if(retrySlot)await retrySlot();
          else await waitForMemory(splitRetries,batchSignal);
          await search(reads.slice(0,half));
          await search(reads.slice(half));
        }
      };
      // A peer can lower the read limit while this lane reads its next batch.
      for(let offset=0;offset<records.length;) {
        const end=Math.min(records.length,offset+batchLimit);
        await search(offset===0 && end===records.length ? records : records.slice(offset,end));
        offset=end;
      }
      return {start,order,warnings};
    };
    const runLane=async()=>{
      try {
        while(!exhausted) {
          workSignal.throwIfAborted();
          if(finished.size>=2*limit)await new Promise(resolve=>waiting.add(resolve));
          workSignal.throwIfAborted();
          const result=await (runBatch ? runBatch(work,workSignal,'blast') : work());
          workSignal.throwIfAborted();
          if(!result)return;
          finished.set(result.start,result);
          commit();
        }
      } catch(error) {controller.abort(error);}
    };

    signal?.addEventListener('abort',abort,{once:true});
    workSignal.addEventListener('abort',wake,{once:true});
    try {
      onProgress({step:{stage:'blast',fraction:0,detail:'BLAST用にFASTQを再読込',extra:{processedReads:0}},message:`${name}: BLAST用にFASTQを再読込`});
      await Promise.all(Array.from({length:limit},runLane));
      workSignal.throwIfAborted();
      if(totals.processed!==sample.reads)throw Error(`${file.name}: 再読込時のリード数が変化しました。`);
      totals.flush();
      sample.assigned=totals.assigned;
      sample.blastReused=cache.reused;
      sample.blastSplitRetries=splitRetries;
    } catch(error) {
      controller.abort(error);
      throw workSignal.reason;
    } finally {
      cache.clear();finished.clear();
      workSignal.removeEventListener('abort',wake);
      await batches.return();
      signal?.removeEventListener('abort',abort);
    }
    return {local:{files,warnings},sample,counts:totals.counts};
  }
  async run(inputFiles,options={},signal,{retainedBytes=0}={}) {
    const o=validateOptions(options),samples=[],entries=[];
    const started=new Date().toISOString(); let commands=0, ties=0;
    let parallel, tracker, blastBatchLimit;
    const parallelSettings={parallelMode:o.parallelMode,parallelCount:o.parallelSamples};
    const plan=fileParallelPlan(parallelSettings,inputFiles||[],{readsInMemory:true,retainedBytes},this.environment);
    let alignmentLimit=fileParallelPlan(parallelSettings,inputFiles||[],{readsInMemory:true,retainedBytes,jobs:Infinity},this.environment).limit;
    const concurrency={...plan,samplePeak:0,blastPeak:0,alignmentLimit,alignmentPeak:0,mappingPeak:0,blastBatchPeak:0,blastBatchReductions:0};
    const analysisBudget={limit:plan.limit,memoryRetries:0},blastBudget={memoryRetries:0};
    // The CPU pool is shared by overlapping samples, but each tool backs off
    // independently. A failed sample must not throttle a later, unrelated pool.
    const toolPressure=({kind,previous,limit,delay})=>{
      if(kind==='blast'){
        blastBatchLimit=limit;
        blastBudget.limit=Math.min(blastBudget.limit,limit);
        if(previous>limit)concurrency.blastBatchReductions++;
      }
      const message=`メモリー不足: ${kind} の同時処理上限 ${previous} → ${limit}。${delay/1000} 秒後に再試行します。`;
      warnings.push(message);emit(message);
    };
    const alignmentSlots=new SampleSlots(()=>{
      concurrency.alignmentPeak=Math.max(concurrency.alignmentPeak,alignmentSlots.activeFor('mafft'));
      concurrency.mappingPeak=Math.max(concurrency.mappingPeak,alignmentSlots.activeFor('minimap2'));
    },toolPressure);
    const blastSlots=new SampleSlots(active=>{concurrency.blastBatchPeak=Math.max(concurrency.blastBatchPeak,active);},toolPressure);
    // Each sample owns its kept outputs; merge in input order after the
    // barrier so worker completion order never changes consensus selection.
    const scope=(label='',signal)=>toolScope(this.tools,{label,signal,options:o,onCommand:()=>{commands++;},onProgress:p=>this.onProgress({
      ...p,commands,parallel:parallel && {...parallel,activeAlignments:alignmentSlots.activeFor('mafft'),
        activeMappings:alignmentSlots.activeFor('minimap2'),activeBlastBatches:blastSlots.active,blastBatchLimit},...tracker?.snapshot(),
    })});
    const global=scope('',signal),{files,warnings,save,emit,run}=global;
    const merge=local=>{for(const [name,data] of local.files) files.set(name,data);warnings.push(...local.warnings);};
    if(!inputFiles?.length) throw new Error('FASTQ ファイルを選択してください。');
    const usedNames=new Set();
    const jobs=Array.from(inputFiles,(file,sampleIndex)=>{
      let name=safeName(sampleName(file.name)) || `sample${sampleIndex+1}`,base=name,counter=2;
      while(usedNames.has(name)) name=`${base}_${counter++}`; usedNames.add(name);
      return {file,name};
    });
    tracker=new ConsensusProgress(jobs);
    // Reserve lanes for the samples that can be admitted before the next
    // pump, including any running samples still draining after a reduction.
    const reservedSlots=state=>Math.max(state.active.length,Math.min(state.limit,state.total-state.completed));
    const progress=(phase,list,metric)=>state=>{
      parallel={phase,activeSamples:state.active.map(i=>list[i].name),completed:state.completed,total:state.total,limit:state.limit,requestedLimit:state.requestedLimit,memoryRetries:state.memoryRetries};
      concurrency[metric]=Math.max(concurrency[metric],state.active.length);
      if(metric==='samplePeak') alignmentSlots.setCapacity(alignmentLimit,reservedSlots(state));
      else blastSlots.setCapacity(blastBatchLimit,reservedSlots(state));
      emit(`${phase}: ${state.completed} / ${state.total} サンプル完了（同時実行上限 ${state.limit}）`);
    };
    const sampleProgress=(name,p)=>{
      if(p.command)commands++;
      if(p.step){const {stage,fraction,detail,extra}=p.step;tracker.update(name,stage,fraction,detail,extra);}
      if(p.message)emit(p.message);
    };
    const poolOptions=(phase,list,metric,budget)=>({signal,budget,priority:job=>job.file.size,onState:progress(phase,list,metric),onMemoryPressure:p=>{
      if(metric==='blastPeak') blastBatchLimit=Math.min(blastBatchLimit,p.limit);
      const message=`メモリー不足: ${phase} の同時処理上限 ${p.previous} → ${p.limit}。${p.delay/1000} 秒後に ${list[p.index].name} を再試行します。`;
      warnings.push(message);emit(message);
    }});
    emit(`CPU ${plan.cores} 論理コア / ${o.parallelMode==='auto'?'自動':'手動'}の指定 ${plan.requested} / 推定メモリー予算 ${plan.memoryBudgetMB} MiB`);
    emit(`${jobs.length} FASTQ を最大 ${concurrency.limit} サンプルずつ並列実行`);
    let bufferedOutputs=0;
    const reserveOutputs=bytes=>{
      const next=fileParallelPlan(parallelSettings,inputFiles,{jobs:Infinity,readsInMemory:true,retainedBytes:retainedBytes+bytes},this.environment);
      alignmentLimit=Math.min(alignmentLimit,next.limit);
      if(next.limit<analysisBudget.limit) {
        const message=`保存済み結果のメモリーを考慮して、同時処理上限 ${analysisBudget.limit} → ${next.limit} に調整しました。`;
        analysisBudget.limit=next.limit;warnings.push(message);emit(message);
      }
    };
    const processed=await mapParallel(jobs,plan.limit,async(job,index,signal)=>{
      const result=await this.sampleJobs.run('analysis',{job,options:o,alignmentConcurrency:alignmentLimit},{
        signal,onProgress:p=>sampleProgress(job.name,p),slots:alignmentSlots.forSample(),
      });
      bufferedOutputs+=resultBytes(result.local.files);reserveOutputs(bufferedOutputs);
      return result;
    },poolOptions('サンプル解析',jobs,'samplePeak',analysisBudget));
    concurrency.effectiveLimit=analysisBudget.limit;
    concurrency.analysisRetries=analysisBudget.memoryRetries;
    concurrency.alignmentEffectiveLimit=alignmentSlots.limitFor('mafft');
    concurrency.mappingEffectiveLimit=alignmentSlots.limitFor('minimap2');
    concurrency.analysisOutputMB=Math.ceil(bufferedOutputs/1024/1024);
    parallel=undefined;
    for(const result of processed) {merge(result.local);samples.push(result.sample);entries.push(...result.entries);ties+=result.ties;}
    if(!entries.length) throw new Error('コンセンサスが生成されませんでした。クラスターの最小リード数・同一率を確認してください。');
    save('output-consensus.fastq',fastq(entries)); save('output-consensus.fasta',fasta(entries));
    const sortedEntries=[...entries].sort((a,b)=>b.seq.length-a.seq.length || compare(a.id,b.id));
    save('output-all.sorted.fasta',fasta(sortedEntries));
    tracker.setGlobal('全サンプルの統合',0);emit('全サンプルのコンセンサスを CD-HIT で統合');
    const word=o.allIdentity>=.7?5:o.allIdentity>=.6?4:o.allIdentity>=.5?3:2;
    const cd=await run('cd-hit',['-i','all.fa','-c',String(o.allIdentity),'-n',String(word),'-T','1','-o','centers.fa','-M','0','-d','0'],{files:{'all.fa':fasta(sortedEntries)},outputs:['centers.fa','centers.fa.clstr']});
    save('output-all-center.fasta',cd.files['centers.fa']);save('output-all-center.fasta.clstr',cd.files['centers.fa.clstr']);
    const groups=[]; let group;
    for(const line of decode(cd.files['centers.fa.clstr']).split('\n')) {
      if(line.startsWith('>Cluster')) {group=[];groups.push(group);}
      else {const m=line.match(/>(.*?)\.\.\./); if(m && group) group.push(m[1]);}
    }
    const allMap=new Map(entries.map(r=>[r.id,r]));
    const representatives=groups.map(g=>g.map(id=>allMap.get(id)).sort((a,b)=>b.count-a.count || compare(a.id,b.id))[0]);
    if(representatives.some(r=>!r)) throw new Error('CD-HIT クラスターの対応に失敗しました。');
    save('output-all-center.fasta.clstr.uc',groups.map((g,i)=>[...g].sort((a,b)=>allMap.get(b).count-allMap.get(a).count || compare(a,b)).map(id=>`${id}\t${i+1}\t${allMap.get(id).count}\n`).join('')).join(''));
    save('output-all-clusters.max.uc.fasta',fasta(representatives));
    tracker.setGlobal('全サンプルの統合',.5);emit('全サンプル統合完了');
    const names=samples.map(s=>s.name).sort(compare);
    let rawRows;
    {
      // Scope the reference database and per-sample counts to BLAST aggregation.
      tracker.setGlobal('BLASTデータベース生成',.5);emit('BLAST データベースを生成');
      const db=await run('makeblastdb',['-in','references.fa','-dbtype','nucl','-blastdb_version','4','-out','db'],{files:{'references.fa':compactBlastFasta(representatives,'s')},outputs:null});
      const dbFiles=Object.fromEntries(Object.entries(db.files).filter(([name])=>name.startsWith('db.')));
      if(!Object.keys(dbFiles).length) throw new Error('BLAST データベースが生成されませんでした。');
      tracker.setGlobal('BLAST集計',1);emit('BLASTデータベース生成完了');
      const sampleCounts=new Map(),totals=new Map();
      const referenceBytes=Object.values(dbFiles).reduce((total,bytes)=>total+bytes.byteLength,0);
      const totalBatches=samples.reduce((total,sample)=>total+Math.ceil(sample.reads/o.batchSize),0);
      const largestBatchBases=samples.reduce((max,sample)=>Math.max(max,(sample.maxReadLength||0)*Math.min(sample.reads,o.batchSize)),0);
      const blastPlan=fileParallelPlan(parallelSettings,inputFiles,{retainedBytes:retainedBytes+resultBytes(files),
        referenceBytes,jobs:totalBatches,workingBytes:largestBatchBases*24+BLAST_CACHE_BYTES},this.environment);
      concurrency.blastMemory=blastPlan;
      blastBatchLimit=blastPlan.limit;
      blastBudget.limit=Math.min(samples.length,blastBatchLimit);
      concurrency.blastBatchLimit=blastBatchLimit;
      emit(`BLASTのリードバッチを最大 ${blastBatchLimit} 件同時に検索`);
      const blastJobs=samples.map((sample,index)=>({...jobs[index],sample,dbFiles,compactIds:true}));
      const searched=await mapParallel(blastJobs,blastBudget.limit,(job,index,signal)=>this.sampleJobs.run('blast',{
        job,options:o,batchConcurrency:blastBatchLimit,
      },{signal,onProgress:p=>sampleProgress(job.name,p),slots:blastSlots.forSample()}),poolOptions('BLAST 集計',blastJobs,'blastPeak',blastBudget));
      concurrency.blastSampleEffectiveLimit=blastBudget.limit;
      concurrency.blastSampleRetries=blastBudget.memoryRetries;
      concurrency.blastBatchEffectiveLimit=blastBatchLimit;
      parallel=undefined;
      for(const result of searched) {
        warnings.push(...result.local.warnings);
        Object.assign(samples.find(s=>s.name===result.sample.name),result.sample);sampleCounts.set(result.sample.name,result.counts);
        for(const [id,count] of result.counts) totals.set(id,(totals.get(id)||0)+count);
      }
      // Only the coordinator needs the original IDs. Restore before tie sorting.
      rawRows=Array.from(totals,([key,total])=>{
        const {id,seq,qual}=blastRepresentative(key,representatives);
        return {id,total,seq,qual,counts:names.map(name=>sampleCounts.get(name).get(key)||0)};
      }).sort((a,b)=>b.total-a.total || compare(a.id,b.id));
    }
    save('all.cnt.txt','id\t'+names.join('\t')+'\n'+rawRows.map(r=>[r.id,...r.counts].join('\t')+'\n').join(''));
    save('all.cnt.seq.txt','id\tseq\t'+names.join('\t')+'\n'+rawRows.map(r=>[r.id,r.seq,...r.counts].join('\t')+'\n').join(''));
    const countTable=rows=>'id\tseq\tqual\t'+names.join('\t')+'\n'+rows.map(r=>[r.id,r.seq,r.qual,...r.counts].join('\t')+'\n').join('');
    save(RAW_COUNT_TABLE,countTable(rawRows));
    const onClusterProgress=(completed,total,abundance)=>{
      const candidates=abundance?.totalCandidates || 0;
      const current=candidates ? abundance.decidedCandidates/candidates : 0;
      tracker.setClustering(total ? (completed+current)/total : 1);
      const message=`出現パターンで統合 · ${completed}/${total} 配列の統合先が確定`;
      if(candidates) this.onProgress({message,commands,abundance,transient:true,...tracker.snapshot()});
      else emit(message);
    };
    const longest=rawRows.reduce((length,row)=>Math.max(length,row.seq.length),0);
    // Compare candidates across the available cores even when there were only
    // two input samples. Use the alignment's widest path arrays to budget one DP row.
    const clusterPlan=fileParallelPlan({parallelMode:o.parallelMode,parallelCount:o.parallelSamples},[],{
      jobs:Math.max(1,rawRows.length-1),workingBytes:longest*(3*4+3*8+2),retainedBytes:retainedBytes+resultBytes(files),
    },this.environment);
    const clusterLimit=clusterPlan.limit;
    const warnClustering=message=>{warnings.push(message);emit(message);};
    if(names.length>1) {
      onClusterProgress(0,rawRows.length);
      emit(`出現パターンの候補比較 · 同時処理上限 ${clusterLimit}`);
    }
    const {rows,summary:abundanceClustering,execution:abundanceExecution}=await clusterAbundance(rawRows,names.length,{
      minIdentity:o.abundanceMinIdentity,alpha:o.abundanceMinPValue,signal,parallelLimit:clusterLimit,onProgress:onClusterProgress,recordDecisions:false,
      onWorkerFallback:error=>warnClustering(`出現パターンの候補比較を逐次処理で再開しました: ${error.message}`),
      onMemoryPressure:({previous,limit})=>warnClustering(`メモリー不足: 出現パターンの候補比較の同時処理上限 ${previous} → ${limit}。失敗した比較を再試行します。`),
    });
    concurrency.abundance={...clusterPlan,...abundanceExecution};
    if(abundanceClustering.applied) {
      save(CLUSTERED_COUNT_TABLE,countTable(rows));
      onClusterProgress(rawRows.length,rawRows.length);
      emit(`出現パターンで統合: ${rawRows.length} → ${rows.length} 配列（正確検定 ${abundanceClustering.exactTests} 件、モンテカルロ法 ${abundanceClustering.simulatedTests} 件）`);
    } else files.set(CLUSTERED_COUNT_TABLE,files.get(RAW_COUNT_TABLE));
    concurrency.memoryRetries=analysisBudget.memoryRetries+blastBudget.memoryRetries;
    const manifest={started,finished:new Date().toISOString(),options:o,concurrency,samples,commands,consensuses:entries.length,representatives:representatives.length,abundanceClustering,consensusTiedColumns:ties,warnings,
      versions:{mafft:'7.525',vsearch:'2.29.3','cd-hit':'4.8.1',minimap2:'2.28',samtools:'1.17',htslib:'1.17',varscan:'2.4.6 JavaScript port',blastn:'2.16.0+'},
      upstream:'https://github.com/c2997108/OpenPortablePipeline/blob/53c159aeedff6038f0fe5ab032bdd4f064067483/PortablePipeline/scripts/nanopore~get-consensus',
      abundanceClusteringUpstream:'https://github.com/c2997108/PortablePipeline/commit/073e035162c1722c3e35df71097bed752ca2e532',
      compatibilityNotes:['SNP and INDEL records are merged; upstream shell incorrectly counts VCF headers and drops INDELs.','Tied consensus bases use lexical order; upstream uses unseeded random.choice.','Equal-count representatives and read ordering use deterministic lexical order.','Legacy singleton clusters are accepted when minReads=1.','One compute thread per tool; browser memory limit is 2 GiB per WASM instance.','Consensus FASTQ qualities encode column agreement, not Phred quality.','CD-HIT (amino acid command) is retained as in the original pipeline.']};
    save('run.json',JSON.stringify(manifest,null,2));
    emit(`完了: ${entries.length} コンセンサス / ${representatives.length} 代表配列`);
    return {files,manifest,samples,names,rows,entries,representatives};
  }
}
