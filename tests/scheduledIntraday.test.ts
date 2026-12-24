import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { completeTradingWindow, validateHistory } from "../src/data/intradayPreparation.js";
import * as preparation from "../src/data/intradayPreparation.js";
import { strictIntradaySnapshot, measuredVolumeRatio, samplingMinutes } from "../src/data/intradaySnapshot.js";
import type { DailyBar } from "../src/shared/types.js";

describe("scheduled intraday integrity", () => {
  it("requires completed trading sessions, valid OHLC/volume and a real intraday sample", () => {
    const dates = completeTradingWindow("20260929");
    expect(dates).toHaveLength(30);
    expect(dates.at(-1)).toBe("20260928");
    expect(dates).not.toContain("20260925");
    expect(dates).not.toContain("20260929");
    const bars: DailyBar[] = dates.map(tradeDate => ({ tradeDate, code: "600000", name: "浦发银行", market: "main", open: 10, close: 11, high: 12, low: 9, volume: 100, amount: 100000, pctChange: 0, turnoverRate: 0, provider: "fuyao" }));
    expect(validateHistory(bars, dates)).toBe(true);
    expect(validateHistory(bars.slice(1), dates)).toBe(false);
    expect(validateHistory([...bars.slice(1), bars[1]], dates)).toBe(false);
    expect(validateHistory(bars.map(bar => ({ ...bar, volume: 0 })), dates)).toBe(false);
    expect(validateHistory(bars.map(bar => ({ ...bar, low: 13 })), dates)).toBe(false);
    expect(samplingMinutes(new Date("2026-09-29T14:50:00+08:00"), "20260929")).toBe(230);
    expect(() => samplingMinutes(new Date("2026-09-29T15:00:00+08:00"), "20260929")).toThrow();
    expect(() => samplingMinutes(new Date("2026-09-28T14:50:00+08:00"), "20260929")).toThrow();
    expect(measuredVolumeRatio(100 * 230 / 240, bars, 230)).toBeCloseTo(1);
    expect(() => measuredVolumeRatio(100, [], 230)).toThrow();
  });
});


it("uses dated Fuyao snapshots and rejects missing quotes without a cached fallback", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-09-29T14:51:00+08:00"));
  vi.spyOn(preparation, "mainStockCatalog").mockResolvedValue([{ ticker: "600000", name: "浦发银行", list_date: "1999-11-10" }]);
  const quote = { ticker: "600000", last_price: 10.8, prev_price: 11, open_price: 11, high_price: 11.1, low_price: 10.7, volume: 10000, turnover: 108000 };
  const source = vi.spyOn(preparation, "fuyao").mockResolvedValue({ timestamp: Date.now(), total: 1, item: [quote] });
  const bars: DailyBar[] = completeTradingWindow("20260929").map(tradeDate => ({ tradeDate, code: "600000", name: "浦发银行", market: "main", open: 10, close: 11, high: 12, low: 9, volume: 100, amount: 100000, pctChange: 0, turnoverRate: 0, provider: "fuyao" }));
  try {
    const result = await strictIntradaySnapshot("20260929", bars);
    expect(result.stocks[0].volumeRatio).toBeCloseTo(240 / 231);
    expect(result.dataAsOf).toBe(new Date().toISOString());
    vi.mocked(preparation.mainStockCatalog).mockResolvedValue([
      { ticker: "600185", name: "停牌缺日", list_date: null },
      { ticker: "600000", name: "浦发银行", list_date: null }
    ]);
    const verified = await strictIntradaySnapshot("20260929", bars, new Set(["600185"]));
    expect(verified.stocks.map(stock => stock.code)).toEqual(["600000"]);
    source.mockResolvedValue({ timestamp: Date.now(), total: 0, item: [] });
    await expect(strictIntradaySnapshot("20260929", bars)).rejects.toThrow("缺少实时行情");
    source.mockResolvedValue({ timestamp: Date.parse("2026-09-28T14:51:00+08:00"), total: 1, item: [quote] });
    await expect(strictIntradaySnapshot("20260929", bars)).rejects.toThrow("采样窗口");
  } finally {
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});

describe("snapshot publication lag", () => {
  const day = "20261224";
  const at = (time: string) => Date.parse("2026-12-24T" + time + "+08:00");
  const quote = { ticker: "600000", prev_price: 11, last_price: 11, open_price: 11, high_price: 11, low_price: 11, volume: 10000, turnover: 110000 };
  const page = (time: string) => ({ timestamp: at(time), total: 1, item: [quote] });
  const bars: DailyBar[] = completeTradingWindow(day).map(tradeDate => ({
    code: quote.ticker, name: "A", market: "main", tradeDate, open: 11, close: 11, low: 11, high: 11, volume: 100,
    amount: 110000, turnoverRate: 0, pctChange: 0, provider: "fuyao"
  }));
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(at("14:50:00"));
    vi.spyOn(preparation, "mainStockCatalog").mockResolvedValue([{ ticker: quote.ticker, name: "A", list_date: null }]);
  });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  it("waits until :10 then discards an early quote and polls again after three seconds", async () => {
    const source = vi.spyOn(preparation, "fuyao").mockResolvedValueOnce(page("14:49:59")).mockResolvedValueOnce(page("14:50:11"));
    const result = strictIntradaySnapshot(day, bars);
    await vi.advanceTimersByTimeAsync(9999);
    expect(source).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3000);
    expect(source).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect((await result).dataAsOf).toBe(new Date(at("14:50:11")).toISOString());
    expect(source).toHaveBeenCalledTimes(2);
  });

  it("bounds early snapshots to one minute without falling back", async () => {
    vi.setSystemTime(at("14:50:10"));
    const source = vi.spyOn(preparation, "fuyao").mockResolvedValue(page("14:49:59"));
    const rejected = expect(strictIntradaySnapshot(day, bars)).rejects.toThrow("超时");
    await vi.advanceTimersByTimeAsync(60000);
    await rejected;
    expect(source.mock.calls.length).toBeLessThanOrEqual(21);
    expect(source.mock.calls.length).toBeGreaterThan(1);
  });

  it("rejects stale in-window data and never retries past close", async () => {
    vi.setSystemTime(at("14:59:59"));
    const source = vi.spyOn(preparation, "fuyao").mockResolvedValueOnce(page("14:50:10")).mockResolvedValueOnce(page("14:49:59"));
    await expect(strictIntradaySnapshot(day, bars)).rejects.toThrow("超过2分钟");
    await expect(strictIntradaySnapshot(day, bars)).rejects.toThrow("超时");
    expect(source).toHaveBeenCalledTimes(2);
  });
});
