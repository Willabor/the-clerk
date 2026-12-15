// Requires an isolated disposable HOME and a writable scratch head checkout. No updater or network.
const fs=require('node:fs'),p=require('node:path'),{execFileSync}=require('node:child_process');
if(process.env.HOME!=='/tmp/empty'||process.cwd()!=='/tmp/src')throw Error('use the isolated replay.sh');
const base='/base', head=process.cwd();
function call(cwd,file,env={}){return execFileSync(process.execPath,[file],{cwd,encoding:'utf8',env:{...process.env,...env}}).trim()}
const output=call(head,'tools/build-release.js'), bundle=JSON.parse(fs.readFileSync(output.split('\n')[0]));
console.log(JSON.stringify({kind:'bundle',version:bundle.version,inside:Buffer.from(bundle.files.VERSION.b64,'base64').toString().trim(),includesCatchup:!!bundle.files['recall-catchup.js']}));
function install(name,slot,src){
  const home=p.join('/tmp/empty',slot,'clerk'),env={CLERK_HOME:home,CLERK_SETTINGS:p.join('/tmp/empty',slot,'settings.json')};
  const message=call(src,'install.js',env).split('\n').find(s=>s.includes('[1/4]')).trim();
  const active=JSON.parse(fs.readFileSync(p.join(home,'active.json'))).active;
  const dir=p.join(home,'versions',active);
  const same=f=>fs.existsSync(p.join(dir,f))&&fs.readFileSync(p.join(head,'scripts',f)).equals(fs.readFileSync(p.join(dir,f)));
  console.log(JSON.stringify({kind:name,message,active,headIndex:same('recall-index.js'),headHelper:same('recall-catchup.js')}));
}
install('base','old',base);install('upgrade','old',head);install('clean','new',head);
