export function alignmentViewer(container, alignments) {
  container.replaceChildren();
  const controls=document.createElement('div');controls.className='viewer-controls';
  const select=document.createElement('select'); select.setAttribute('aria-label','アラインメントを選択');
  for(const item of alignments) {const o=document.createElement('option');o.value=item.id;o.textContent=item.id;select.append(o);}
  const zoom=document.createElement('input');zoom.type='range';zoom.min='8';zoom.max='24';zoom.value='13';zoom.setAttribute('aria-label','塩基の表示サイズ');
  const label=document.createElement('label'); label.textContent='差分を強調 ';
  const diff=document.createElement('input');diff.type='checkbox';diff.checked=true;label.append(diff);
  controls.append(select,document.createTextNode('拡大 '),zoom,label);
  const info=document.createElement('p');info.className='viewer-info';
  const wrap=document.createElement('div');wrap.className='viewer-scroll';wrap.tabIndex=0;
  wrap.setAttribute('role','region');wrap.setAttribute('aria-label','アラインメントの位置');
  wrap.style.cssText='overflow:auto;max-height:480px;background:#fff;border:1px solid #d9e3df;border-radius:10px;overflow-anchor:none;';
  const surface=document.createElement('div');
  const canvas=document.createElement('canvas');
  canvas.style.cssText='display:block;position:sticky;top:0;left:0;max-width:100%;max-height:100%;';
  surface.append(canvas);wrap.append(surface);container.append(controls,info,wrap);
  const row=23,maxSurface=16_000_000;
  const colors={A:'#d4eadb',C:'#d2e7fa',G:'#fff1c4',T:'#f7d6d4',U:'#f7d6d4','-':'#eef1f0'};
  let records=[], length=0, firstColumn=0, frame=0;
  const namesWidth=width=>Math.min(200,Math.floor(width*.55));

  function layout() {
    surface.style.height=Math.min(maxSurface,(records.length+1)*row)+'px';
    if(!wrap.clientWidth) return;
    const size=Number(zoom.value);
    const contentWidth=Math.min(maxSurface,namesWidth(wrap.clientWidth)+length*size);
    surface.style.width=`max(100%, ${contentWidth}px)`;
    const maxColumn=Math.max(0,length-Math.max(1,Math.floor((wrap.clientWidth-namesWidth(wrap.clientWidth))/size)));
    wrap.scrollLeft=maxColumn ? Math.min(firstColumn,maxColumn)/maxColumn*(wrap.scrollWidth-wrap.clientWidth) : 0;
    draw();
  }
  function load() {
    const item=alignments.find(i=>i.id===select.value);if(!item) return;
    records=[];
    for(const line of item.alignment.split(/\r?\n/)) {
      if(line.startsWith('>')) records.push({id:line.slice(1),seq:''});else if(line.trim() && records.length) records.at(-1).seq+=line.trim().toUpperCase();
    }
    length=records[0]?.seq.length||0;firstColumn=0;wrap.scrollTop=0;layout();
  }
  function draw() {
    const width=wrap.clientWidth,height=wrap.clientHeight;
    if(!width || !height) return;
    const size=Number(zoom.value),names=namesWidth(width),visible=Math.max(1,Math.floor((width-names)/size));
    const maxColumn=Math.max(0,length-visible),horizontalRange=wrap.scrollWidth-width;
    firstColumn=horizontalRange ? Math.round(wrap.scrollLeft/horizontalRange*maxColumn) : 0;
    const endColumn=Math.min(length,firstColumn+visible);
    const verticalRange=wrap.scrollHeight-height;
    const top=verticalRange ? wrap.scrollTop/verticalRange*((records.length+1)*row-height) : 0;
    const firstRow=Math.floor(top/row),endRow=Math.min(records.length+1,Math.ceil((top+height)/row));
    const dpr=devicePixelRatio||1,pixelWidth=Math.round(width*dpr),pixelHeight=Math.round(height*dpr);
    if(canvas.width!==pixelWidth) canvas.width=pixelWidth;
    if(canvas.height!==pixelHeight) canvas.height=pixelHeight;
    canvas.style.width=width+'px';canvas.style.height=height+'px';
    const ctx=canvas.getContext('2d');ctx.setTransform(dpr,0,0,dpr,0,0);ctx.fillStyle='#ffffff';ctx.fillRect(0,0,width,height);ctx.font='12px ui-monospace,monospace';
    const nameLimit=Math.max(1,Math.floor((names-16)/ctx.measureText('M').width));
    for(let index=firstRow;index<endRow;index++) {
      const y=index*row-top;
      if(index===0) {
        ctx.fillStyle='#547068';
        for(let p=firstColumn;p<endColumn;p++) if(p%10===0) ctx.fillText(String(p+1),names+(p-firstColumn)*size,y+16);
        continue;
      }
      const r=records[index-1];
      ctx.fillStyle=index===1?'#173e32':'#567168';ctx.fillText(r.id.length>nameLimit?r.id.slice(0,nameLimit-1)+'…':r.id,8,y+16);
      for(let p=firstColumn;p<endColumn;p++) {
        const b=r.seq[p],x=names+(p-firstColumn)*size,same=index>1 && b===records[0].seq[p];
        ctx.fillStyle=diff.checked && same?'#f4f6f5':colors[b]||'#e5def3';ctx.fillRect(x,y,size-1,row-1);
        ctx.fillStyle=diff.checked && same?'#a7b6b1':'#25453b';ctx.fillText(b||'',x+2,y+16);
      }
    }
    info.textContent=`${records.length} 配列 · ${length.toLocaleString()} 列 · 表示 ${length?firstColumn+1:0}–${endColumn}　A 緑 / C 青 / G 黄 / T 赤`;
  }
  select.onchange=load;zoom.oninput=layout;diff.onchange=draw;
  wrap.onscroll=()=>{
    if(frame) return;
    frame=requestAnimationFrame(()=>{frame=0;draw();});
  };
  const observer=new ResizeObserver(layout);observer.observe(wrap);load();
  return {select:id=>{select.value=id;load();},dispose:()=>{observer.disconnect();wrap.onscroll=null;cancelAnimationFrame(frame);}};
}
export function viewerHtml(alignments) {
  const payload=JSON.stringify(alignments).replace(/</g,'\\u003c');
  return `<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>get-consensus alignment viewer</title><style>body{font-family:system-ui;background:#f5f8f6;color:#173e32;margin:32px}select{max-width:60%;padding:8px}input,select{margin:6px}.viewer-controls{display:flex;align-items:center;flex-wrap:wrap;gap:10px}.viewer-info{font-size:13px}</style><h1>Consensus alignments</h1><p>ローカルで開けるアラインメントビューアー</p><div id="viewer"></div><script>(${alignmentViewer.toString()})(document.querySelector('#viewer'),${payload});</script></html>`;
}
