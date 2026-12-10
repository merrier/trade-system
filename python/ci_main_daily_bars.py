"""Verify the TDX daily-bar endpoint before starting the full CI collection."""
import json
import os
import sys
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

from mootdx_daily_bars import latest_universe_file, main, normalize_trade_date, read_universe


def select_server(end_date):
    from mootdx import config
    from mootdx.server import hosts
    from tdxpy.hq import TdxHq_API

    def probe(server):
        api = TdxHq_API()
        try:
            if not api.connect(*server, time_out=3):
                return False
            for market, code in [(0, "000001"), (1, "600000")]:
                rows = api.get_security_bars(9, market, code, 0, 30)
                if not rows or normalize_trade_date(rows[-1]) != end_date:
                    return False
            return True
        except Exception:
            return False
        finally:
            api.disconnect()

    servers = {(item["addr"], int(item["port"])) for item in hosts["HQ"]}
    with ThreadPoolExecutor(max_workers=8) as pool:
        tasks = {pool.submit(probe, server): server for server in servers}
        for task in as_completed(tasks):
            if task.result():
                for pending in tasks:
                    pending.cancel()
                config.settings["BESTIP"]["HQ"] = tasks[task]
                Path(config.CONF).write_text(json.dumps(config.settings))
                return True
    return False


def audited_bars(root, dates, universe):
    from a_share_daily import read_window
    import pandas as pd

    report = json.loads((root / "coverage.json").read_text())
    if not (report["ready"] and report["provider"] == "fuyao" and report["adjustment"] == "none"
            and report["startDate"] == dates[0] and report["endDate"] == dates[-1]
            and report["volumeUnit"] == "shares" and report["amountUnit"] == "CNY"):
        raise RuntimeError("No audited Fuyao cache for the requested sessions")
    frame = read_window(root / "a-share-daily-unadjusted.parquet", dates)
    if len(frame) != report["records"]:
        raise RuntimeError("Daily cache and audit record counts differ")
    names = {stock["code"]: stock["name"] for stock in universe}
    frame["code"] = frame.thscode.str.split(".").str[0]
    frame = frame[frame.code.isin(names)].sort_values(["date_ms", "code"]).copy()
    frame["date"] = pd.to_datetime(frame.date_ms, unit="ms", utc=True).dt.tz_convert("Asia/Shanghai").dt.strftime("%Y%m%d")
    explained = {(r["code"][:6], r["date"]) for r in report["explained"]}
    present = set(zip(frame.code, frame.date))
    if not present or any((code, day) not in present and (code, day) not in explained for code in names for day in dates):
        raise RuntimeError("Main-board universe has unexplained gaps")
    frame["pct"] = frame.groupby("code").close_price.pct_change().fillna(0) * 100
    bars = [dict(tradeDate=r.date, code=r.code, name=names[r.code], market="main",
                 open=r.open_price, high=r.high_price, low=r.low_price, close=r.close_price,
                 volume=r.volume / 100, amount=r.turnover, pctChange=r.pct, turnoverRate=0, provider="fuyao")
            for r in frame.itertuples()]
    return {"provider": "fuyao", "command": "main-daily-bars", "status": "success",
            "warnings": ["Mootdx 日线不可用，使用已校验的 Fuyao 不复权日线，全天停牌不补值。"],
            "dataAsOf": report["fetchedAt"], "data": {"tradeDate": dates[-1], "universeCount": len(names),
            "failedCount": 0, "bars": bars}}


if __name__ == "__main__":
    dates = os.environ["MAIN_BAR_DATES"].split(",")
    if select_server(dates[-1]) and main() == 0:
        sys.exit(0)
    print(json.dumps(audited_bars(Path("data/a-share"), dates, read_universe(latest_universe_file())), ensure_ascii=False))
