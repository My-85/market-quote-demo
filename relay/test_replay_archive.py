import json
import unittest
from pathlib import Path


class HistoricalAreaTests(unittest.TestCase):
    def test_november_10_area_weights(self):
        path = Path(__file__).resolve().parents[1] / "replay" / "2026-11-10.json"
        archive = json.loads(path.read_bytes())
        bank = archive["symbols"].index("sh601288")
        first_half_hour = 428_489_787 / 1e8
        close_amount = 1_417_920_382 / 1e8
        slots = ("09:30", "10:00", "10:30", "11:00", "11:30",
                 "13:30", "14:00", "14:30", "15:00")
        for slot in slots:
            with self.subTest(slot=slot):
                price, change, cap, total_cap, amount = archive["frames"][slot]
                self.assertTrue(all(len(col) == len(archive["symbols"])
                                    for col in (price, change, cap, total_cap, amount)))
                quoted = [i for i, p in enumerate(price) if p and change[i] is not None]
                self.assertGreater(len(quoted), 5000)
                for metric in (cap, total_cap):
                    self.assertGreater(sum(bool(metric[i]) for i in quoted), 0.98 * len(quoted))
                    self.assertGreater(len({metric[i] for i in quoted}), 1000)
                if slot != "09:30":
                    self.assertGreater(sum(bool(amount[i]) for i in quoted), 0.90 * len(quoted))
        frames = archive["frames"]
        self.assertAlmostEqual(frames["10:00"][4][bank], first_half_hour, places=5)
        self.assertAlmostEqual(frames["15:00"][4][bank], close_amount, places=5)
        ping_an = archive["symbols"].index("sz000001")
        self.assertAlmostEqual(frames["15:00"][2][ping_an], 2301.51424, places=5)
        self.assertAlmostEqual(frames["15:00"][3][ping_an], 2301.541898, places=5)
