// Run in a disposable copy of the reviewed tree under an isolated HOME.
const fs=require('node:fs'),p=require('node:path'),os=require('node:os'),http=require('node:http'),crypto=require('node:crypto');
const {spawn,spawnSync}=require('node:child_process'),S=p.resolve('scripts'),H=require(p.join(S,'hooks')),V=require(p.join(S,'versions'));
const read=x=>JSON.parse(fs.readFileSync(x,'utf8')),write=(x,y)=>fs.writeFileSync(x,JSON.stringify(y));
const report=(k,o)=>console.log(k,JSON.stringify(o));
const temp=stem=>fs.mkdtempSync(p.join(os.tmpdir(),stem+'-'));
function home(space=false){
 const root=temp(space?'Staff Member':'agent'),claude=p.join(root,'.claude'),home=p.join(claude,'clerk'),settings=p.join(claude,'settings.json'),project=p.join(root,'project');
 fs.mkdirSync(project);fs.mkdirSync(claude);
 const env={...process.env,HOME:root,USERPROFILE:root,CLAUDE_PROJECT_DIR:project,CLERK_RECALL:'0'};
 const call=(args,extra={})=>spawnSync(process.execPath,args,{env,encoding:'utf8',timeout:20000,...extra});
 function install(){const r=call(['install.js']);if(r.status)throw Error('install '+r.stderr);return r.status;}
 function prompt(){
  const cmd=read(settings).hooks.UserPromptSubmit[0].hooks[0].command;
  const r=spawnSync(cmd,{shell:true,cwd:project,env,timeout:10000,encoding:'utf8',input:JSON.stringify({session_id:'s',cwd:project,prompt:'orchard stock count'})});
  let records=0;try{records=fs.readFileSync(p.join(project,'.claude','clerk','observations.jsonl'),'utf8').trim().split('\n').length}catch{}
  return {exit:r.status,continued:/true/.test(r.stdout||''),records};
 }
 const events=()=>Object.keys(read(settings).hooks);
 return {root,claude,home,settings,env,call,install,prompt,events};
}
const key=crypto.generateKeyPairSync('ed25519');
const pub=key.publicKey.export({format:'der',type:'spki'}).subarray(-32).toString('hex');
let releases={};
function publish(version,extra=true){
 const bytes={};function put(f,b){bytes[f]={b64:b.toString('base64'),sha256:crypto.createHash('sha256').update(b).digest('hex')}}
 for(const f of H.SCRIPTS){
  let b=fs.readFileSync(p.join(S,f));
  if(extra&&f==='hooks.js'){
   const original=b.toString(), modified=original.replace("SessionEnd: 'session-close.js' };","SessionEnd: 'session-close.js', Notification: 'session-close.js' };").replace('SessionEnd: 10 };','SessionEnd: 10, Notification: 10 };');
   if(modified===original)throw Error('sixth fixture did not apply');b=Buffer.from(modified);
  }
  put(f,b);
 }
 put('VERSION',Buffer.from(version+'\n'));
 const bin=Buffer.from(JSON.stringify({name:'the-clerk',version,files:bytes})),name='clerk-'+version+'.json';
 releases={'clerk-stable.json':JSON.stringify({version,bundle:name}),[name]:bin,[name+'.sig']:crypto.sign(null,bin,key.privateKey).toString('hex')};
}
const server=http.createServer((q,r)=>{const item=releases[p.basename(q.url)];if(!item)r.writeHead(404);r.end(item)});
function setup(){
 const h=home();h.install();
 write(p.join(h.home,'update.json'),{channel:'stable',url:'http://127.0.0.1:'+server.address().port,pubkey:pub});
 return h;
}
async function update(h,crash='',force=true){
 return new Promise((resolve,reject)=>{
  const proc=spawn(process.execPath,[p.join(h.home,'run.js'),'update.js','--check',...(force?['--force']:[])],{env:{...h.env,CLERK_TEST_CRASH:crash},timeout:25000});
  let data='';proc.stdout.on('data',x=>data+=x);proc.stderr.resume();proc.on('error',reject);
  proc.on('close',code=>{let reply={};try{reply=JSON.parse(data.trim())}catch{}
   resolve({code,result:reply.result,hooks:reply.hooks,events:h.events().length,sixth:h.events().includes('Notification')});});
 });
}
async function main(){

 await new Promise(ok=>server.listen(0,'127.0.0.1',ok));
 const versionDir=(h,v)=>p.join(h.home,'versions',v);
 const withdraw=(h,v,file)=>fs.renameSync(p.join(versionDir(h,v),file||''),p.join(h.root,'lost-'+v+(file||'')));
 const receipt=h=>{try{return read(p.join(h.home,'hooks-registered.json')).version}catch{return null}};
 const counts=h=>Object.fromEntries(Object.entries(read(h.settings).hooks||{}).map(([name,groups])=>[name,groups.flatMap(g=>g.hooks).length]));
 const mature=(h,sameDay=false)=>{
  const lock=p.join(h.home,'update.lock'),state=p.join(h.home,'update-state.json'),past=new Date(Date.now()-48*3600*1000);
  if(fs.existsSync(lock))fs.utimesSync(lock,past,past);
  const prev=fs.existsSync(state)?read(state):{};
  write(state,{...prev,lastCheck:(sameDay?new Date():past).toISOString()});
 };
 for (const file of ['', 'user-prompt.js','common.js']){
  publish('1.3.1');
  const h=setup();const firstInstall=await update(h);
  const baseline=h.prompt();
  withdraw(h,'1.3.1',file);
  const afterLoss=h.prompt(),running=V.runningVersion(h.home),recheck=await update(h);
  const repairedEntry=fs.existsSync(p.join(versionDir(h,'1.3.1'),file||'user-prompt.js'));
  const beforeUpgrade=h.prompt();
  publish('1.3.2');const next=await update(h);
  const selected=V.readActive(h.home);
  const folders=fs.readdirSync(p.join(h.home,'versions'));
  withdraw(h,'1.3.2','');
  const second=h.prompt();
  report('loss-'+(file||'whole'),{firstInstall,baseline,afterLoss,running,recheck,repairedEntry,beforeUpgrade,next,selected,folders,second});
 }
 {
  const h=setup();publish('1.3.1');await update(h);withdraw(h,'1.3.1','user-prompt.js');const before=h.prompt();
  publish('1.3.2');const next=await update(h);const selected=V.readActive(h.home);
  const remained=fs.readdirSync(p.join(h.home,'versions'));withdraw(h,'1.3.2','');
  report('noRecheck',{before,next,selected,remained,after:h.prompt()});
 }
 {
  const h=setup();publish('1.3.1');const cut=await update(h,'activated');mature(h);
  withdraw(h,'1.3.1','hooks.js');const once=await update(h,'',false);
  const again=await update(h);report('hookLoss',{cut,once,again,receipt:receipt(h),current:V.hooksCurrent(h.home,h.settings),counts:counts(h)});
 }
 for(const sameDay of [true,false]){
  const h=setup();publish('1.3.1');const cut=await update(h,'activated');mature(h,sameDay);
  const dead=http.createServer();await new Promise(ok=>dead.listen(0,'127.0.0.1',ok));const n=dead.address().port;await new Promise(ok=>dead.close(ok));
  const cfg=p.join(h.home,'update.json');write(cfg,{...read(cfg),url:'http://127.0.0.1:'+n});
  const later=await update(h,'',false),again=await update(h,'',false);
  report(sameDay?'offlineToday':'offlineDue',{cut,later,again,counts:counts(h),receipt:receipt(h),works:h.prompt()});
 }
 {
  const h=home(); write(h.settings,{hooks:[],otherSetting:17});
  const r=h.call(['install.js']);report('array',{exit:r.status,warning:/WARNING: hooks/.test(r.stdout),events:h.events(),receipt:receipt(h),settings:read(h.settings)});
 }
 {
  const h=home(); write(h.settings,{hooks:{UserPromptSubmit:'bad shape',Extra:{custom:'keep me'}},otherSetting:17});
  const origin=fs.readFileSync(h.settings,'utf8');const r=h.call(['install.js']);
  report('eventShape',{exit:r.status,warning:/WARNING: hooks/.test(r.stdout),events:h.events(),receipt:receipt(h),unchanged:origin===fs.readFileSync(h.settings,'utf8'),extraKept:!!read(h.settings).hooks.Extra});
 }
 {
  const h=home();h.install();const config=read(h.settings);
  config.hooks.OtherEvent={unrecognized:'keep for its owner'};
  write(h.settings,config);
  const origin=fs.readFileSync(h.settings,'utf8');
  const result=h.call(['uninstall.js']);
  report('uninstallShape',{exit:result.status,unchanged:origin===fs.readFileSync(h.settings,'utf8'),extraKept:!!read(h.settings).hooks?.OtherEvent,programKept:fs.existsSync(p.join(h.home,'run.js'))});
 }
 {
  const h=home();h.install();const before=h.prompt();
  const result=h.call(['uninstall.js']),result2=h.call(['uninstall.js']);
  report('uninstallControl',{before,first:result.status,again:result2.status,ownHooksGone:!read(h.settings).hooks?.UserPromptSubmit,programGone:!fs.existsSync(p.join(h.home,'run.js'))});
 }

}
main().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>server.close());
