import json,sys
from pathlib import Path
root=Path(sys.argv[1] if sys.argv[1:] else '.')
def named(name):
 out={}
 for line in (root/(name+'.log')).read_text().splitlines():
  if not line.strip() or line.startswith('v22.'):continue
  tag,record=line.split(' ',1)
  out[tag]=json.loads(record)
 return out
def rows(name):return [json.loads(x) for x in (root/(name+'.log')).read_text().splitlines() if x.startswith('{')]
s=rows('settle');r=named('rotate');f=named('follow')
checks=[]
def check(label,expr):
 checks.append(bool(expr));print('PASS' if expr else 'FAIL',label)
def valid(o,n):return o['exit']==0 and o['continued'] and o['records']==n
def six(o):return len(o['counts'])==6 and o['counts'].get('Notification')==1 and set(o['counts'].values())=={1}
check('C1 overlap ran with both controls',len(s)==4 and all(x['sawGap'] and len(x['before'])==1 and len(set(x['next']))==2 and len(x['next'])==2 for x in s))
check('C1 no duplicates during real rotation',all(x['during'] in (x['before'],x['next']) and x['after'] in (x['before'],x['next']) for x in s))
check('C1 no duplicate left with fresh stamp',all(not x['fresh'] or x['after'] in (x['before'],x['next']) for x in s))
o=r['ordinary'];check('C1 ordinary parity',o['after']==o['rebuilt'] and len(o['after'])==2)
x=r['afterListing'];check('C1 archive listing and live open agree',x['rotations']==1 and (x['after']==o['rebuilt'] or (not x['current'] and x['after']==o['before'])))
x=r['inSettle'];check('C1 in-process settle overlap',x['atRename'] in (o['before'],o['after']) and x['after'] in (o['before'],o['after']) and x['second']==o['rebuilt'])
x=r['commits'];check('C1 only consistent snapshots visible',len(x['reads'])>0 and x['after']==o['rebuilt'] and all(rr in (o['before'],o['after']) for rr in x['reads']))
for mode in ['whole','user-prompt.js','common.js']:
 x=f['loss-'+mode]
 check('C2 '+mode+' first fallback writes once',valid(x['baseline'],1) and valid(x['afterLoss'],2))
 check('C2 '+mode+' channel repair restores missing file',x['repairedEntry'] and valid(x['beforeUpgrade'],3))
 check('C2 '+mode+' second fallback still works',valid(x['second'],4))
x=f['noRecheck'];check('C2 upgrade preserves prompt-capable previous without intervening repair',valid(x['before'],1) and valid(x['after'],2))
x=f['hookLoss'];check('C2 missing registration file never yields false version receipt',six(x) and x['receipt']=='1.3.1' and x['current'])
for mode in ['offlineToday','offlineDue']:
 x=f[mode]
 check('C2 recovery '+mode,x['cut']['code']==9 and six(x) and x['receipt']=='1.3.1' and valid(x['works'],1) and x['again']['result']=='not-due')
x=f['array'];check('C3 malformed hooks array has no false receipt',x['receipt'] is None and (x['exit']!=0 or x['warning']) and x['settings']=={'hooks':[],'otherSetting':17})
x=f['eventShape'];check('C3 malformed event preserved by install',x['extraKept'] and x['unchanged'] and x['receipt'] is None and (x['exit']!=0 or x['warning']))
x=f['uninstallShape'];check('C3 malformed event preserved by uninstall',x['extraKept'] and x['unchanged'] and x['programKept'] and x['exit']!=0)
x=f['uninstallControl'];check('C3 regular uninstall still idempotent',x['first']==x['again']==0 and x['ownHooksGone'] and x['programGone'])
print(sum(checks),'passed,',len(checks)-sum(checks),'failed,',len(checks),'total')
sys.exit(0 if all(checks) else 1)
