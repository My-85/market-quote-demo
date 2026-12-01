"""Refresh shared historical frames, preserving previously archived data."""
import datetime as dt
import json
import pathlib
import sys
import urllib.request
from concurrent.futures import ThreadPoolExecutor

repo = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0,str(repo))
from relay.replay_format import BASE, TIMES, decode


def get(url):
    with urllib.request.urlopen(url,timeout=15) as reply:
        return json.load(reply)


def save(path,data):
    temp = path.with_suffix(".tmp")
    temp.write_text(json.dumps(data,ensure_ascii=False,separators=(",",":")), encoding="utf-8")
    temp.replace(path)


def update(output):
    output.mkdir(parents=True,exist_ok=True)
    manifest = output/"manifest.json"
    catalog=json.loads(manifest.read_bytes()) if manifest.exists() else {"days":{},"indexChanges":{}}
    now=dt.datetime.now(dt.timezone(dt.timedelta(hours=8)))
    today=now.date().isoformat()
    calendar=get(BASE+"getworkdate")
    if not calendar.get("re"):
        raise RuntimeError("Trading calendar unavailable")
    trading=[r["date"] for r in calendar["result"] if r.get("istrade") and r["date"]<=today]
    # Source publishes each slot retrospectively. Delayed jobs can fill earlier gaps.
    for day in trading:
        path=output/(day+".json")
        data=json.loads(path.read_bytes()) if path.exists() else dict(date=day,symbols=[],frames={},actual={},source="东方财富历史快照")
        pending=[t for t in TIMES if (day<today or t<=now.strftime("%H%M")) and (t[:2]+":"+t[2:]) not in data["frames"]]
        def read(slot):
            try:
                reply=get(BASE+f"getquotedata_history/{day}/{slot}")
                if reply.get("re"):
                    return slot,decode(day,slot,reply["result"]["data"])
            except (OSError,ValueError,KeyError,AttributeError,TypeError) as e:
                print(day,slot,type(e).__name__,flush=True)
            return slot,None
        changed=False
        ids=set(data["symbols"])
        with ThreadPoolExecutor(3) as workers:
            for slot,frame in workers.map(read,pending):
                if not frame:continue
                quotes=frame["quotes"]
                new=sorted(set(quotes)-ids);ids.update(new);data["symbols"].extend(new)
                time=slot[:2]+":"+slot[2:]
                data["frames"][time]=[[quotes[s][i] if s in quotes else None for s in data["symbols"]] for i in range(5)]
                data["actual"][time]=frame["actual"]
                changed=True
        if changed:
            save(path,data)
            catalog["days"][day]=sorted(data["frames"])
            print(day,len(data["frames"]),"slots",flush=True)
    try:
        index=get("https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=sh000001,day,,,100,")["data"]["sh000001"]["day"]
        for prior,row in zip(index,index[1:]):
            if row[0] in catalog["days"] and float(prior[2])>0:
                catalog["indexChanges"][row[0]]=round((float(row[2])/float(prior[2])-1)*100,2)
    except (OSError,ValueError,KeyError) as e:
        print("Index unavailable",type(e).__name__)
    if today in catalog["days"]:
        try:
            with urllib.request.urlopen("https://qt.gtimg.cn/q=sh000001",timeout=12) as reply:
                fields=reply.read().decode("gb18030").split('"')[1].split('~')
            if fields[2]=="000001" and fields[30][:8]==today.replace("-",""):
                catalog["indexChanges"][today]=float(fields[32])
        except (OSError,ValueError,IndexError) as exc:
            print("Intraday index unavailable",type(exc).__name__)
    save(manifest,catalog)


if __name__=="__main__":
    update(pathlib.Path(sys.argv[1]))
