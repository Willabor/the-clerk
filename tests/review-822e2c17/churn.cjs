// Disk scheduling at boundaries. Each change is real. No fake reads or writes from SQLite.
const fs=require('node:fs'),os=require('node:os'),p=require('node:path'),z=require('node:zlib');
const S=p.resolve('scripts'),ix=require(p.join(S,'recall-index')),rot=require(p.join(S,'rotate')),c=require(p.join(S,'common'));
function run(kind){
 const d=fs.mkdtempSync(p.join(os.tmpdir(),'churn-')),live=p.join(d,'observations.jsonl'),dirty=p.join(d,'recall.dirty');
 const record=s=>JSON.stringify({type:'observation',session:'x',ts:'2026-12-01T10:00:00Z',tool:'Bash',summary:'quartz '+s})+'\n';
 const a=p.join(d,'observations_archive_20261201.jsonl.gz'),b=p.join(d,'observations_archive_20261202.jsonl');
 fs.writeFileSync(a,z.gzipSync(record('one')));fs.writeFileSync(b,record('two'));
 fs.writeFileSync(live,record('three'));fs.writeFileSync(dirty,'');
 const proto=ix.sqlite().DatabaseSync.prototype,exec=proto.exec,stat=fs.statSync,wait=Atomics.wait,read=fs.readFileSync;
 const flight=c.rotationInFlight;let moved=0,pulses=0,first=true,build,commits=[];
 function snap(){const db=ix.openReader(d);if(!db)return [];try{return db.prepare("SELECT text FROM hits WHERE hits MATCH 'quartz' ORDER BY text").all().map(r=>r.text)}finally{db.close()}}
 function compress(){moved+=rot.compressOld(d,1)}
 proto.exec=function(sql){const ans=exec.apply(this,arguments);if(/^COMMIT\b/i.test(sql.trim())){
   commits.push(snap());if(kind==='between'&&commits.length===1)compress();
 }return ans};
 fs.readFileSync=function(file,...args){if(file===b&&kind==='before-open'&&first){first=false;compress()}return read.call(this,file,...args)};
 if(kind==='transient'||kind==='plain'){
  if(kind==='transient')c.rotationInFlight=function(dir){
    if(first){first=false;return c.asOnlyRotator(d,()=>{moved++;return flight(dir)}).value}return flight(dir)
  };
  Atomics.wait=()=>{}; // skip retry sleeps
  fs.statSync=function(file,...args){if(file===dirty){const t=1701000000+(++pulses);fs.utimesSync(file,t,t)}return stat.call(this,file,...args)};
 }
 try{build=ix.buildIndex(d)}catch(e){build={threw:e.code||String(e),line:e.stack.split('\n').find(x=>x.includes('scripts/recall-'))?.trim()}}
 finally{fs.statSync=stat;fs.readFileSync=read;Atomics.wait=wait;proto.exec=exec;c.rotationInFlight=flight}
 const visible=snap(),settle=ix.buildIndex(d);
 console.log(JSON.stringify({kind,moved,pulses,build,commits,visible,settle,end:snap()}));
 fs.rmSync(d,{recursive:true,force:true});
}
for(const k of ['plain','transient','between','before-open'])run(k)
