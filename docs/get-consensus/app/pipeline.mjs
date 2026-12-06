import { ConsensusTools } from '../tool-client.mjs';
import { readFastq,streamFastq,fasta,fastq,parseFasta,parseUc,consensus,decode,sampleName,safeName,compare } from './sequence.mjs';
import { DEFAULT_MIN_READ_QUALITY, qualityClusters } from './qcluster.mjs';
import { callVariants,vcf } from './variants.mjs';
import { haplotypes,phasePositions } from './haplotype.mjs';
import { mapParallel } from './parallel.mjs';
import { SampleSlots } from './sample-slots.mjs';
import { ConsensusProgress } from './progress.mjs';
import { ConsensusSamples } from './sample-client.mjs';
import { fileParallelPlan } from '../../shared/parallel-settings.mjs';
import { resultBytes } from '../../shared/result-memory.mjs';
import { outputBlob } from '../../shared/output-blob.mjs';
import { toolScope } from './tool-scope.mjs';
import { isMemoryAllocationError } from './memory.mjs';
import { clusterAbundance, RAW_COUNT_TABLE, CLUSTERED_COUNT_TABLE, CLUSTER_DECISIONS } from './abundance-clustering.mjs';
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
export function blastCounts(text,{blastIdentity=.9,minBitscore=200}={}) {
  const queries=new Map(),counts=new Map();
  for(const line of text.trim().split('\n')) {
    if(!line) continue;
    const f=line.split('\t'); if(f.length<14) throw new Error('BLAST 出力が不正です。');
    const bit=Number(f[13]),row={subject:f[1],length:Number(f[3]),identity:Number(f[4]),bit};
    if(!queries.has(f[0])) queries.set(f[0],{bit,rows:[row]});
    else {const q=queries.get(f[0]); if(bit>q.bit) {q.bit=bit;q.rows=[row];} else if(bit===q.bit) q.rows.push(row);}
  }
  let assigned=0;
  for(const {rows} of queries.values()) {
    const valid=rows.filter(r=>r.identity>=blastIdentity*100 && r.bit>=minBitscore); if(!valid.length) continue;
    const shortest=Math.min(...valid.map(r=>r.length)),ties=valid.filter(r=>r.length===shortest);
    for(const hit of ties) counts.set(hit.subject,(counts.get(hit.subject)||0)+1/ties.length);
    assigned++;
  }
  return {counts,assigned};
}
export class ConsensusPipeline {
  constructor({tools=new ConsensusTools(),sampleJobs=new ConsensusSamples(),onProgress=()=>{},environment=globalThis.navigator||{}}={}) {this.tools=tools;this.sampleJobs=sampleJobs;this.onProgress=onProgress;this.environment=environment;}
  async analyseSample({file,name},o,signal,onProgress=()=>{},{runAlignment,alignmentConcurrency=1}={}) {
      const local=toolScope(this.tools,{label:name,signal,options:o,onProgress,onCommand:()=>onProgress({command:true})}),{save,emit,warn,run,align}=local,entries=[];
      const step=(stage,fraction,detail='',extra={})=>onProgress({step:{stage,fraction,detail,extra},message:`[${name}] ${file.name}: ${detail}`});
      const alignGroups=(groups,{stage,label,start,span},makeAlignment)=>{
        const fractions=new Float64Array(groups.length);
        let total=0,completed=0;
        const recordProgress=(index,fraction)=>{
          if(fraction>fractions[index]) {
            total+=fraction-fractions[index];
            fractions[index]=fraction;
          }
          return start+span*(completed===groups.length ? 1 : Math.min(1,total/groups.length));
        };
        return mapParallel(groups,runAlignment ? alignmentConcurrency : 1,async(group,index,taskSignal)=>{
          const logs=[],warnings=[];
          const work=(alignmentSignal=taskSignal)=>makeAlignment(group,(records,offset)=>align(records,p=>{
            step(stage,recordProgress(index,(offset+p.fraction)/2),`${label} ${index+1}/${groups.length} · MAFFT ${p.command} ${p.completedSteps}/${p.totalSteps??'?'}`);
          },{signal:alignmentSignal,logs,warnings}));
          const result=runAlignment ? await runAlignment(work,taskSignal) : await work();
          taskSignal.throwIfAborted();
          completed++;
          step(stage,recordProgress(index,1),`${completed}/${groups.length} ${label}完了`,stage==='aligning' ? {completedClusters:completed} : {});
          return {result,logs,warnings};
        },{signal});
      };
      let ties=0;
      step('reading',0,'FASTQを読み込み');
      const reads=await readFastq(file,{signal,onProgress:p=>step('reading',p.fraction,`${p.reads.toLocaleString()} reads 読み込み`)});
      step('reading',1,`${reads.length.toLocaleString()} reads 読み込み完了`,{totalReads:reads.length});
      const maxReadLength=reads.reduce((length,read)=>Math.max(length,read.seq.length),0);
      const sample={name,filename:file.name,reads:reads.length,maxReadLength,round1:0,round2:0,haplotypes:0,assigned:0};
      const work=`work/${name}`,byId=new Map(reads.map(r=>[r.id,r]));
      let clusters;
      step('clustering',0,'初回クラスタリング');
      // The shell detects any qs:f: tag, including malformed tags. Missing or
      // malformed numeric tags must then be skipped instead of legacy fallback.
      if(reads.some(r=>/(?:^|\s)qs:f:/.test(r.header))) {
        const report=await qualityClusters(reads,name,o,run,emit,(path,data)=>save(`${work}/iterative_qbin_vsearch/${path}`,data),p=>step('clustering',p.fraction,`品質別 ${p.iteration}/${p.iterations} 回目: ${p.processedReads}/${p.stageReads} reads 処理済み`));
        clusters=report.groups; Object.assign(sample,{clusterMode:'quality',skipped:report.skipped,leftover:report.leftover});
      } else {
        const result=await run('vsearch',['--cluster_fast','reads.fq','--id',String(o.firstIdentity),'--strand',o.strand,'--centroids','centers.fa','--uc','clusters.uc'],{files:{'reads.fq':fastq(reads)},outputs:['centers.fa','clusters.uc']});
        save(`${work}/vsearch-clusters.uc`,result.files['clusters.uc']); save(`${work}/vsearch-center.fasta`,result.files['centers.fa']);
        clusters=parseUc(result.files['clusters.uc']).filter(g=>g.members.length>=o.minReads).map(g=>({id:g.id,members:g.members.map(id=>byId.get(id))}));
        sample.clusterMode='legacy'; sample.leftover=reads.length-clusters.reduce((n,g)=>n+g.members.length,0);
      }
      sample.round1=clusters.length;
      step('clustering',1,`${clusters.length} クラスターを検出`,{totalClusters:clusters.length});
      if(!clusters.length) {warn(`${file.name}: ${o.minReads} reads 以上のクラスターがありません。BLAST 集計には使用します。`);step('analysed',1,'サンプル解析完了・BLAST待ち');return {local:{files:local.files,logs:local.logs,warnings:local.warnings},sample,entries,ties};}
      // File glob ordering in the shell determines round1 input order.
      clusters.sort((a,b)=>compare(`cluster${a.id}_${a.members.length}reads`,`cluster${b.id}_${b.members.length}reads`));
      const firstAlignments=await alignGroups(clusters,{stage:'aligning',label:'クラスター',start:0,span:1},async(cluster,alignPair)=>{
        const clusterId=`cluster${cluster.id}_${cluster.members.length}reads`,subset=cluster.members.slice(0,o.maxReads);
        const msa=await alignPair(subset,0),c=consensus(msa,`consensus_${safeName(file.name)}_${clusterId}`);
        const alignment=await alignPair([c,...subset],1);
        return {clusterId,entry:{...c,count:cluster.members.length,alignment}};
      });
      const first=firstAlignments.map(({result:{clusterId,entry},logs,warnings},index)=>{
        local.logs.push(...logs);local.warnings.push(...warnings);ties+=entry.ties;
        save(`${work}/${clusterId}.fasta`,fasta(clusters[index].members));
        save(`${work}/round1/${safeName(file.name)}_${clusterId}.fasta`,fasta([entry]));
        save(`${work}/round1/${safeName(file.name)}_${clusterId}.fasta.mafft`,entry.alignment);
        return entry;
      });
      const firstMap=new Map(first.map(r=>[r.id,r]));
      step('merging',0,'クラスターを統合');
      const merged=await run('vsearch',['--notrunclabels','--cluster_fast','first.fa','--id',String(o.secondIdentity),'--strand',o.strand,'--centroids','centers.fa','--uc','clusters.uc'],{files:{'first.fa':fasta(first)},outputs:['centers.fa','clusters.uc']});
      save(`${work}/round2/vsearch-clusters.uc`,merged.files['clusters.uc']);
      const second=parseUc(merged.files['clusters.uc']).map(g=>{
        const members=g.members.map(id=>firstMap.get(id));
        // AWK @val_num_desc: choose the largest round1 read count; lexical
        // order settles ties that were implementation-dependent upstream.
        const representative=[...members].sort((a,b)=>b.count-a.count || compare(a.id,b.id))[0];
        return {members,representative,count:members.reduce((n,r)=>n+r.count,0)};
      }).sort((a,b)=>b.count-a.count || compare(a.representative.id,b.representative.id));
      const references=second.map((g,i)=>{
        const c={...g.representative,id:`${name}_cluster${i+1}_${g.count}reads`,count:g.count,sample:name,type:'cluster'};
        c.alignment=c.alignment.replace(/^>consensus_.*$/m,'>consensus'); return c;
      });
      sample.round2=references.length; entries.push(...references);
      for(const c of references) {save(`output-consensus-alignments/${c.id}.fasta.mafft`,c.alignment);save(`output-consensus-fastq/${c.id}.fq`,fastq([c]));}
      step('merging',1,`${references.length} コンセンサスへ統合完了`);
      if(o.haplotypes) {
        step('mapping',0,'リードをコンセンサスにマッピング');
        const ref=fasta(references),mapping=await run('minimap2',['-ax','map-ont','-t','1','ref.fa','reads.fq'],{files:{'ref.fa':ref,'reads.fq':fastq(reads)}});
        step('mapping',.2,'マッピング完了・BAMをソート');
        const sorted=await run('samtools',['sort','-@','0','-m','64M','-o','reads.bam','reads.sam'],{files:{'reads.sam':mapping.stdout},outputs:['reads.bam']});
        step('mapping',.35,'BAMのソート完了');
        const bam=sorted.files['reads.bam'];
        if(!bam?.length) throw new Error('samtools が BAM を生成しませんでした。');
        const indexed=await run('samtools',['index','reads.bam'],{files:{'reads.bam':bam},outputs:['reads.bam.bai']});
        step('mapping',.45,'BAMインデックス完了');
        const faidx=await run('samtools',['faidx','ref.fa'],{files:{'ref.fa':ref},outputs:['ref.fa.fai']});
        step('mapping',.5,'参照インデックス完了');
        const shared={'reads.bam':bam,'reads.bam.bai':indexed.files['reads.bam.bai'],'ref.fa':ref,'ref.fa.fai':faidx.files['ref.fa.fai']};
        const pileup=await run('samtools',['mpileup','-f','ref.fa','-q','10','-Q','13','-B','reads.bam'],{files:shared});
        step('mapping',.65,'pileup完了・変異を判定');
        save(`${work}/round3.fa`,ref);save(`${work}/round3.bam`,bam);save(`${work}/round3.bam.bai`,indexed.files['reads.bam.bai']);save(`${work}/round3.fa.fai`,faidx.files['ref.fa.fai']);save(`${work}/round3.mpileup`,pileup.stdout);
        const called=callVariants(pileup.stdout,{minDepth:o.minDepth});
        save(`${work}/round3.snp.vcf`,vcf(called.snps));save(`${work}/round3.indel.vcf`,vcf(called.indels));save(`${work}/round3.dp.vcf`,vcf(called.variants));
        sample.variants=called.variants.length;
        step('mapping',.75,`${called.variants.length} 変異を判定`);
        if(called.variants.length) {
          const sam=await run('samtools',['view','-h','reads.bam'],{files:shared});
          step('mapping',.8,'ハプロタイプ用SAM生成完了');
          const phase=await run('samtools',['mpileup','-f','ref.fa','-q','0','-Q','0','-B','-A','-d','8000','--output-QNAME','-l','variants.positions','reads.bam'],{files:{...shared,'variants.positions':phasePositions(called.variants)}});
          step('mapping',.85,'ハプロタイプ用pileup完了');
          const haps=haplotypes(sam.stdout,called.variants,references,{minDepth:o.minDepth,phasePileup:phase.stdout});
          save(`${work}/round3-haplotypes.debug.json`,JSON.stringify(haps.debug,null,2));
          save(`${work}/round3-haplotypes.tsv`,'contig\thaplotype\tread_count\tfrequency\n'+haps.haplotypes.map(h=>`${h.chrom}\t${h.hap}\t${h.count}\t${h.freq.toFixed(6)}\n`).join(''));
          save(`${work}/round3-haplotypes.fasta`,fasta(haps.haplotypes,60));
          step('mapping',.88,`${haps.haplotypes.length} ハプロタイプを検出`);
          const hapAlignments=await alignGroups(haps.haplotypes,{stage:'mapping',label:'ハプロタイプ',start:.88,span:.12},async(h,alignPair)=>{
            const subset=h.members.slice(0,o.maxReads),msa=await alignPair(subset,0),c=consensus(msa,h.id);
            const alignment=await alignPair([{id:`haplotype_${h.id}.fasta`,seq:h.seq},...subset],1);
            return {...c,count:h.count,sample:name,type:'haplotype',alignment};
          });
          for(const [index,{result:entry,logs,warnings}] of hapAlignments.entries()) {
            const h=haps.haplotypes[index];
            local.logs.push(...logs);local.warnings.push(...warnings);ties+=entry.ties;
            save(`${work}/haplotypes/${h.id}.fastq`,fastq(h.members));
            entries.push(entry);
            save(`output-consensus-fastq/${h.id}.fq`,fastq([entry])); save(`output-consensus-alignments/${h.id}.fasta.mafft`,entry.alignment);
          }
          sample.haplotypes=haps.haplotypes.length;
        }
      }
      step('analysed',1,'サンプル解析完了・BLAST待ち');

      return {local:{files:local.files,logs:local.logs,warnings:local.warnings},sample,entries,ties};
  }
  async searchSample({file,name,sample,dbFiles},o,signal,onProgress=()=>{},{runBatch,batchConcurrency=1}={}) {
    signal?.throwIfAborted();
    const controller=new AbortController(), workSignal=controller.signal;
    const abort=()=>controller.abort(signal.reason);
    const scope=batchSignal=>toolScope(this.tools,{label:name,signal:batchSignal,options:o,onProgress,onCommand:()=>onProgress({command:true})});
    const {files,logs,warnings,save}=scope(workSignal),counts=new Map();
    const finished=new Map();
    const limit=runBatch ? Math.max(1,Math.min(batchConcurrency,Math.ceil(sample.reads/o.batchSize))) : 1;
    const base=`work-blast/${name}`;
    let completed=0,committed=0,part=0,batchLimit=o.batchSize,exhausted=false,commitWork=Promise.resolve();

    const commit=async()=>{
      // Artifact names and floating-point additions follow the input order,
      // even when a later batch returns first.
      while(finished.has(committed)) {
        const result=finished.get(committed);
        finished.delete(committed);committed+=result.length;
        logs.push(...result.logs);warnings.push(...result.warnings);
        for(const output of result.parts) {
          files.set(`${base}/part${String(++part).padStart(4,'0')}.blastn`,output);
          const text=output.napOutput==='byte-parts' ? decode(output.parts[0]) : await output.text();
          const assignment=blastCounts(text,o);
          sample.assigned+=assignment.assigned;
          for(const [id,count] of assignment.counts)counts.set(id,(counts.get(id)||0)+count);
        }
      }
    };

    const batches=(async function*(){
      let records=[],start=0;
      for await(const record of streamFastq(file,{signal:workSignal})) {
        records.push(record);
        if(records.length<batchLimit)continue;
        yield {records,start};
        start+=records.length;records=[];
      }
      if(records.length)yield {records,start};
    })();

    // Reserve a shared permit before advancing the one reader. Async iterator
    // requests are serialized, so idle lanes cannot queue full FASTQ batches.
    const work=async (batchSignal=workSignal)=>{
      batchSignal.throwIfAborted();
      if(exhausted)return null;
      const {value,done}=await batches.next();
      if(done){exhausted=true;return null;}
      const {records,start}=value;
      const {run,warn,logs,warnings}=scope(batchSignal),parts=[];
      const search=async (reads,offset)=>{
        onProgress({message:`${name}: BLAST ${offset+1}〜${offset+reads.length} / ${sample.reads} reads`});
        let result;
        try {
          result=await run('blastn',['-db','db','-query','query.fa','-num_threads','1','-outfmt','6 qseqid sseqid qlen slen pident length mismatch gapopen qstart qend sstart send evalue bitscore staxids stitle'],{files:{...dbFiles,'query.fa':fasta(reads)}});
        } catch(error) {
          batchSignal.throwIfAborted();
          if(!isMemoryAllocationError(error))throw error;
          onProgress({blastMemoryPressure:true});
          if(reads.length===1)throw error;
          const half=Math.ceil(reads.length/2);batchLimit=Math.min(batchLimit,half);
          warn(`メモリー不足: BLASTの${reads.length}リードを${half}リード以下に分けて再試行します。`);
          await search(reads.slice(0,half),offset);
          await search(reads.slice(half),offset+half);
          return;
        }
        batchSignal.throwIfAborted();
        parts.push(outputBlob([result.stdout]));
        completed+=reads.length;
        onProgress({step:{stage:'blast',fraction:completed/sample.reads,detail:`${completed}/${sample.reads} reads 処理済み`,extra:{processedReads:completed}},message:`${name}: BLAST ${completed}/${sample.reads} reads 完了`});
      };
      // A peer can lower the read limit while this lane reads its next batch.
      for(let offset=0;offset<records.length;) {
        const end=Math.min(records.length,offset+batchLimit);
        await search(offset===0 && end===records.length ? records : records.slice(offset,end),start+offset);
        offset=end;
      }
      return {start,length:records.length,parts,logs,warnings};
    };
    const runLane=async()=>{
      try {
        while(!exhausted) {
          const result=await (runBatch ? runBatch(work,workSignal) : work());
          workSignal.throwIfAborted();
          if(!result)return;
          finished.set(result.start,result);
          commitWork=commitWork.then(commit);
          await commitWork;
        }
      } catch(error) {controller.abort(error);}
    };

    signal?.addEventListener('abort',abort,{once:true});
    try {
      onProgress({step:{stage:'blast',fraction:0,detail:'BLAST用にFASTQを再読込',extra:{processedReads:0}},message:`${name}: BLAST用にFASTQを再読込`});
      await Promise.all(Array.from({length:limit},runLane));
      workSignal.throwIfAborted();
      if(committed!==sample.reads)throw Error(`${file.name}: 再読込時のリード数が変化しました。`);
    } catch(error) {
      controller.abort(error);
      throw workSignal.reason;
    } finally {
      await batches.return();
      signal?.removeEventListener('abort',abort);
    }
    save(`${base}.cnt`,'id\t'+name+'\n'+[...counts].sort((a,b)=>b[1]-a[1] || compare(a[0],b[0])).map(([id,n])=>id+'\t'+n+'\n').join(''));
    return {local:{files,logs,warnings},sample,counts};
  }
  async run(inputFiles,options={},signal,{retainedBytes=0}={}) {
    const o=validateOptions(options),samples=[],entries=[];
    const started=new Date().toISOString(); let commands=0, ties=0;
    let parallel, tracker, blastBatchLimit, blastState;
    const parallelSettings={parallelMode:o.parallelMode,parallelCount:o.parallelSamples};
    const plan=fileParallelPlan(parallelSettings,inputFiles||[],{readsInMemory:true,retainedBytes},this.environment);
    let alignmentLimit=fileParallelPlan(parallelSettings,inputFiles||[],{readsInMemory:true,retainedBytes,jobs:Infinity},this.environment).limit;
    const concurrency={...plan,samplePeak:0,blastPeak:0,alignmentLimit,alignmentPeak:0,blastBatchPeak:0,blastBatchReductions:0};
    const alignmentSlots=new SampleSlots(active=>{concurrency.alignmentPeak=Math.max(concurrency.alignmentPeak,active);});
    const blastSlots=new SampleSlots(active=>{concurrency.blastBatchPeak=Math.max(concurrency.blastBatchPeak,active);});
    // Each sample owns its outputs and logs; merge in input order after the
    // barrier so worker completion order never changes consensus selection.
    const scope=(label='',signal)=>toolScope(this.tools,{label,signal,options:o,onCommand:()=>{commands++;},onProgress:p=>this.onProgress({
      ...p,commands,parallel:parallel && {...parallel,activeAlignments:alignmentSlots.active,activeBlastBatches:blastSlots.active,blastBatchLimit},...tracker?.snapshot(),
    })});
    const global=scope('',signal),{files,logs,warnings,save,emit,run,align}=global;
    const merge=local=>{for(const [name,data] of local.files) files.set(name,data);logs.push(...local.logs);warnings.push(...local.warnings);};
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
      else { blastState=state; blastSlots.setCapacity(blastBatchLimit,reservedSlots(state)); }
      emit(`${phase}: ${state.completed} / ${state.total} サンプル完了（同時実行上限 ${state.limit}）`);
    };
    const budget={limit:plan.limit,memoryRetries:0};
    const sampleProgress=(name,p)=>{
      if(p.command)commands++;
      if(p.blastMemoryPressure && blastBatchLimit>1 && blastSlots.active>1 && blastSlots.active<=blastBatchLimit) {
        const previous=blastBatchLimit;
        blastBatchLimit=Math.max(1,Math.floor(previous/2));
        budget.limit=Math.min(budget.limit,blastBatchLimit);
        concurrency.blastBatchReductions++;
        blastSlots.setCapacity(blastBatchLimit,reservedSlots(blastState));
        const message=`メモリー不足: BLASTの同時バッチ数を ${previous} → ${blastBatchLimit} に減らしました。`;
        warnings.push(message);emit(message);
      }
      if(p.step){const {stage,fraction,detail,extra}=p.step;tracker.update(name,stage,fraction,detail,extra);}
      if(p.message)emit(p.message);
    };
    const poolOptions=(phase,list,metric)=>({signal,budget,priority:job=>job.file.size,onState:progress(phase,list,metric),onMemoryPressure:p=>{
      concurrency.memoryRetries=budget.memoryRetries;concurrency.effectiveLimit=p.limit;
      if(metric==='samplePeak') alignmentLimit=Math.min(alignmentLimit,p.limit);
      else blastBatchLimit=Math.min(blastBatchLimit,p.limit);
      const message=`メモリー不足: 同時処理上限 ${p.previous} → ${p.limit}。${list[p.index].name} を再試行します。`;
      warnings.push(message);emit(message);
    }});
    emit(`CPU ${plan.cores} 論理コア / ${o.parallelMode==='auto'?'自動':'手動'}の指定 ${plan.requested} / 推定メモリー予算 ${plan.memoryBudgetMB} MiB`);
    emit(`${jobs.length} FASTQ を最大 ${concurrency.limit} サンプルずつ並列実行`);
    let bufferedOutputs=0;
    const reserveOutputs=(bytes,settings={readsInMemory:true})=>{
      const next=fileParallelPlan(parallelSettings,inputFiles,{jobs:settings.readsInMemory?Infinity:inputFiles.length,...settings,retainedBytes:retainedBytes+bytes},this.environment);
      if(settings.readsInMemory) alignmentLimit=Math.min(alignmentLimit,next.limit);
      if(next.limit<budget.limit) {
        const message=`保存済み結果のメモリーを考慮して、同時処理上限 ${budget.limit} → ${next.limit} に調整しました。`;
        budget.limit=next.limit;warnings.push(message);emit(message);
      }
      return next;
    };
    const processed=await mapParallel(jobs,plan.limit,async(job,index,signal)=>{
      const result=await this.sampleJobs.run('analysis',{job,options:o,alignmentConcurrency:alignmentLimit},{
        signal,onProgress:p=>sampleProgress(job.name,p),slots:alignmentSlots.forSample(),
      });
      bufferedOutputs+=resultBytes(result.local.files);reserveOutputs(bufferedOutputs);
      return result;
    },poolOptions('サンプル解析',jobs,'samplePeak'));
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
    tracker.setGlobal('代表配列のアラインメント',.4);emit('全サンプル統合完了');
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
    const allAlignment=await align(representatives,p=>tracker.setGlobal('代表配列のアラインメント',.4+.4*p.fraction)); save('output-all-clusters.max.uc.fasta.mafft',allAlignment);
    tracker.setGlobal('BLASTデータベース生成',.8);emit('BLAST データベースを生成');
    const db=await run('makeblastdb',['-in','references.fa','-dbtype','nucl','-blastdb_version','4','-out','db'],{files:{'references.fa':fasta(representatives)},outputs:null});
    const dbFiles=Object.fromEntries(Object.entries(db.files).filter(([name])=>name.startsWith('db.')));
    if(!Object.keys(dbFiles).length) throw new Error('BLAST データベースが生成されませんでした。');
    tracker.setGlobal('BLAST集計',1);emit('BLASTデータベース生成完了');
    const sampleCounts=new Map(),totals=new Map();
    const referenceBytes=Object.values(dbFiles).reduce((total,bytes)=>total+bytes.byteLength,0);
    const totalBatches=samples.reduce((total,sample)=>total+Math.ceil(sample.reads/o.batchSize),0);
    const largestBatchBases=samples.reduce((max,sample)=>Math.max(max,(sample.maxReadLength||0)*Math.min(sample.reads,o.batchSize)),0);
    const blastPlan=reserveOutputs(resultBytes(files),{readsInMemory:false,referenceBytes,jobs:totalBatches,workingBytes:largestBatchBases*24});
    concurrency.blastMemory=blastPlan;
    blastBatchLimit=budget.memoryRetries ? Math.min(blastPlan.limit,budget.limit) : blastPlan.limit;
    concurrency.blastBatchLimit=blastBatchLimit;
    emit(`BLASTのリードバッチを最大 ${blastBatchLimit} 件同時に検索`);
    const blastJobs=samples.map((sample,index)=>({...jobs[index],sample,dbFiles}));
    const searched=await mapParallel(blastJobs,plan.limit,(job,index,signal)=>this.sampleJobs.run('blast',{
      job,options:o,batchConcurrency:blastBatchLimit,
    },{signal,onProgress:p=>sampleProgress(job.name,p),slots:blastSlots.forSample()}),poolOptions('BLAST 集計',blastJobs,'blastPeak'));
    concurrency.blastBatchEffectiveLimit=blastBatchLimit;
    parallel=undefined;
    for(const result of searched) {
      merge(result.local);Object.assign(samples.find(s=>s.name===result.sample.name),result.sample);sampleCounts.set(result.sample.name,result.counts);
      for(const [id,count] of result.counts) totals.set(id,(totals.get(id)||0)+count);
    }
    const names=samples.map(s=>s.name).sort(compare);
    const rawRows=[...totals].sort((a,b)=>b[1]-a[1] || compare(a[0],b[0])).map(([id,total])=>({id,total,seq:allMap.get(id).seq,qual:allMap.get(id).qual,counts:names.map(name=>sampleCounts.get(name).get(id)||0)}));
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
      jobs:Math.max(1,rawRows.length-1),workingBytes:longest*(3*4+3*8+2),retainedBytes:retainedBytes+resultBytes(files)+referenceBytes,
    },this.environment);
    const clusterLimit=budget.memoryRetries ? Math.min(clusterPlan.limit,budget.limit) : clusterPlan.limit;
    const warnClustering=message=>{warnings.push(message);emit(message);};
    if(names.length>1) {
      onClusterProgress(0,rawRows.length);
      emit(`出現パターンの候補比較 · 同時処理上限 ${clusterLimit}`);
    }
    const {rows,summary:abundanceClustering,decisions,execution:abundanceExecution}=await clusterAbundance(rawRows,names.length,{
      minIdentity:o.abundanceMinIdentity,alpha:o.abundanceMinPValue,signal,parallelLimit:clusterLimit,onProgress:onClusterProgress,
      onWorkerFallback:error=>warnClustering(`出現パターンの候補比較を逐次処理で再開しました: ${error.message}`),
      onMemoryPressure:({previous,limit})=>warnClustering(`メモリー不足: 出現パターンの候補比較の同時処理上限 ${previous} → ${limit}。失敗した比較を再試行します。`),
    });
    concurrency.abundance={...clusterPlan,...abundanceExecution};
    if(abundanceClustering.applied) {
      save(CLUSTERED_COUNT_TABLE,countTable(rows));
      files.set(CLUSTER_DECISIONS,decisions);
      onClusterProgress(rawRows.length,rawRows.length);
      emit(`出現パターンで統合: ${rawRows.length} → ${rows.length} 配列（正確検定 ${abundanceClustering.exactTests} 件、モンテカルロ法 ${abundanceClustering.simulatedTests} 件）`);
    } else files.set(CLUSTERED_COUNT_TABLE,files.get(RAW_COUNT_TABLE));
    concurrency.effectiveLimit=Math.min(budget.limit,inputFiles.length);concurrency.memoryRetries=budget.memoryRetries;
    const manifest={started,finished:new Date().toISOString(),options:o,concurrency,samples,commands,consensuses:entries.length,representatives:representatives.length,abundanceClustering,consensusTiedColumns:ties,warnings,
      versions:{mafft:'7.525',vsearch:'2.29.3','cd-hit':'4.8.1',minimap2:'2.28',samtools:'1.17',htslib:'1.17',varscan:'2.4.6 JavaScript port',blastn:'2.16.0+'},
      upstream:'https://github.com/c2997108/OpenPortablePipeline/blob/53c159aeedff6038f0fe5ab032bdd4f064067483/PortablePipeline/scripts/nanopore~get-consensus',
      abundanceClusteringUpstream:'https://github.com/c2997108/PortablePipeline/commit/073e035162c1722c3e35df71097bed752ca2e532',
      compatibilityNotes:['SNP and INDEL records are merged; upstream shell incorrectly counts VCF headers and drops INDELs.','Tied consensus bases use lexical order; upstream uses unseeded random.choice.','Equal-count representatives and read ordering use deterministic lexical order.','Legacy singleton clusters are accepted when minReads=1.','One compute thread per tool; browser memory limit is 2 GiB per WASM instance.','Consensus FASTQ qualities encode column agreement, not Phred quality.','CD-HIT (amino acid command) is retained as in the original pipeline.']};
    save('run.json',JSON.stringify(manifest,null,2));save('pipeline.log',logs.join('\n'));
    emit(`完了: ${entries.length} コンセンサス / ${representatives.length} 代表配列`);
    return {files,manifest,samples,names,rows,entries,representatives,alignment:allAlignment};
  }
}
