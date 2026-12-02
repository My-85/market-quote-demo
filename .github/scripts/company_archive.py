"""Update a portable archive containing public headlines, timestamps and links."""
import asyncio
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from relay.company_data import _Service


async def main(path):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        service = _Service(Path(tmp) / "news.db")
        try:
            if path.exists():
                await asyncio.to_thread(service.import_seed, path.read_bytes())
            for _ in range(30):
                if await service._poll_page():
                    break
            await service.backfill(120)
            if not service._db(lambda db: db.execute("SELECT 1 FROM cd_news LIMIT 1").fetchone()):
                raise RuntimeError("No upstream news was captured")
            path.write_bytes(await asyncio.to_thread(service.export_seed))
        finally:
            await service.close()


if __name__ == "__main__":
    asyncio.run(main(Path(sys.argv[1])))
