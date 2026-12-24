import { forwardBatch, validateHistory, fuyao, mainStockCatalog, completeTradingWindow } from "./intradayPreparation.js";
import { currentShanghaiTradeDate } from "./tradingCalendar.js";
import type { DailyBar, MarketDataset, StockSnapshot } from "../shared/types.js";

export function samplingMinutes(now: Date, tradeDate: string): number {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(now).split(":").map(Number);
  const minutes = parts[0] * 60 + parts[1];
  if (currentShanghaiTradeDate(now) !== tradeDate || minutes < 890 || minutes >= 900) throw new Error("未在当日14:50至15:00采样窗口内，未使用盘后数据补造选股报告");
  return minutes - 570 - 90;
}

export function measuredVolumeRatio(volume: number, bars: DailyBar[], minutes: number): number {
  const average = bars.slice(-5).reduce((sum, bar) => sum + bar.volume, 0) / 5;
  if (bars.length < 5 || !Number.isFinite(volume) || volume <= 0 || !Number.isFinite(average) || average <= 0) throw new Error("计算量比所需成交量缺失");
  return volume / (average * minutes / 240);
}

const mismatch = (close: number, previous: number) => Math.abs(close - previous) > Math.max(0.02, previous * 0.005);

// Replace the entire window in the caller's array: ranking and volume ratios must use the same adjustment.
export async function reconcileHistory(day: string, bars: DailyBar[], previous: Map<string, number>) {
  const dates = completeTradingWindow(day);
  const last = dates.at(-1)!;
  const stale = bars.filter(b => b.tradeDate === last && previous.get(b.code)! > 0 && mismatch(b.close, previous.get(b.code)!));
  const replacements = new Map<string, DailyBar[]>();
  for (let i = 0; i < stale.length; i += 10) {
    const batch = stale.slice(i, i + 10).map(b => ({ ticker: b.code, name: b.name, list_date: null }));
    const refreshed = await forwardBatch(batch, dates);
    for (const [index, history] of refreshed.entries()) {
      const code = batch[index].ticker;
      if (!validateHistory(history, dates) || mismatch(history.at(-1)!.close, previous.get(code)!))
        throw new Error(code + " 重取30日前复权日线后仍不完整或与实时昨收不一致");
      replacements.set(code, history);
    }
  }
  if (replacements.size) {
    const kept = bars.filter(b => !replacements.has(b.code));
    bars.length = 0;
    for (const bar of kept) bars.push(bar);
    for (const history of replacements.values()) bars.push(...history);
  }
  return replacements;
}

export async function preflightHistory(day: string, bars: DailyBar[]) {
  const page = await fuyao("/api/a-share/prices/snapshot", { limit: "10000", offset: "0" });
  if (currentShanghaiTradeDate(new Date(page.timestamp)) !== day || page.total > page.item.length || !page.item.length)
    throw new Error("预检行情日期或覆盖异常");
  return reconcileHistory(day, bars, new Map(page.item.map((q: {ticker: string; prev_price: number}) => [q.ticker, Number(q.prev_price)])));
}

export async function strictIntradaySnapshot(tradeDate: string, bars: DailyBar[], excluded = new Set<string>()): Promise<MarketDataset> {
  samplingMinutes(new Date(), tradeDate);
  const start = Date.parse(tradeDate.replace(/^(....)(..)(..)$/, "$1-$2-$3T14:50:00+08:00"));
  const wait = start + 10_000 - Date.now();
  if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
  const catalog = await mainStockCatalog();
  samplingMinutes(new Date(), tradeDate);
  const deadline = Math.min(Date.now() + 60_000, start + 600_000);
  const signal = AbortSignal.timeout(Math.max(0, deadline - Date.now()));
  const timeout = new Error("实时快照等待超时，停止选股");
  const quotes = new Map<string, Record<string, number | string>>();
  let earliest = Infinity;
  for (let offset = 0; offset < 100000; offset += 10000) {
    let page;
    for (let attempt = 1; ; attempt++) {
      if (Date.now() >= deadline) throw timeout;
      try {
        page = await fuyao("/api/a-share/prices/snapshot", { limit: "10000", offset: String(offset) }, signal);
      } catch (error) {
        if (signal.aborted) throw timeout;
        throw error;
      }
      const now = Date.now();
      const stamp = new Date(page.timestamp);
      if (!Number.isFinite(page.timestamp) || !Number.isFinite(stamp.getTime())) throw new Error("行情时间戳无效");
      console.log(JSON.stringify({ event: "intraday-snapshot", offset, attempt, serverTime: new Date(now).toISOString(),
        quoteTime: stamp.toISOString(), lagSeconds: (now - page.timestamp) / 1000 }));
      if (now >= deadline) throw timeout;
      if (page.timestamp >= start || currentShanghaiTradeDate(stamp) !== tradeDate) break;
      if (now + 3000 >= deadline) throw timeout;
      await new Promise(resolve => setTimeout(resolve, 3000));
    }
    samplingMinutes(new Date(page.timestamp), tradeDate);
    if (Math.abs(Date.now() - page.timestamp) > 120_000) throw new Error("实时行情时间戳超过2分钟，停止选股");
    earliest = Math.min(earliest, page.timestamp, Date.now());
    for (const item of page.item) quotes.set(item.ticker, item);
    if (offset + page.item.length >= page.total) break;
    if (!page.item.length || offset >= 90000) throw new Error("行情分页不完整");
  }
  await reconcileHistory(tradeDate, bars, new Map([...quotes].map(([code, row]) => [code, Number(row.prev_price)])));
  samplingMinutes(new Date(), tradeDate);
  if (Date.now() - earliest > 120_000) throw new Error("历史修复后行情已过期");
  const histories = new Map<string, DailyBar[]>();
  for (const bar of bars) histories.set(bar.code, [...(histories.get(bar.code) ?? []), bar]);
  for (const history of histories.values()) history.sort((a, b) => a.tradeDate.localeCompare(b.tradeDate));
  const stocks: StockSnapshot[] = [];
  const startDate = completeTradingWindow(tradeDate)[0];
  for (const stock of catalog) {
    if (excluded.has(stock.ticker) || /ST|退/.test(stock.name) || (stock.list_date && stock.list_date.replaceAll("-", "") > startDate)) continue;
    const row = quotes.get(stock.ticker);
    if (!row) throw new Error(`${stock.ticker} 缺少实时行情`);
    const close = Number(row.last_price), open = Number(row.open_price), high = Number(row.high_price), low = Number(row.low_price);
    const volume = Number(row.volume) / 100, amount = Number(row.turnover), previous = Number(row.prev_price);
    if (volume === 0 && amount === 0) continue;
    if (![close, open, high, low, volume, amount, previous].every(Number.isFinite) || low <= 0 || volume <= 0 || amount <= 0 || previous <= 0 || high < Math.max(open, close) || low > Math.min(open, close)) throw new Error(`${stock.ticker} 实时OHLC或成交量额无效`);
    // A validated 30-session window proves the minimum age even without a listing date.
    const listedDays = stock.list_date ? Math.floor((Date.now() - Date.parse(stock.list_date)) / 86400000) : histories.get(stock.ticker)?.length;
    if (listedDays === undefined || !Number.isFinite(listedDays)) throw new Error(`${stock.ticker} 上市日期缺失`);
    if (listedDays < 20) continue;
    const history = histories.get(stock.ticker);
    if (!history) throw new Error(`${stock.ticker} 缺少完整历史窗口`);
    if (mismatch(history.at(-1)!.close, previous)) throw new Error(`${stock.ticker} 历史前复权价格与实时昨收不一致`);
    stocks.push({ code: stock.ticker, name: stock.name, market: "main", concepts: [], close, open, high, low, volume,
      pctChange: (close / previous - 1) * 100, turnoverAmount: amount, turnoverRate: 0,
      volumeRatio: measuredVolumeRatio(volume, history, samplingMinutes(new Date(earliest), tradeDate)), listedDays, isST: false, isSuspended: false });
  }
  if (!stocks.length) throw new Error("有效主板行情为空");
  return { tradeDate, dataAsOf: new Date(earliest).toISOString(), source: "fuyao", stocks, limitUps: [], dragonTiger: [], sectors: [],
    warnings: ["量比由实际累计成交量÷近5日平均成交量÷当日已交易分钟占比计算；行业资金与龙虎榜数据未参与排序。"] };
}
