import { ConsensusTools } from '../../get-consensus/tool-client.mjs';
import { defaults, validateOptions, parseBlast, HitPool, filterHits, annotate, taxTable, UPSTREAM_COMMIT, MAX_TARGETS } from './core.mjs';
import { readAnnotationTable } from './input-table.mjs';
import { inspectFasta, fastaShards, readTaxonomy, validateManifest, referenceBytes, referenceFile, referenceWorkingBytes } from './reference.mjs';
import { annotationWorkbook } from './workbook.mjs';
import { annotationResultPage } from './result-page.mjs';
import { addAnnotationJapaneseNames, annotationGroupHeaders, annotationGroupValues, annotationJapaneseHeaders, annotationJapaneseValues, loadJapaneseNames } from './japanese-names.mjs';
import { taxonomicGroup } from './taxonomic-group.mjs';
import { queryGroups, parallelPlan, sharedReference } from './parallel.mjs';
import { mapParallel } from '../../get-consensus/app/parallel.mjs';
import { isMemoryAllocationError } from '../../get-consensus/app/memory.mjs';
import { outputBlob } from '../../shared/output-blob.mjs';
export { defaults };
export async function runAnnotation(input, { tools = new ConsensusTools({ compiledModules: true }), onProgress = () => {}, signal, environment = globalThis.navigator || {} } = {}) {
  const started = performance.now(), o = validateOptions(input.options), files = new Map(), logs = [], warnings = [];
  const save = (name, text, type = 'text/plain;charset=utf-8') => files.set(name, text instanceof Blob || text?.napOutput === 'byte-parts' ? text : outputBlob([text], { type }));
  const progress = (fraction, phase, detail) => { signal?.throwIfAborted(); onProgress({ fraction: Math.min(.99, fraction), phase, detail }); };
  async function run(tool, args, settings, jobSignal = signal) {
    jobSignal?.throwIfAborted(); logs.push(`$ ${tool} ${args.join(' ')}`);
    const result = await tools.run(tool, args, { ...settings, signal: jobSignal });
    logs.push(result.stdout, result.stderr);
    if (result.exitCode !== 0) throw Error(`${tool}: ${result.stderr || result.stdout || '実行に失敗しました。'}`);
    return result.files;
  }
  progress(0, '入力を読み込み', input.tableFile.name);
  const { sourceText, table, sheetName } = await readAnnotationTable(input.tableFile), pool = new HitPool();
  const inputBytes = Math.max(input.tableFile.size, sourceText.length);
  const initialPlan = parallelPlan(o, { inputBytes, retainedBytes: input.retainedBytes, groups: table.rows.length }, environment);
  const initialWidth = initialPlan.limit, requested = initialPlan.requested;
  const batches = queryGroups(table.rows, o.batchSize, initialWidth), totalQueryBases = batches.reduce((sum, batch) => sum + batch.bases, 0);
  const maxQueryBases = batches.reduce((max, batch) => Math.max(max, batch.bases), 0);
  // All reference volumes belong to one search. The internal control uses a
  // different database and starts with its own limits after that search ends.
  const referenceBudget = { limit: requested, memoryRetries: 0 };
  const concurrency = { requested, parallelMode: initialPlan.parallelMode, cores: initialPlan.cores, processorSource: initialPlan.processorSource, peak: 0, finalLimit: 1, memoryRetries: 0, sharedReference: false };
  let completedBases = 0;
  let info, manifest, taxonomyFile = input.pathFile, shards, source, completed = 0;
  if (input.mode === 'fasta') {
    if (!input.referenceFile || !taxonomyFile) throw Error('参照FASTAと分類対応表（.path）を選択してください。');
    progress(.01, '参照FASTAを集計', input.referenceFile.name);
    info = { ...await inspectFasta(input.referenceFile, signal, o.shardBases), name: input.referenceFile.name, mode: 'fasta', taxonomy: taxonomyFile.name };
    shards = fastaShards(input.referenceFile, o.shardBases, signal);
  } else {
    if (input.mode === 'folder') {
      const manifestFile = input.dbFiles.find(file => file.name === 'manifest.json');
      if (!manifestFile) throw Error('参照DBフォルダーにmanifest.jsonがありません。');
      manifest = validateManifest(JSON.parse(await manifestFile.text())); source = { files: input.dbFiles };
    } else {
      const url = new URL('../database/manifest.json', import.meta.url);
      const response = await fetch(url, { signal });
      if (!response.ok) throw Error('準備済みの統合DBを読み込めません。ローカルでは npm run prepare:annotation-db、GitHub Pages用には npm run prepare:pages:db でDBを用意するか、参照DBフォルダー / FASTAを指定してください。');
      manifest = validateManifest(await response.json()); source = { baseUrl: url.href };
    }
    info = { name: manifest.database, mode: input.mode, totalBases: manifest.totalBases, sequences: manifest.sequences, source: manifest.source, volumes: manifest.shards.length };
    shards = manifest.shards;
  }
  const searchFraction = () => .02 + .91 * completedBases / (info.volumes * totalQueryBases);
  const searchPlan = db => parallelPlan(o, {
    referenceBytes: Object.values(db).reduce((sum, bytes) => sum + bytes.byteLength, 0), inputBytes,
    retainedBytes: input.retainedBytes, maxQueryBases, groups: batches.length,
  }, environment);
  let shardIndex = 0, prefetchedVolumes = 0, lookahead, allowLookahead = true;
  const cancelLookahead = reason => {
    if (!lookahead) return;
    lookahead.controller.abort(reason);
    lookahead.db = undefined;
  };
  const abortLookahead = () => cancelLookahead(signal.reason);
  const stopLookaheadForMemory = () => { allowLookahead = false; cancelLookahead(); };
  async function loadShard(shard, loadSignal) {
    const db = {};
    for (const spec of shard.files) db[spec.name] = await referenceBytes(spec, source, loadSignal);
    return db;
  }
  function startLookahead(nextShard, plan) {
    if (!allowLookahead || !nextShard?.files.some(spec => spec.compression === 'gzip')) return;
    signal?.throwIfAborted();
    const workers = Math.min(plan.limit, referenceBudget.limit);
    const spareBytes = (plan.budgetMB - plan.reservedMB - workers * plan.estimatedWorkerMB) * 1024 * 1024;
    if (referenceWorkingBytes(nextShard) > spareBytes) return;
    const job = lookahead = { controller: new AbortController() };
    // Capture failures now and propagate them only when this volume is needed.
    job.done = loadShard(nextShard, job.controller.signal).then(db => {
      if (!job.controller.signal.aborted) job.db = db;
    }, error => { job.error = error; });
  }
  async function search(db, name, args, consume, phase, detail, subjects, plan = searchPlan(db), budget = referenceBudget) {
    const limit = Math.min(plan.limit, budget.limit);
    Object.assign(concurrency, { finalLimit: limit, memoryMode: plan.mode, budgetSource: plan.source, deviceMemoryGB: plan.deviceMemoryGB, memoryBudgetMB: plan.budgetMB,
      retainedResultMB: plan.retainedResultMB, estimatedWorkerMB: Math.max(concurrency.estimatedWorkerMB || 0, plan.estimatedWorkerMB), reservedMB: Math.max(concurrency.reservedMB || 0, plan.reservedMB) });
    let completedRows = 0;
    if (limit > 1) {
      try { const shared = sharedReference(db); db = shared.files; concurrency.sharedReference ||= shared.shared; }
      catch (error) {
        if (!isMemoryAllocationError(error) && !(error instanceof RangeError)) throw error;
        stopLookaheadForMemory();
        budget.limit = 1; warnings.push('参照DBの共有メモリーを確保できなかったため、逐次検索に切り替えました。');
      }
    }
    await mapParallel(batches, Math.min(limit, budget.limit), async (batch, index, jobSignal) => {
      const output = await run('blastn', ['-db',name,'-query','query.fa',...args,'-outfmt','6','-out','hits.tsv'], { files: { ...db, 'query.fa': batch.query }, outputs: ['hits.tsv'] }, jobSignal);
      consume(parseBlast(new TextDecoder().decode(output['hits.tsv']), phase === 'BLAST検索' ? shardIndex : 0, subjects));
      completedRows += batch.count;
      if (phase === 'BLAST検索') { completed++; completedBases += batch.bases; }
    }, { signal, budget, onState: state => {
      concurrency.peak = Math.max(concurrency.peak, state.active.length); concurrency.finalLimit = state.limit;
      const preparation = lookahead && !lookahead.controller.signal.aborted && !lookahead.error
        ? ` · 次の参照DB${lookahead.db ? 'を準備済み' : 'を先読み中'}` : '';
      progress(phase === 'BLAST検索' ? searchFraction() : .96 + .01 * completedRows / table.rows.length, phase,
        `${detail} · ${completedRows}/${table.rows.length} 配列完了 · 同時 ${state.active.length}/${state.limit} グループ（${initialPlan.parallelMode === 'auto' ? 'CPUから自動' : '指定'} ${requested}）${preparation}`);
    }, onMemoryPressure: state => {
      stopLookaheadForMemory();
      concurrency.memoryRetries++;
      warnings.push(`メモリー不足のため並列検索を${state.previous}から${state.limit}グループへ減らし、失敗したグループを再試行しました。`);
    } });
    const key = budget === referenceBudget ? 'reference' : 'control';
    concurrency[key] = { initialLimit: concurrency[key]?.initialLimit ?? limit, finalLimit: concurrency.finalLimit, memoryRetries: budget.memoryRetries };
  }
  signal?.addEventListener('abort', abortLookahead, { once: true });
  try {
    for await (const shard of shards) {
      let db, name;
      progress(searchFraction(), '参照DBを読み込み', `分割 ${shardIndex + 1}`);
      if (input.mode === 'fasta') {
        name = 'reference';
        db = await run('makeblastdb', ['-in','reference.fa','-out',name,'-dbtype','nucl','-blastdb_version','4'], { files: { 'reference.fa': shard.fasta }, outputs: ['reference.nhr','reference.nin','reference.nsq'] });
      } else {
        name = shard.name;
        if (lookahead) {
          await lookahead.done;
          signal?.throwIfAborted();
          if (!lookahead.controller.signal.aborted && lookahead.error) {
            if (!isMemoryAllocationError(lookahead.error)) throw lookahead.error;
            allowLookahead = false;
            warnings.push('先読み用のメモリーを確保できなかったため、参照DBは検索前に読み込みます。');
          }
          db = lookahead.db;
          lookahead = undefined;
          if (db) prefetchedVolumes++;
        }
        db ??= await loadShard(shard, signal);
      }
      const plan = searchPlan(db);
      startLookahead(manifest?.shards[shardIndex + 1], plan);
      await search(db, name, ['-dbsize',String(info.totalBases),'-max_target_seqs',String(MAX_TARGETS)], hits => pool.add(hits), 'BLAST検索', `参照DB ${shardIndex + 1}/${info.volumes}`, shard.subjects, plan);
      shardIndex++;
    }
  } finally {
    signal?.removeEventListener('abort', abortLookahead);
    if (lookahead) {
      cancelLookahead();
      await lookahead.done;
    }
  }
  const hits = pool.hits().sort((a,b) => Number(a.query.slice(1)) - Number(b.query.slice(1))), filtered = filterHits(hits, table.rows, o);
  progress(.94, '分類名とLCAを計算', `${filtered.length.toLocaleString()} 件のヒット`);
  if (manifest) taxonomyFile = await referenceFile(manifest.taxonomy, source, signal);
  const needed = new Set(filtered.map(hit => hit.subject)), taxonomy = await readTaxonomy(taxonomyFile, needed, signal, manifest?.taxonomy);
  const missing = [...needed].filter(id => !taxonomy.has(id));
  if (missing.length) warnings.push(`${missing.length} 参照IDの分類パスがありません。元スクリプトと同じく空欄としてLCAを計算しました（例: ${missing.slice(0, 3).join(', ')}）。`);
  let controls = [];
  if (o.internalControl) {
    progress(.96, '内部コントロールを検索', '一致率80%以上・アラインメント長60 bp以上');
    const db = await run('makeblastdb', ['-in','control.fa','-out','control','-dbtype','nucl','-blastdb_version','4'], { files: { 'control.fa': `>internalcontrol\n${o.internalControl}\n` }, outputs: ['control.nhr','control.nin','control.nsq'] });
    await search(db, 'control', [], hits => { for (const hit of hits) controls.push(hit); }, '内部コントロールを検索', '一致率80%以上・アラインメント長60 bp以上',
      undefined, searchPlan(db), { limit: requested, memoryRetries: 0 });
    controls.sort((a,b) => Number(a.query.slice(1)) - Number(b.query.slice(1)));
  }
  const result = annotate(table, filtered, taxonomy, controls);
  let dictionary, japaneseNames;
  progress(.975, '和名・大分類を照合', 'LCA・最上位ヒット');
  try {
    dictionary = await loadJapaneseNames({ signal });
    warnings.push(...dictionary.warnings);
    japaneseNames = addAnnotationJapaneseNames(result.rows, dictionary);
  } catch (error) {
    signal?.throwIfAborted();
    warnings.push(`和名の照合を完了できませんでした。分類結果と大分類を保存します。 ${error.message}`);
  }
  const classify = dictionary?.group ?? taxonomicGroup;
  const groupsByPath = new Map();
  const groupOf = path => {
    if (!groupsByPath.has(path)) groupsByPath.set(path, classify(path));
    return groupsByPath.get(path);
  };
  for (const { annotation } of result.rows) {
    annotation.groups = { lca: groupOf(annotation.lca), topTaxpath: groupOf(annotation.topTaxpath) };
  }
  const renderedHits = rows => rows.map(hit => { const fields = [...hit.fields]; fields[0] = table.rows[Number(hit.query.slice(1))].id; return fields.join('\t'); }).join('\n') + (rows.length ? '\n' : '');
  const manifestOut = { application: 'NAP', stage: 'annotation~rRNA-for-metabarcoding', upstreamCommit: UPSTREAM_COMMIT, blastVersion: '2.16.0+', options: o,
    input: { name: input.tableFile.name, size: input.tableFile.size, ...(sheetName === undefined ? {} : { sheet: sheetName }) }, reference: info,
    execution: { referenceVolumes: shardIndex, prefetchedVolumes, blastBatches: completed, referenceDbsize: info.totalBases, maxTargetSequences: MAX_TARGETS, task: 'megablast', threadsPerWorker: 1, queryGroups: batches.length, concurrency },
    summary: { representatives: result.rows.length, annotated: result.rows.filter(row => row.annotation.lca).length, internalControls: result.rows.filter(row => row.annotation.lca === 'internal_control').length, groups: result.species.length, samples: result.names.length }, warnings,
    elapsedMs: performance.now() - started, ...(japaneseNames ? { japaneseNames } : {}), ...(input.provenance ? { nap: input.provenance } : {}) };
  save('all.cnt.seq.qual.txt', sourceText); save('queries.fasta', outputBlob(batches.map(batch => batch.query.replace(/^>q(\d+)$/gm, (_, index) => '>' + table.rows[Number(index)].id)), { type: 'text/plain;charset=utf-8' }));
  save('blast.tsv', renderedHits(hits)); save('blast.filtered.tsv', renderedHits(filtered)); save('internalcontrol.blast.tsv', renderedHits(controls));
  save('all.cnt.seq.qual.tax.txt', taxTable(result)); save('all.cnt.seq.qual.tax.sp.txt', taxTable(result, result.species));
  const annotationHeaders = ['id', 'lca', 'top.taxpath', 'align.len', 'identity'];
  const annotationRow = ({ id, annotation }) => [id, annotation.lca, annotation.topTaxpath, annotation.length, annotation.identity];
  const tsv = (headers, rows) => [headers, ...rows].map(row => row.join('\t')).join('\n') + '\n';
  save('annotations.tsv', tsv(annotationHeaders, result.rows.map(annotationRow)));
  const enrichedHeaders = [...annotationHeaders, ...annotationGroupHeaders];
  if (japaneseNames) enrichedHeaders.push(...annotationJapaneseHeaders);
  const enrichedRows = result.rows.map(row => {
    const values = [...annotationRow(row), ...annotationGroupValues(row.annotation.groups)];
    if (japaneseNames) values.push(...annotationJapaneseValues(row.annotation.japaneseNames));
    return values;
  });
  save('annotations.ja.tsv', '\uFEFF' + tsv(enrichedHeaders, enrichedRows), 'text/tab-separated-values;charset=utf-8');
  progress(.98, '結果ファイルを作成', '分類集計・Excel・HTML');
  result.manifest = manifestOut;
  try {
    save('all.cnt.seq.qual.tax.sp.xlsx', await annotationWorkbook(result, warnings));
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    warnings.push(error.message);
  }
  save('run.json', JSON.stringify(manifestOut, null, 2) + '\n', 'application/json'); save('pipeline.log', logs.filter(Boolean).join('\n') + '\n');
  result.files = files;
  save('annotation-results.html', annotationResultPage(result), 'text/html;charset=utf-8');
  return result;
}
