import fs from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { completeTradingWindow, prepareIntradayHistory, fuyao } from "../src/data/intradayPreparation.js";

vi.mock("node:timers/promises", () => ({ setTimeout: vi.fn().mockResolvedValue(undefined) }));

vi.mock("node:fs/promises", () => ({ default: {
  mkdir: vi.fn(), readFile: vi.fn(), writeFile: vi.fn(), rename: vi.fn()
} }));
const tradeDate = "20261123";
const dates = completeTradingWindow(tradeDate);
const rows = dates.map(date => ({
  date_ms: Date.parse(`${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}T00:00:00+08:00`),
  open_price: 10, high_price: 12, low_price: 9, close_price: 11, volume: 10000, turnover: 110000
}));
beforeEach(() => {
  vi.clearAllMocks(); vi.useFakeTimers();
  vi.stubEnv("FUYAO_API_KEY", "test-key");
  vi.mocked(fs.readFile).mockRejectedValue(new Error("ENOENT"));
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
function batchResponse(history = rows, adjust = "forward") {
  return new Response(JSON.stringify({ code: 0, data: { adjust, interval: "1d", item: [{ thscode: "600000.SH", item: history }] } }));
}
function mockSource(history = rows) {
  const fetcher = vi.fn()
    .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, data: { item: [{ ticker: "600000", name: "浦发银行", list_date: null }] } })))
    .mockResolvedValueOnce(batchResponse(history));
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}
function coverage() {
  const writes = vi.mocked(fs.writeFile).mock.calls.filter(([file]) => String(file).endsWith("coverage.json.tmp"));
  return JSON.parse(String(writes.at(-1)![1]));
}

it("fetches and validates all 30 sessions when the catalog omits the listing date", async () => {
  const source = mockSource();
  const task = prepareIntradayHistory(tradeDate);
  await vi.runAllTimersAsync(); await task;
  expect(source).toHaveBeenCalledTimes(2);
  expect(String(source.mock.calls[1][0])).toContain("adjust=forward");
  expect(coverage()).toMatchObject({ total: 1, fetched: 1, complete: 1, ready: true, missing: [] });
  const stored = vi.mocked(fs.writeFile).mock.calls.find(([file]) => String(file).endsWith("600000.json.tmp"))!;
  expect(JSON.parse(String(stored[1])).bars[0].volume).toBe(100);
});

it("still fails unexplained missing dates instead of assuming suspension or filling bars", async () => {
  mockSource(rows.slice(1));
  const assertion = expect(prepareIntradayHistory(tradeDate)).rejects.toThrow("1 只主板股票");
  await vi.runAllTimersAsync(); await assertion;
  expect(coverage()).toMatchObject({ fetched: 1, complete: 0, ready: false, excluded: [] });
  expect(coverage().missing[0]).toContain("未推定为停牌");
  expect(vi.mocked(fs.writeFile).mock.calls.some(([file]) => String(file).endsWith("600000.json.tmp"))).toBe(false);
});

it("retries transient connection failures but stops after three retries", async () => {
  const source = vi.fn().mockRejectedValue(new TypeError("fetch failed"));
  vi.stubGlobal("fetch", source);
  await expect(fuyao("/api/meta/tickers/list", {})).rejects.toThrow("重试3次仍失败");
  expect(source).toHaveBeenCalledTimes(4);
  source.mockClear();
  source.mockRejectedValueOnce(new TypeError("fetch failed"))
    .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, data: { item: [{ ticker: "600000" }] } })));
  await expect(fuyao("/api/meta/tickers/list", {})).resolves.toMatchObject({ item: [{ ticker: "600000" }] });
  expect(source).toHaveBeenCalledTimes(2);
});

it("does not retry authentication failures or hide business-code failures", async () => {
  const source = vi.fn().mockResolvedValue(new Response(JSON.stringify({ code: 401, data: { item: [] } }), { status: 401 }));
  vi.stubGlobal("fetch", source);
  await expect(fuyao("/api/meta/tickers/list", {})).rejects.toThrow("请求失败");
  expect(source).toHaveBeenCalledTimes(1);
  source.mockClear().mockResolvedValue(new Response(JSON.stringify({ code: 500, data: { item: [] } })));
  await expect(fuyao("/api/meta/tickers/list", {})).rejects.toThrow("请求失败");
  expect(source).toHaveBeenCalledTimes(1);
});

it.each([429, 4001])("preserves bounded rate-limit backoff for %s", async (status) => {
  const source = vi.fn().mockImplementation(() => Promise.resolve(new Response(
    JSON.stringify({ code: 4001 }),
    { status: status === 429 ? 429 : 200, headers: { "Retry-After": "120" } }
  )));
  vi.stubGlobal("fetch", source);
  await expect(fuyao("/api/meta/tickers/list", {})).rejects.toThrow("持续限流");
  expect(source).toHaveBeenCalledTimes(4);
  expect(vi.mocked(delay).mock.calls.slice(-3).map(([ms]) => ms)).toEqual([120000, 120000, 240000]);
});

it("uses only verified absences inside the window and never borrows unadjusted prices", async () => {
  const source = vi.fn();
  vi.stubGlobal("fetch", source);
  vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({
    ready: true, provider: "fuyao", adjustment: "none", explained: [
      { code: "600185.SH", date: dates[2], reason: "全天停牌" },
      { code: "600000.SH", date: "20260101", reason: "全天停牌" }
    ]
  }));
  source.mockResolvedValueOnce(batchResponse());
  const catalog = [{ ticker: "600185", name: "A", list_date: null }, { ticker: "600000", name: "B", list_date: null }];
  await prepareIntradayHistory(tradeDate, catalog);
  expect(source).toHaveBeenCalledTimes(1);
  expect(String(source.mock.calls[0][0])).toContain("adjust=forward");
  expect(coverage()).toMatchObject({ complete: 1, ready: true, codes: ["600000"], excluded: [`600185:${dates[2]} 全天停牌`] });
});

it("retries a transient non-JSON upstream gateway error", async () => {
  const source = vi.fn().mockResolvedValueOnce(new Response("Bad gateway", { status: 502 }))
    .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, data: { item: rows } })));
  vi.stubGlobal("fetch", source);
  await expect(fuyao("/api/a-share/prices/historical", {})).resolves.toMatchObject({ item: rows });
  expect(source).toHaveBeenCalledTimes(2);
});

it("rejects the wrong adjustment and never substitutes another stock in a batch", async () => {
  const source = vi.fn().mockResolvedValueOnce(batchResponse(rows, "none")).mockResolvedValueOnce(batchResponse());
  vi.stubGlobal("fetch", source);
  const catalog = ["000001", "600000"].map(ticker => ({ ticker, name: ticker, list_date: null }));
  await expect(prepareIntradayHistory(tradeDate, catalog)).rejects.toThrow("复权基准");
  await expect(prepareIntradayHistory(tradeDate, catalog)).rejects.toThrow("000001.SZ");
  expect(new URL(source.mock.calls[1][0]).searchParams.get("thscodes")).toBe("000001.SZ,600000.SH");
  expect(coverage().ready).toBe(false);
});

it("retries 5002 with backoff then splits persistent failures by stock", async () => {
  const source = vi.fn(async (url: string) => {
    const code = new URL(url).searchParams.get("thscodes")!;
    return Response.json(code.includes(",") ? { code: 5002 } :
      { code: 0, data: { adjust: "forward", interval: "1d", item: [{ thscode: code, item: rows }] } });
  });
  vi.stubGlobal("fetch", source);
  await prepareIntradayHistory(tradeDate, ["000001", "600000"].map(ticker => ({ ticker, name: ticker, list_date: null })));
  expect(source).toHaveBeenCalledTimes(6);
  expect(vi.mocked(delay).mock.calls.slice(1, 4).map(([ms]) => ms)).toEqual([2000, 4000, 8000]);
  expect(coverage()).toMatchObject({ complete: 2, ready: true });
});

it("requires dated IPO evidence before excluding a stock without any bars", async () => {
  const source = vi.fn().mockResolvedValueOnce(Response.json({ code: 0, data: { adjust: "forward", interval: "1d",
    item: [{ thscode: "603295.SH", item: [] }, { thscode: "600000.SH", item: rows }] } }))
    .mockResolvedValueOnce(Response.json({ code: 0, data: { item: [{ thscode: "603295.SH", listing_date: null }] } }));
  vi.stubGlobal("fetch", source);
  await prepareIntradayHistory(tradeDate, ["603295", "600000"].map(ticker => ({ ticker, name: ticker, list_date: null })));
  expect(coverage()).toMatchObject({ complete: 1, ready: true, excluded: ["603295:尚未上市"] });
});

it("refreshes all 30 bars for ranking and rejects unresolved or incomplete adjustments", async () => {
  const { reconcileHistory } = await import("../src/data/intradaySnapshot.js");
  const source = vi.fn().mockResolvedValueOnce(batchResponse()).mockResolvedValueOnce(batchResponse(rows.slice(1)))
    .mockResolvedValueOnce(batchResponse()).mockResolvedValueOnce(batchResponse());
  vi.stubGlobal("fetch", source);
  await prepareIntradayHistory(tradeDate, [{ ticker: "600000", name: "A", list_date: null }]);
  const stored = vi.mocked(fs.writeFile).mock.calls.find(([file]) => String(file).endsWith("600000.json.tmp"))!;
  const bars = JSON.parse(String(stored[1])).bars;
  bars[0].close = 9;
  bars[29].close = 11.15;
  const previous = new Map([["600000", 11]]);
  await expect(reconcileHistory(tradeDate, bars, previous)).rejects.toThrow("重取");
  await expect(reconcileHistory(tradeDate, bars, new Map([["600000", 12]]))).rejects.toThrow("重取");
  expect(bars[0].close).toBe(9);
  await reconcileHistory(tradeDate, bars, previous);
  expect(bars[0].close).toBe(11);
  expect(bars[29].close).toBe(11);
  expect(bars).toHaveLength(30);
});
