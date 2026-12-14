// A closed archive plus a concurrent writer. Every event in the writer is from a different session than the archive.
// The producer uses the actual save and drain functions. Shorten only the writer wait, like the handover fixture.
'use strict';
const fs=require('node:fs'),p=require('node:path'),os=require('node:os'),z=require('node:zlib'),{spawn}=require('node:child_process');
const ix=require(p.resolve('scripts/recall-index'));
const n=Number(process.env.ROWS||10000),kind=process.argv[2]||'deferred';
const dir=fs.mkdtempSync(p.join(os.tmpdir(),'busy-')),log=p.join(dir,'observations.jsonl');
const lines=Array.from({length:n},(_,i)=>JSON.stringify({type:'observation',session:'archive',ts:'2026-11-01T00:00:00Z',tool:'Bash',summary:'orchard '+i+' '+'x'.repeat(120)}));
// A single settled prompt in the first archive, where its session also has later observations.
const variant=process.argv[3]||'inArchive', r={session:'archive',ts:'2026-10-31T23:59:59Z',type:'user_prompt',message:'cobalt',clerk_eid:'b'};
if(variant==='inArchive') lines.push(JSON.stringify(r));
fs.writeFileSync(p.join(dir,'observations_archive_20261101.jsonl.gz'),z.gzipSync(lines.join('\n')+'\n'));
fs.writeFileSync(log,variant==='inLive'?JSON.stringify(r)+'\n':'');
const src=String.raw`const fs=require('fs'),p=require('path'),c=require(p.resolve('scripts/common'));
const [dir,kind]=process.argv.slice(1);const ix=require(require('path').resolve('scripts/recall-index'));process.env.CLERK_APPEND_WAIT_MS='1';let seq=0;
const tick=setInterval(()=>{
 const now=new Date().toISOString();
 const row={session:'other',ts:now,type:'observation',tool:'Bash',summary:'heron '+(++seq)};
 if(kind==='deferred'){
  c.whenNoWriters(dir,()=>c.appendRecord(dir,{session:'other',ts:now,type:'user_prompt',message:'lagoon '+seq}));
 }
 c.appendRecord(dir,row);
 if(kind!=='deferred')fs.writeFileSync(p.join(dir,'recall.dirty'),String(Date.now()));
},20);
// Take a read while still writing. Limit pressure to three seconds even when the builder stalls.
setTimeout(()=>{
 const db=ix.openReader(dir);let hits=null;
 if(db){try{hits=db.prepare("SELECT count(*) n FROM hits WHERE hits MATCH 'orchard'").get().n}finally{db.close()}}
 fs.writeFileSync(p.join(dir,'sample.json'),JSON.stringify({seq,hits}));
 clearInterval(tick);
},Number(process.env.CAP_MS||3000));`;
const w=spawn(process.execPath,['-e',src,dir,kind],{stdio:['ignore','ignore','inherit']});
const sleep=ms=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms);
function snap(){const db=ix.openReader(dir);if(!db)return null;
 try{const count=q=>db.prepare('SELECT count(*) n FROM hits WHERE hits MATCH ?').get(q).n;
 return {archive:count('orchard'),live:count('heron'),late:count('lagoon')};}finally{db.close()}}
let build,during,elapsed;
try{
 sleep(200);const start=Date.now();build=ix.buildIndex(dir);elapsed=Date.now()-start;during=snap();
}finally{w.kill()}
w.once('exit',()=>{
 const actual=fs.readFileSync(log,'utf8');
 const f=p.join(dir,'sample.json');
 const cap=fs.existsSync(f)?JSON.parse(fs.readFileSync(f)):null;
 const settled=ix.buildIndex(dir);
 console.log(JSON.stringify({kind,variant,n,cap,elapsed,writer:(actual.match(/heron /g)||[]).length,deferred:(actual.match(/clerk_eid/g)||[]).length,build,during,settled,after:snap()}));
 fs.rmSync(dir,{recursive:true,force:true});
});

