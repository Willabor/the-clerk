'use strict';
const fs=require('node:fs'), path=require('node:path'), cp=require('node:child_process'), crypto=require('node:crypto'), assert=require('node:assert');
const S=path.resolve('scripts'), recall=require(path.join(S,'recall.js'));
const topic='Mattermost hardware acceleration delayed startup';
const ts=i=>'2026-07-'+String(i+1).padStart(2,'0')+'T14:10:00.000Z';
const write='mcp__spike-chat__write_plan';
function call(tool,input,reply){return {tool,input,reply};}
function post(text){return call('mcp__spike-chat__post_to_chat',{to:'Test',text},'posted');}
function plan(arg,err,tool=write){
  const input={base_version:0,...arg}, v=input.base_version+1;
  const text=err ? "error: "+err : ((v===1?'created':'updated')+' "'+input.plan+'" as version '+v+' ('+Buffer.byteLength(input.body)+' bytes, sha256 '+crypto.createHash('sha256').update(input.body).digest('hex').slice(0,12)+'…). Next write on this plan must use base_version '+v+'.');
  return call(tool,input,{content:[{type:'text',text}],...(err?{isError:true}:{})});
}
function test(id,prompt,calls) {
  const p=fs.mkdtempSync(path.join(process.env.URAN_CASE_ROOT||'/tmp','uran-clerk-')), dir=path.join(p,'.claude','clerk'), file=path.join(dir,'observations.jsonl');
  const env={...process.env,CLAUDE_PROJECT_DIR:p,CLERK_SKILL_DIRS:'/tmp/uran-empty-skills'};
  function run(name,args=[],input={}) {
    const r=cp.spawnSync(process.execPath,[path.join(S,name+'.js'),...args],{env,encoding:'utf8',timeout:15000,input:JSON.stringify({cwd:p,...input})});
    assert.equal(r.status,0,r.stderr); return r.stdout;
  }
  calls.forEach(({tool,input,reply},i)=>run('capture',[],{session_id:'test'+i,tool_name:tool,tool_input:input,tool_response:reply}));
  const rows=fs.readFileSync(file,'utf8').trim().split('\n').map(s=>JSON.parse(s));
  assert.equal(rows.length,calls.length);
  // Change just the dates so every captured row is outside the recent window.
  rows.forEach((r,i)=>r.ts=ts(i));
  fs.writeFileSync(file,rows.map(r=>JSON.stringify(r)).join('\n')+'\n');
  const build=run('recall',['--dir',dir,'--index']); assert(!build.includes('locked'));
  if (process.env.REBUILD==='1') assert(!run('recall',['--dir',dir,'--rebuild','--index']).includes('locked'));
  const pool=recall.query(dir,prompt,{limit:40}), plans=recall.plansFor(dir,prompt);
  let message=prompt;
  if (id==='wake'){
    const wakefile=path.join(p,'synthetic-wake.txt');
    fs.writeFileSync(wakefile,JSON.stringify({wake:prompt}));
    message='<task-notification><output-file>'+wakefile+'</output-file></task-notification>';
  }
  const out=JSON.parse(run('user-prompt',[],{session_id:'now',prompt:message}));
  const ctx=out.hookSpecificOutput?.additionalContext||'';
  const past=(ctx.split('Your past work on this:\n')[1]||'').split('\n').filter(Boolean);
  const pointers=(ctx.split('Your plans on this (read before you act):\n')[1]||'').split('\n').filter(s=>s.startsWith('- plan '));
  console.log(JSON.stringify({id,prompt,names:recall.names(prompt),pool:pool.map(h=>h.session),plans,pointers,past:past.map(t=>t.slice(0,135)),raw:rows.map(r=>({len:r.summary.length,slugAt:r.summary.indexOf('"plan":'),tool:r.tool,err:r.response?.includes('CONFLICT')}))}));
}
const first=(m)=>post('Mattermost on '+m+' is fixed. Hardware repaired.');
const pack=(m)=>Array.from({length:5},(_,i)=>post(topic+' on '+m(i)+' completed'));
test('machine', 'GM1 '+topic,[first('GM1'),...pack(i=>'GM1'+i)]);
test('machineTwin', 'GM1 '+topic,[first('GM1'),...pack(i=>'LM1'+i)]);
test('host','nex-mm2 '+topic,[first('nex-mm2'),...pack(i=>'nex-mm2'+i)]);
test('slug','store-computers-cleanup '+topic,[first('store-computers-cleanup'),...pack(i=>'store-computers-cleanup-old'+i)]);
test('verbose','GM1 '+topic+' reinstallation desktop notification missing connector workstation troubleshooting access',[first('GM1'),...pack(i=>'LM1'+i)]);
const channel={project:'ops',channel:'dispatch'}, doc={...channel,plan:'store-computers-cleanup'};
const hit='GM1 Mattermost';
test('version',hit,[plan({...doc,body:hit}),plan({...doc,base_version:1,body:'new printer labels'})]);
test('versionTwin',hit,[plan({...doc,body:hit}),plan({...doc,base_version:1,body:hit+' and more'})]);
const dm={project:'dm',plan:doc.plan,body:hit};
test('dm',hit,[plan({...dm,to:'Alice'}),plan({...dm,to:'Bob'})]);
test('rooms',hit,[plan({...doc,body:hit}),plan({...doc,channel:'backup',body:hit})]);
const body=hit+' '+('Next step for this machine.\n'.repeat(80));
test('longBodyFirst',hit,[plan({body,...doc})]);
test('longBodyLast',hit,[plan({...doc,body})]);
test('longBodyMiddle',hit,[plan({plan:doc.plan,body,...channel})]);
test('conflict',hit,[plan({...doc,body:hit},'CONFLICT: current version is 7; re-read and merge')]);
test('conflictAfter',hit,[plan({...doc,body:hit}),plan({...doc,base_version:1,body:hit},'CONFLICT: current version is 7; re-read and merge')]);
test('otherTool',hit,[plan({...doc,body:hit},null,'mcp__planner__preview_write_plan')]);
test('sqlWildcard',hit,[plan({...doc,body:hit},null,'mcp__planner__writexplan')]);
test('planNear',hit,[plan({...doc,body:'GM10 Mattermost'})]);
test('planExact','GM1 '+topic,[plan({...doc,body:'GM1'}),plan({...channel,plan:'north-repair',body:topic+' on HM1'}),plan({...channel,plan:'south-repair',body:topic+' on HM2'})]);
test('validSlug','inventory-sync-pricing status',[plan({...channel,plan:'inventory-sync-pricing',body:'todo'})]);
test('controlSlug','inventory-synced-pricing status',[plan({...channel,plan:'inventory-synced-pricing',body:'todo'})]);
test('oneTopic','Mattermost',[plan({...channel,plan:'computer-cleanup',body:'Mattermost'})]);
test('wake','Check gm1, '+topic+'?',[first('GM1'),...pack(i=>'GM1'+i)]);
test('hostPlanNear','nex-mm2 Mattermost',[plan({...doc,body:'nex-mm20 Mattermost'})]);
test('slugPlanNear','store-computers-cleanup status',[plan({...doc,plan:'store-computers-cleanup-old',body:'new labels'})]);
test('nameOnly','GM1 status',[plan({...doc,body:'GM1'})]);
test('planOrdinary','GM1 Mattermost',[plan({...doc,body:'GM1 Mattermost'},null,'mcp__other__write_plan')]);
test('unrelated','GM1 Mattermost',[plan({...doc,body:'office printer'})]);
test('longConflict','GM1 Mattermost',[plan({...doc,body},'CONFLICT: current version is 7; re-read and merge')]);
test('unrelatedVersion',hit,[plan({...doc,body:hit}),plan({...doc,channel:'unrelated',body:'printer labels'})]);
test('sameDM',hit,[plan({...dm,to:'Alice'}),plan({...dm,to:'Alice',base_version:1})]);
test('other',hit,[plan({...doc,body:'Mattermost at the warehouse'})]);
