// Observe committed states only. No writes from probes. All inputs settled before build, except in 'moving'.
const fs=require('node:fs'), p=require('node:path'), os=require('node:os'), z=require('node:zlib');
const S=p.resolve('scripts'),rec=require(p.join(S,'recall')),dates=require(p.join(S,'recall-dates'));
const proto=rec.sqlite().DatabaseSync.prototype, orig=proto.exec;
const day='2026-11-29', ask=(n,message,more={})=>({type:'user_prompt',session:'s',ts:day+'T10:0'+n+':00Z',message,...more});
const tell=(n,summary)=>({type:'observation',session:'s',ts:day+'T10:0'+n+':00Z',tool:'post_to_chat',summary});
const rows=xs=>xs.map(x=>JSON.stringify(x)+'\n').join('');
function trial(kind) {
  const d=fs.mkdtempSync(p.join(os.tmpdir(),'reader-'));
  const a=ask(1,'Apricot orchard question'), one=tell(2,'Twelve apricots');
  const b=ask(3,'Cobalt umbrella question',{clerk_eid:'late-b'}),two=tell(4,'Seven cobalt umbrellas');
  const arch=(i,xs)=>fs.writeFileSync(p.join(d,'observations_archive_2026112'+i+'.jsonl.gz'),z.gzipSync(rows(xs)));
  const live=p.join(d,'observations.jsonl');
  const inQueue=kind==='waiting';
  if (kind==='wake') b.message='<task-notification> new turn';
  arch(1,kind==='same'?[a,one,two,b]:[a,one,two]);
  if(kind==='next')arch(2,[b]);
  if(inQueue){fs.mkdirSync(p.join(d,'pending')); fs.writeFileSync(p.join(d,'pending','late-b.json'),JSON.stringify(b))}
  fs.writeFileSync(live,rows(['live','wake','rebuild','moving'].includes(kind)?[b]:[]));
  const snaps=[];let reading=false;
  const snap=()=>{reading=true;try{
    const today=dates.dayRecall(d,day).map(h=>[h.text,h.told]);
    const outcome=rec.query(d,'apricot orchard').map(h=>[h.ask,h.told]);
    const reply=rec.query(d,'seven cobalt').map(h=>[h.ask,h.told]);
    return {today,outcome,reply}
  }finally{reading=false}};
  proto.exec=function(sql){const r=orig.apply(this,arguments);if(!reading&&/^COMMIT\b/i.test(sql.trim())) snaps.push(snap());return r};
  // Moving only: advance the dirty mark once inside each final publication. Skip retry sleeps.
  const wait=Atomics.wait,stat=fs.statSync;
  let pulses=0;
  if(kind==='moving'){
    const f=p.join(d,'recall.dirty');fs.writeFileSync(f,'');Atomics.wait=()=>{};
    fs.statSync=function(file,...args){if(file===f){const sec=1701000000+(++pulses);fs.utimesSync(f,sec,sec)}return stat.call(this,file,...args)};
  }
  try{
    const build=rec.buildIndex(d,{rebuild:kind==='rebuild'});
    const end=snap(); proto.exec=orig; fs.statSync=stat; Atomics.wait=wait;
    const settle=rec.buildIndex(d),again=snap();
    console.log(JSON.stringify({kind,build,snaps,end,pulses,settle,again}));
  }finally{proto.exec=orig;Atomics.wait=wait;fs.statSync=stat;fs.rmSync(d,{recursive:true,force:true})}
}
for(const k of ['live','next','wake','same','waiting','rebuild','moving'])trial(k);
