from datetime import date
from unittest import IsolatedAsyncioTestCase
import asyncio,gzip,json,httpx
from .replay import ReplayArchive,decode

class ReplayTests(IsolatedAsyncioTestCase):
    def test_units_and_time(self):
        fields='1|601288|0|2454988|2691370|0.07|-4.11|-3.03|1.05|2.53|13.25|3.64|2236.11|1.02|8.74|1641713872|7690'
        source={'date':'20261201','time':'1130','data':[fields]}
        self.assertEqual(decode('2026-12-01','1130',source)['quotes']['sh601288'],
                         [7.69,0,24549.88,26913.7,16.41713872])
        with self.assertRaises(ValueError):
            decode('2026-12-01','1100',source)
        source['time']='0931'
        self.assertEqual(decode('2026-12-01','0930',source)['actual'],'09:31')

    async def test_shared_history_request(self):
        requests=[]
        async def send(req):
            requests.append(req.url);await asyncio.sleep(.001)
            return httpx.Response(200,json={'re':True,'result':[{'istrade':True,'date':'2020-01-02'}]})
        async with httpx.AsyncClient(transport=httpx.MockTransport(send)) as client:
            store=ReplayArchive(client)
            data=await asyncio.gather(*(store.days() for _ in range(8)))
            self.assertEqual(len(requests),1)
            self.assertEqual(json.loads(gzip.decompress(data[0])),['2020-01-02'])
