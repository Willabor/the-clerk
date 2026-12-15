// Real deferred writes and real rotation. Move the dirty timestamp only on final-publication checks.
// Do not touch the archive, log, queue or SQLite between publication attempts.
'use strict';
const fs=require('node:fs'), os=require('node:os'), p=require('node:path');
const S=p.resolve('scripts'), c=require(p.join(S,'common')),rot=require(p.join(S,'rotate'));
const ix=require(p.join(S,'recall-index')),dates=require(p.join(S,'recall-dates')),rec=require(p.join(S,'recall'));
const day='2026-12-08', ts=n=>day+'T11:0'+n+':00.000Z',sess='s';
const a={type:'user_prompt',ts:ts(1),session:sess,message:'Apricot orchard'};
const tell=(n,summary)=>({type:'observation',ts:ts(n),session:sess,tool:'post_to_chat',summary});
const replyA=tell(2,'Twelve apricots'),replyB=tell(4,'Seven cobalt umbrellas');
const other={type:'observation',ts:ts(5),session:'x',tool:'Bash',summary:'unrelated'};
process.env.CLERK_APPEND_WAIT_MS='1';
function test(mode,warm){
 const dir=fs.mkdtempSync(p.join(os.tmpdir(),'clerk-boundary-'));
 const b={type:'user_prompt',ts:ts(3),session:sess,message:'Cobalt umbrellas'};
 const proto=ix.sqlite().DatabaseSync.prototype,exec=proto.exec,stat=fs.statSync,wait=Atomics.wait;
 const dirty=p.join(dir,'recall.dirty');
 const release=()=>{fs.statSync=stat;Atomics.wait=wait;proto.exec=exec};
 try{
   c.appendRecord(dir,a);c.appendRecord(dir,replyA);
   if (warm&&!ix.buildIndex(dir).ok)throw Error('warm seed');
   if (mode==='archived'){
    // A single deferred B. b is written before B by appendRecord, which then drains B into the same file.
    if(!c.whenNoWriters(dir,()=>c.appendRecord(dir,b)).ran)throw Error('defer');
    c.appendRecord(dir,replyB);
   }else{
    if (mode==='plain')c.appendRecord(dir,b);
    c.appendRecord(dir,replyB);
   }
   if(!rot.maybeRotate(dir,1))throw Error('rotation');
   if(!['archived','plain'].includes(mode)){
    if (mode==='wake') b.message='<task-notification>turn';
    if (mode==='nextSession') b.session='x';
    if (mode==='later') b.ts=ts(6);
    if (mode==='equal') b.ts=ts(4);
    if (!c.whenNoWriters(dir,()=>c.appendRecord(dir,b)).ran)throw Error('defer');
    if (mode!=='pending') c.appendRecord(dir,other);
   }
   const pending=fs.existsSync(p.join(dir,'pending'))?fs.readdirSync(p.join(dir,'pending')).length:0;
   fs.writeFileSync(dirty,'');
   let pulses=0,probe=false;
   const snapshot=()=>{
    probe=true;
    try{
     const db=ix.openReader(dir);if(!db)return null;
     let counts;
     try{counts=db.prepare("SELECT count(*) n, sum(CASE WHEN src='observations.jsonl' THEN 1 ELSE 0 END) live FROM hits WHERE hits MATCH 'orchard OR seven'").get()}finally{db.close()}
     return {counts,day:dates.dayRecall(dir,day).map(h=>[h.text,h.told]),
       forward:rec.query(dir,'apricot orchard').map(h=>[h.ask,h.told]),
       reverse:rec.query(dir,'seven cobalt').map(h=>[h.ask,h.told])};
    }finally{probe=false}
   };
   const commits=[];
   proto.exec=function(sql){const r=exec.apply(this,arguments);if(!probe&&/^COMMIT/i.test(sql))commits.push(snapshot());return r};
   fs.statSync=function(file,...args){if(file===dirty){const t=1701000000+(++pulses);fs.utimesSync(file,t,t)}return stat.call(this,file,...args)};
   Atomics.wait=function(...args){return args[3]>=50?'timed-out':wait.apply(this,args)};
   const build=ix.buildIndex(dir);release(); const during=snapshot();
   const settle=ix.buildIndex(dir),end=snapshot();
   const again=ix.buildIndex(dir),final=snapshot();
   console.log(JSON.stringify({mode,warm,pending,pulses,build,commits,during,settle,end,again,final}));
 }finally{release();fs.rmSync(dir,{recursive:true,force:true})}
}
for(const warm of [false,true])for(const mode of ['plain','archived','pending','live','wake','equal','nextSession','later'])test(mode,warm);

