// End-to-end writer path. Defer 21 observations, then B, so one 20-item drain cannot reach it.
const fs=require('node:fs'),p=require('node:path'),os=require('node:os');
const S=p.resolve('scripts'),c=require(p.join(S,'common')),rot=require(p.join(S,'rotate')),dates=require(p.join(S,'recall-dates')),ix=require(p.join(S,'recall-index'));
const dir=fs.mkdtempSync(p.join(os.tmpdir(),'handover-')),day='2026-12-08';
const queue=()=>fs.readdirSync(p.join(dir,'pending')).length;
const row=(n,what)=>({session:'s',ts:day+'T11:0'+n+':00Z',...what});
const ask=(n,message)=>row(n,{type:'user_prompt',message});
const reply=(n,summary)=>row(n,{type:'observation',tool:'post_to_chat',summary});
const other={session:'x',type:'observation',ts:day+'T11:02:00Z',tool:'Bash',summary:'unrelated'};
c.appendRecord(dir,ask(1,'Apricot orchard'));
c.appendRecord(dir,reply(2,'Twelve apricots'));
process.env.CLERK_APPEND_WAIT_MS='1';
if(!c.whenNoWriters(dir,()=>{
  for(let i=0;i<21;i++)c.appendRecord(dir,other);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,4);
  c.appendRecord(dir,ask(3,'Cobalt umbrellas'));
}).ran)throw Error('holder');
const waited=queue();
c.appendRecord(dir,reply(4,'Seven cobalt umbrellas'));
const left=queue();
if(!rot.maybeRotate(dir,1))throw Error('no rotation');
c.appendRecord(dir,other);
const drained=queue();
if(!fs.readFileSync(p.join(dir,'observations.jsonl'),'utf8').includes('Cobalt umbrellas'))throw Error('did not cross');
const proto=ix.sqlite().DatabaseSync.prototype,orig=proto.exec,visible=[];
const read=()=>dates.dayRecall(dir,day).map(r=>[r.text,r.told]);
proto.exec=function(sql){const r=orig.apply(this,arguments);if(/^COMMIT/i.test(sql))visible.push(read());return r};
try{
  const build=ix.buildIndex(dir);
  console.log(JSON.stringify({waited,left,drained,build,visible,end:read()}));
}finally{proto.exec=orig;fs.rmSync(dir,{recursive:true,force:true})}
