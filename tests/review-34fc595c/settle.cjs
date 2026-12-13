// Real overlap. Two processes using unmodified production modules. No timing hooks.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),cp=require('node:child_process');
const S=path.resolve('scripts');
if(process.argv[2]==='rotate'){
 const d=process.argv[3];if(!require(path.join(S,'rotate.js')).maybeRotate(d,1))throw Error('not rotated');
 fs.appendFileSync(path.join(d,'observations.jsonl'),JSON.stringify({ts:'2025-08-01T11:00:00Z',type:'user_prompt',session:'B',message:'please count cobalt'})+'\n');process.exit(0)
}
const R=require(path.join(S,'recall.js')),dates=require(path.join(S,'recall-dates.js'));
function wait(){Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,2)}
async function one(i){
 const d=fs.mkdtempSync(path.join(os.tmpdir(),'clerk-both-')),f=path.join(d,'observations.jsonl'),stamp=path.join(d,'recall.stamp');
 fs.writeFileSync(f,JSON.stringify({ts:'2025-08-01T10:00:00Z',type:'user_prompt',session:'A',message:'please count apricots'})+'\n');
 const rows=()=>dates.dayRecall(d,'2025-08-01').map(x=>x.text);
 if(!R.buildIndex(d).ok)throw Error('seed failed');const before=rows();const past=new Date(Date.now()-3600000);fs.utimesSync(stamp,past,past);
 const child=cp.spawn(process.execPath,[__filename,'rotate',d],{stdio:['ignore','ignore','inherit']});
 const done=new Promise(resolve=>child.on('close',resolve));
 const at=Date.now();
 while(fs.existsSync(f)&&Date.now()-at<2000)wait();
 const sawGap=!fs.existsSync(f);if(!sawGap)throw Error('fixture missed interval');
 const start=Date.now();let result;
 try{result=R.buildIndex(d)}catch(e){result={ok:false,error:e.message}}
 const elapsedMs=Date.now()-start;
 const during=rows(),stillGap=!fs.existsSync(f);
 const status=await done;if(status!==0)throw Error('rotation failed');
 const after=rows(),fresh=fs.existsSync(stamp)&&Date.now()-fs.statSync(stamp).mtimeMs<600000;
 const later=R.buildIndex(d),next=rows();if(!later.ok)throw Error('final control build failed');
 console.log(JSON.stringify({i,before,sawGap,elapsedMs,result,during,stillGap,after,fresh,next}))
}
(async()=>{for(let i=1;i<=4;i++)await one(i)})().catch(e=>{console.error(e);process.exitCode=1});
