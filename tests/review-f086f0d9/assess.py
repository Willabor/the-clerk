import json,sys
from pathlib import Path
root=Path(sys.argv[1] if len(sys.argv)>1 else '.')
def rows(name):
    return [json.loads(x) for x in (root/(name+'.log')).read_text(encoding='utf-8-sig').splitlines() if x.startswith('{')]
out=[]
def check(name, ok):
    out.append(bool(ok))
    print('PASS' if ok else 'FAIL',name)
def pair(s,mode):
    right=['Apricot orchard','Twelve apricots']
    other=['Cobalt umbrellas','Seven cobalt umbrellas']
    empty=['','']
    if mode in ('later','nextSession'): right[1]='Seven cobalt umbrellas'
    expected=other if mode=='plain' else right if mode in ('later','nextSession') else empty
    return s['forward']==[right] and s['reverse']==[expected] and s['day'][0]==['USER: Apricot orchard',right[1]] and (mode!='wake' or len(s['day'])==1)
def visible(s):
    return s['counts']=={'n':2,'live':0}
def old_right(s):
    return s['outcome']==[['Apricot orchard question','Twelve apricots']] and s['reply']==[['','']] and s['today'][0][1]=='Twelve apricots'
m=next(x for x in rows('raw') if x['kind']=='moving')
check('unchanged moving fixture publishes a useful snapshot before settlement',m['pulses']>=2 and m['snaps'] and old_right(m['end']) and all(old_right(s) for s in m['snaps']))
check('unchanged moving fixture after settlement',m['settle']['ok'] and old_right(m['again']))
mx={(x['mode'],x['warm']):x for x in rows('matrix')}
for warm in [False,True]:
    for mode in ['plain','archived','live','wake','pending','equal','nextSession','later']:
        r=mx[(mode,warm)]
        tag=('warm' if warm else 'cold')+' '+mode
        check(tag+' queue setup and movement',r['pending']==(1 if mode=='pending' else 0) and r['pulses']>=2)
        check(tag+' publishes whole archive with expected associations while busy',
              r['commits'] and visible(r['during']) and all(visible(s) and pair(s,mode) for s in r['commits']+[r['during']]))
        check(tag+' settled, repeated and safe both ways',r['settle']['ok'] and r['again']['ok'] and visible(r['end']) and pair(r['end'],mode) and r['end']==r['final'])
if '--deterministic' not in sys.argv:
    p={x['variant']:x for x in rows('pressure')}
    for variant in ['normal','inArchive','inLive']:
        x=p[variant];cap=x['cap']
        check(variant+' unrelated writer reached',x['writer']>0 and x['deferred']>=x['writer'])
        check(variant+' searchable before writer stops',(cap['hits'] if cap else x['during']['archive'])==x['n'])
        check(variant+' archived and concurrent rows after settlement',x['settled']['ok'] and x['after']=={'archive':x['n'],'live':x['writer'],'late':x['writer']})
print(sum(out),'passed,',out.count(False),'failed')
sys.exit(int(not all(out)))
