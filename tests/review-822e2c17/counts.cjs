const fs=require('node:fs'),p=require('node:path'),z=require('node:zlib'),{execFileSync}=require('node:child_process');
const dir=fs.mkdtempSync('/tmp/count-'),rec=require(p.resolve('scripts/recall'));
for(let i=1;i<=2;i++)fs.writeFileSync(p.join(dir,'observations_archive_2026120'+i+'.jsonl.gz'),z.gzipSync(JSON.stringify({type:'user_prompt',ts:'2026-12-01T00:00:00Z',session:'s'+i,message:'orchard apricot '+i})+'\n'));
for(const action of ['--index','--index','--rebuild']){
 const stdout=execFileSync(process.execPath,['scripts/recall.js','--dir',dir,action],{encoding:'utf8'}).trim();
 console.log(JSON.stringify({action,stdout,hits:rec.query(dir,'orchard apricot').length}));
}
fs.rmSync(dir,{recursive:true,force:true});
