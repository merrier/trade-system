import type { DailyBar, MarketDataset, RecommendationResult } from "../shared/types.js";
import { createMa5PullbackStrategy } from "./defaults.js";
import { rankStocks } from "./scoring.js";

export const leaderPrompt = "强势股尾盘回踩｜强行业缩量前五，另取强行业总榜前二中得分最高的一只非缩量股。次日尾盘破动态五日线超过2%清仓，第五日盈利达10%后以最高收盘回撤15%退出。";

export function leaderStrategy() {
  const dsl = createMa5PullbackStrategy(["main"]);
  Object.assign(dsl.filters, { maxIntradayBreakMa5Pct: 100, minTodayPctChange: -5, maxFiveDayRangePct: 40, maxTwentyDayRangePct: 80 });
  return dsl;
}

// P < 0.98 * (S + P) / 5 means P < 49 * S / 201. Quote the highest qualifying cent.
export function stopReference(fourCloses: number[]) {
  const sum = fourCloses.reduce((total, price) => total + price, 0);
  return (Math.ceil(sum * 4900 / 201 - 1e-9) - 1) / 100;
}

export function selectLeaders(dataset: MarketDataset, bars: DailyBar[], industries: Record<string, string>) {
  const stocks = new Map(dataset.stocks.map(stock => [stock.code, stock]));
  const peers = new Map<string, { sum: number; count: number }>();
  let total = 0, missing = 0;
  for (const stock of dataset.stocks) {
    total += stock.pctChange;
    const industry = industries[stock.code];
    if (!industry) { missing++; continue; }
    const group = peers.get(industry) ?? { sum: 0, count: 0 };
    group.sum += stock.pctChange;
    group.count++;
    peers.set(industry, group);
  }
  if (![...peers.values()].some(group => group.count >= 6)) throw new Error("行业映射缺失或同业样本不足，无法判断强弱");
  const candidates = rankStocks({ ...dataset, stocks: [...stocks.values()].sort((a, b) => a.code.localeCompare(b.code)) },
    leaderStrategy(), "intraday", { dailyBars: bars, limit: stocks.size });
  let strong = 0, main = 0, extra = 0;
  const recommendations = [];
  for (const item of candidates) {
    const stock = stocks.get(item.code)!;
    const industry = industries[item.code];
    const group = peers.get(industry);
    if (!group || group.count < 6) continue;
    const sectorPct = (group.sum - stock.pctChange) / (group.count - 1);
    const marketPct = (total - stock.pctChange) / (stocks.size - 1);
    if (sectorPct <= marketPct + 1e-10) continue;
    strong++;
    const shrink = stock.volumeRatio < 1;
    if (shrink ? main >= 5 : strong > 2 || extra > 0) continue;
    if (shrink) main++; else extra++;
    const closes = bars.filter(b => b.code === item.code && b.tradeDate < dataset.tradeDate)
      .sort((a, b) => a.tradeDate.localeCompare(b.tradeDate)).slice(-3).map(b => b.close);
    if (closes.length !== 3) throw new Error(item.code + " 止损参考价缺少历史收盘价");
    const stop = stopReference([...closes, stock.close]);
    const reason = `${shrink ? "主选·缩量" : "补充·非缩量"}｜${industry} 同业 ${sectorPct.toFixed(2)}%，主板 ${marketPct.toFixed(2)}%｜量比 ${stock.volumeRatio.toFixed(3)}`;
    const plan = [
      `次日止损｜14:50 低于动态 MA5 × 98% 才全卖（按当前价估算 ≤ ${stop.toFixed(2)} 元），盘中触碰忽略。`,
      `第5日去留｜14:50 收益不足10%全卖（按现价估算达标价 ${(Math.ceil(stock.close * 110 - 1e-9) / 100).toFixed(2)} 元）。达标后从最高收盘回撤≥15%，下个可卖开盘清仓。`
    ];
    recommendations.push({ ...item, rank: recommendations.length + 1, reasons: [reason, ...item.reasons],
      risks: [...plan, ...item.risks.filter(risk => !risk.startsWith("止损线"))],
      factors: { ...item.factors, signalPrice: stock.close, nextStopEstimate: stop, sectorPct, marketPct } });
  }
  return { recommendations, missing, main, extra };
}

export function leaderMessage(items: RecommendationResult[]) {
  if (!items.length) return [];
  return [
    "按尾盘买入制定计划，买入日为第0日。参考价暂用采样价代替今日收盘和买价。次日用前4日正式收盘和14:50现价重算MA5，以实际条件为准。次日和第5日的尾盘卖出信号按14:51执行。",
    "第5日按实际买入价计算含分红送转的费前收益。达标则继续持有，从当日收盘起按买入以来最高收盘总价值计算回撤。遇停牌或跌停无法成交时顺延。",
    ...items.map(item => [
      `${item.rank}. ${item.name}（${item.code}）｜现价 ${item.factors.signalPrice.toFixed(2)} 元｜${item.score.toFixed(2)} 分`,
      item.reasons[0], ...item.risks.slice(0, 2)
    ].join("\n"))
  ];
}
