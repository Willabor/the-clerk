// Real writer, real production rotation, SQLite observers. No changes to the product or its timing.
'use strict';
const fs=require('node:fs'),p=require('node:path'),os=require('node:os'),{spawn}=require('node:child_process');
const S=p.resolve('scripts'),ix=require(p.join(S,'recall-index')),rot=require(p.join(S,'rotate'));
const sleep=ms=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms);
const n=Number(process.env.ROWS||6000);
const rec=(summary)=>JSON.stringify({type:'observation',ts:'2026-12-10T13:25:25Z',session:'s',tool:'Bash',summary})+'\n';
const dir=fs.mkdtempSync(p.join(os.tmpdir(),'handover-')),live=p.join(dir,'observations.jsonl');
const kind=process.argv[2]||'warm';
fs.writeFileSync(live,rec('apricotoriginal'));
if(kind==='warm'&&!ix.buildIndex(dir).ok)throw Error('seed');
fs.appendFileSync(live,Array.from({length:n},(_,i)=>rec('neworchard entry'+i+' '+('w'.repeat(180)))).join(''));
if(!rot.maybeRotate(dir,1))throw Error('no rotation');
const code=String.raw`const fs=require('fs'),p=require('path'),dir=process.argv[1],f=p.join(dir,'observations.jsonl');
let n=0;setInterval(()=>fs.writeFileSync(p.join(dir,'recall.dirty'),''),20);
setInterval(()=>fs.appendFileSync(f,JSON.stringify({type:'observation',session:'w',ts:new Date().toISOString(),tool:'Bash',summary:'heron number'+(n++)})+'\n'),5);`;
function read(){
  const db=ix.openReader(dir);if(!db)return null;
  try {const count=q=>db.prepare('SELECT count(*) c FROM hits WHERE hits MATCH ?').get(q).c;
    return {old:count('apricotoriginal'),fresh:count('neworchard'),live:count('heron'),archives:db.prepare("SELECT count(*) n FROM sources WHERE name <> 'observations.jsonl'").get().n}
  }finally{db.close()}
}
const w=spawn(process.execPath,['-e',code,dir],{stdio:['ignore','ignore','inherit']});
let busy,snapshot,elapsed,written;
const states=[],proto=ix.sqlite().DatabaseSync.prototype,orig=proto.exec;
proto.exec=function(sql){
  const r=orig.apply(this,arguments);
  if(/^COMMIT/i.test(sql)) states.push(read());
  return r;
};
try{
 sleep(170); const start=Date.now();
 const before=fs.statSync(live).size;
 busy=ix.buildIndex(dir); elapsed=Date.now()-start;
 snapshot=read();written=fs.statSync(live).size-before;
}finally{w.kill()}
w.once('exit',()=>{
  fs.appendFileSync(live,rec('heron ending'));
  const settle=ix.buildIndex(dir);
  console.log(JSON.stringify({kind,n,busy,states,elapsed,written,snapshot,settle,after:read()}));
  fs.rmSync(dir,{recursive:true,force:true});
});
