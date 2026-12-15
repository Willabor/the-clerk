"""Score what user-prompt actually showed. Paths of the production files are never patched."""
import json,sys
data=[json.loads(s) for s in open(sys.argv[1],encoding='utf8')]
rows={r["id"]:r for r in data}
assert len(rows)==len(data)==31
seen=set()
bad=[]
def check(group,k,v):
    assert k not in seen
    seen.add(k)
    print('PASS' if v else 'FAIL',group,k)
    if not v: bad.append(k)
def p(k): return [s.lower() for s in rows[k]['pointers']]
def one(k,*words): return len(p(k))==1 and all(w.lower() in p(k)[0] for w in words)
def head(k,s): return bool(rows[k]['past']) and s.lower() in rows[k]['past'][0].lower()
for k,n in [('machine','GM1'),('machineTwin','GM1'),('wake','GM1'),('host','nex-mm2'),('slug','store-computers-cleanup')]:
    check('R1',k,head(k,'on '+n+' is fixed'))
for k in ['planNear','hostPlanNear','slugPlanNear','other','unrelated']:
    check('R1',k,not p(k))
check('R1','nameOnly',one('nameOnly','store-computers-cleanup'))
check('R2','verbose',head('verbose','on GM1 is fixed'))
for k,n in [('validSlug','inventory-sync-pricing'),('controlSlug','inventory-synced-pricing')]:
    check('R2',k,one(k,n))
for k in ['longBodyFirst','longBodyMiddle','longBodyLast']:
    check('R3',k,one(k,'store-computers-cleanup','ops/dispatch'))
check('R3','dm',len(p('dm'))==2 and all(any(w in s for s in p('dm')) for w in ['alice','bob']))
check('R3','sameDM',one('sameDM','alice','2026-07-02'))
check('R3','rooms',len(p('rooms'))==2 and all(any(w in s for s in p('rooms')) for w in ['ops/dispatch','ops/backup']))
for k in ['conflict','longConflict','otherTool','sqlWildcard']: check('R4',k,not p(k))
for k,date in [('version','02'),('versionTwin','02'),('unrelatedVersion','01'),('conflictAfter','01'),('planOrdinary','01')]:
    check('R4',k,one(k,'store-computers-cleanup','ops/dispatch','2026-07-'+date))
for k in ['planExact','oneTopic']:
    print('NOTE',k,p(k))
assert len(seen)==29 and set(rows)-seen=={'planExact','oneTopic'}
print(len(seen)-len(bad),'passed,',len(bad),'failed, 2 observations')
sys.exit(bool(bad))
