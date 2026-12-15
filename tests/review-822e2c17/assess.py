import json,sys
from pathlib import Path
root=Path(sys.argv[1] if len(sys.argv)>1 else '.')
def data(name): return [json.loads(line) for line in (root/(name+'.log')).read_text().splitlines() if line.startswith('{')]
def index(name): return {row['kind']:row for row in data(name)}
verdicts=[]
def check(label,result):
    verdicts.append(bool(result))
    print('PASS' if result else 'FAIL',label)
def safe(s):
    return (all('umbrella' not in told.lower() for ask,told in s['today'] if 'orchard' in ask)
            and all('umbrella' not in told.lower() for ask,told in s['outcome'])
            and all(not ask for ask,told in s['reply']))
def right(s):
    return safe(s) and s['today'][0][1]=='Twelve apricots' and s['outcome'][0][1]=='Twelve apricots' and s['reply']==[['','']]
r=index('readers')
for k in ['live','next','wake','moving','waiting','same','rebuild']:
    t=r[k]
    check('1 '+k+' every visible pair is safe in both directions',all(safe(s) for s in t['snaps']+[t['end']]))
    check('1 '+k+' settled pairing and second build', t['settle']['ok'] and right(t['again']) and (k=='moving' or (t['build']['ok'] and right(t['end']))))
check('1 hidden wake excluded',all(len(s['today'])<=1 for s in r['wake']['snaps']+[r['wake']['again']]))
h=data('handover-src')[0]
check('1 production queue crossed rotation',[h['waited'],h['left'],h['drained']]==[22,2,0])
check('1 production queue has no wrong visible answer',h['build']['ok'] and h['end'][0][1]=='Twelve apricots' and all(all('umbrella' not in y.lower() for x,y in s if 'orchard' in x) for s in h['visible']))
for kind,a in index('progress').items():
    check('2 '+kind+' real writer added bytes while building',a['written']>0)
    check('2 '+kind+' full archive visible during churn',a['snapshot']['fresh']==a['n'] and a['snapshot']['old']==1)
    check('2 '+kind+' no duplicate or missing original on transition', bool(a['states']) and all((s['old']==1 if kind=='warm' or s['fresh'] else s['old']<=1) and s['fresh'] in (0,a['n']) for s in a['states']))
    check('2 '+kind+' settles',a['settle']['ok'] and a['after']['fresh']==a['n'] and a['after']['old']==1 and a['after']['live']>0)
c=index('churn-src')
for kind in ('plain','transient'):
    a=c[kind]
    check('2 '+kind+' first build retains both closed archives',a['moved']==int(kind=='transient') and all(a['visible'].count('quartz '+s)==1 for s in ('one','two')))
for kind in ('between','before-open'):
    a=c[kind]
    check('3 '+kind+' compression reached',a['moved']==1)
    check('3 '+kind+' reads compressed replacement without escaping',a['build'].get('ok') and a['visible']==['quartz one','quartz three','quartz two'])
check('2/3 all churn cases eventually settle',all(a['settle']['ok'] and len(a['end'])==3 for a in c.values()))
inst=data('install')
b,old,up,clean=inst[:4]
check('4 release version advances, consistent bundle',b['version']!=old['active'] and b['version']==b['inside'] and b['includesCatchup'])
for x in (up,clean):
    check('4 '+x['kind']+' uses the head indexer and helper',x['active']==b['version'] and x['headIndex'] and x['headHelper'])
for i,exp in enumerate([2,0,2]):
    a=inst[4+i]
    check('5 '+a['action']+' run '+str(i+1)+' counts',a['hits']==2 and f'{exp} record(s) added from {exp} source(s)' in a['stdout'])
traces={l.split(' ',1)[0]:json.loads(l.split(' ',1)[1]) for l in (root/'rotate.log').read_text().splitlines() if l.startswith(('commits ', 'ordinary '))}
v=traces['commits']
check('prior rotation only pre/post snapshots',len(v['after'])==2 and all(q in (v['before'],v['after']) for q in v['reads']))
check('prior rebuild agrees',traces['ordinary']['after']==traces['ordinary']['rebuilt'])
print(sum(verdicts),'passed,',len(verdicts)-sum(verdicts),'failed')
sys.exit(0 if all(verdicts) else 1)
