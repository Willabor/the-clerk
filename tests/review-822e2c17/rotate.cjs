// Scheduling only. The operations use production readers, builder, and rotate. Synthetic records.
const fs=require('node:fs'),p=require('node:path'),os=require('node:os'),{spawnSync}=require('node:child_process');
const S=p.resolve('scripts'),rec=require(p.join(S,'recall')),dates=require(p.join(S,'recall-dates')),rot=require(p.join(S,'rotate'));
const sq=rec.sqlite(), day='2025-07-18';
const ask=(m,s)=>JSON.stringify({type:'user_prompt',ts:day+'T10:00:00Z',message:m,session:s})+'\n';
const tell=(m,s)=>JSON.stringify({type:'observation',ts:day+'T10:05:00Z',tool:'post_to_chat',summary:m,session:s})+'\n';
function project(){
 const dir=fs.mkdtempSync(p.join(os.tmpdir(),'rotation-')),file=p.join(dir,'observations.jsonl');
 const original=ask('apricot orchard north','one')+tell('orchard count 72','one');
 fs.writeFileSync(file,original);
 const rotate=()=>{
   if(!rot.maybeRotate(dir,1))throw Error('no rotation');
   fs.appendFileSync(file,ask('cobalt shelves west','two')+tell('cobalt count 13','two'));
 };
 const read=()=>dates.dayRecall(dir,day).map(r=>[r.text,r.told]).sort();
 const build=(rebuild=false)=>{const r=rec.buildIndex(dir,{rebuild});if(!r.ok)throw Error(r.why)};
 return {dir,file,original,rotate,read,build};
}

const show=(name,x)=>console.log(name,JSON.stringify(x));
const stamp=h=>p.join(h.dir,'recall.stamp');
function begin(){
 const h=project();h.build();const old=new Date(Date.now()-48*3600*1000);fs.utimesSync(stamp(h),old,old);return h
}
const fresh=h=> Date.now()-fs.statSync(stamp(h)).mtimeMs<600000;
{
 const h=begin(),before=h.read();
 const list=fs.readdirSync;let rotations=0;
 // The builder lists the archives. Rotation finishes before it opens the live path.
 fs.readdirSync=function(dir,...args){const names=list.call(this,dir,...args);if(dir===h.dir&&!rotations){rotations++;fs.readdirSync=list;h.rotate()}return names};
 let result;try{result=rec.buildIndex(h.dir)}finally{fs.readdirSync=list}
 const after=h.read(),current=fresh(h),scheduled=rec.refreshInBackground(h.dir);
 if(!rotations)throw Error('schedule not reached');
 if(!scheduled)h.build();
 show('afterListing',{rotations,before,result,after,current,scheduled,second:h.read()});
}
{
 const h=begin(),before=h.read();let atRename,result,current;
 const move=fs.renameSync;
 // The real rotation renames away the log before doing settle(), i.e. while no replacement exists.
 fs.renameSync=function(file,dst){const r=move.call(this,file,dst);if(file===h.file){fs.renameSync=move;
   try{result=rec.buildIndex(h.dir)}catch(e){result={ok:false,error:e.message}}
   atRename=h.read();current=fresh(h)
 }return r};
 try {h.rotate()} finally{fs.renameSync=move}
 if(!atRename)throw Error('schedule not reached');
 const after=h.read();h.build();show('inSettle',{before,result,atRename,current,after,second:h.read()});
}
{
 const h=begin(),before=h.read();h.rotate();
 // Observe every externally committed snapshot from a separate read-only connection via the production date query.
 const proto=sq.DatabaseSync.prototype,exec=proto.exec,reads=[];
 proto.exec=function(sql,...args){const r=exec.call(this,sql,...args);if(/^COMMIT/i.test(sql))reads.push(h.read());return r};
 try{h.build()}finally{proto.exec=exec}
 show('commits',{before,reads,after:h.read()});
}
{
 const h=begin();const before=h.read();h.rotate();h.build();
 const after=h.read();h.build(true);show('ordinary',{before,after,rebuilt:h.read()});
}
