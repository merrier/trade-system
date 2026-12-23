import "dotenv/config";
import fs from "node:fs/promises";
import { atomicJson, historyRoot, prepareIntradayHistory, readPreparedHistory } from "../data/intradayPreparation.js";
import { preflightHistory, strictIntradaySnapshot, samplingMinutes } from "../data/intradaySnapshot.js";
import { tradingDayDecision } from "../data/tradingCalendar.js";
import { createMa5PullbackStrategy } from "../core/defaults.js";
import { leaderMessage, leaderPrompt, leaderStrategy, selectLeaders } from "../core/leaderPullback.js";
import { rankStocks } from "../core/scoring.js";
import { deliverReport, writeReportArtifact } from "./reportArtifacts.js";
import type { ReportArtifact, IntradaySelectionReportPayload } from "../shared/types.js";

const day = tradingDayDecision();
if (!day.isTradingDay) {
  console.log(JSON.stringify(day));
  process.exit(0);
}
if (process.argv.includes("--prepare")) {
  await prepareIntradayHistory(day.tradeDate);
  process.exit(0);
}
if (process.argv.includes("--preflight")) {
  const { bars } = await readPreparedHistory(day.tradeDate);
  const refreshed = await preflightHistory(day.tradeDate, bars);
  for (const [code, history] of refreshed) {
    await atomicJson(`${historyRoot}/${code}.json`, {
      endDate: history.at(-1)!.tradeDate, adjustment: "forward", volumeUnit: "lots", bars: history
    });
  }
  console.log("预检日线", bars.length, "条，已更新", refreshed.size, "只股票", [...refreshed.keys()]);
  process.exit(0);
}
const now = new Date().toISOString();
const report: ReportArtifact<IntradaySelectionReportPayload & { runStatus: string }> = {
  id: `intraday-selection-${day.tradeDate}-${Date.now()}`, kind: "intraday-selection", tradeDate: day.tradeDate,
  dataAsOf: now, generatedAt: now, provider: "fuyao", warnings: [], analysis: "", pushMessage: "",
  payload: { runStatus: "failed", strategy: { prompt: leaderPrompt, compiledDsl: leaderStrategy(), warnings: [], unsupported: [], compiledAt: now, engine: "local" }, recommendations: [], monitorPool: [], sectorFlowLeaders: [], factorLegend: {} }
};
try {
  samplingMinutes(new Date(), day.tradeDate);
  const { bars, excluded } = await readPreparedHistory(day.tradeDate);
  const dataset = await strictIntradaySnapshot(day.tradeDate, bars, excluded);
  report.dataAsOf = dataset.dataAsOf;
  report.warnings = [...dataset.warnings, `历史准备排除 ${excluded.size} 只 ST、退市标记或不足 30 个完整交易日的股票。`];
  const map = JSON.parse(await fs.readFile("data/main-board-industries.json", "utf8"));
  if (!map.asOf || map.asOf >= day.tradeDate) throw new Error("行业快照日期不适用");
  const result = selectLeaders(dataset, bars, map.industry);
  report.warnings.push(`行业归属截至 ${map.asOf}，${result.missing} 只缺少分类，仅参与主板均值。`);
  const original = rankStocks(dataset, createMa5PullbackStrategy(), "intraday", { dailyBars: bars }).slice(0, 5);
  const overlap = original.filter(old => result.recommendations.some(item => item.code === old.code));
  report.analysis = `强势回踩主选 ${result.main} 只，补充 ${result.extra} 只。原五日线策略仅作对照，前五与新名单重合 ${overlap.length} 只${overlap.length ? "（" + overlap.map(item => item.name).join("、") + "）" : ""}。`;
  report.payload.recommendations = result.recommendations;
  report.payload.runStatus = "success";
} catch (error) {
  report.analysis = `选股任务失败：${error instanceof Error ? error.message : String(error)}。本次未生成选股结果。`;
  report.warnings = [report.analysis];
}
report.pushMessage = [
  `# ${day.tradeDate} 强势股尾盘回踩与止损计划`,
  `状态：${report.payload.runStatus === "success" ? "已完成" : "失败"}`,
  `${report.payload.runStatus === "success" ? "实际采样" : "任务检查"}时间：${new Date(report.dataAsOf).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}`,
  report.analysis,
  ...leaderMessage(report.payload.recommendations),
  ...report.warnings,
  "https://merrier.wang/trade-system/"
].join("\n\n");
// Persist before delivery: webhook failure must not discard the website report.
await writeReportArtifact("data", report);
if (process.env.SKIP_REPORT_DELIVERY !== "true") {
  const delivered = await deliverReport(report);
  await writeReportArtifact("data", delivered);
  if (delivered.warnings.length > report.warnings.length) process.exitCode = 1;
}
if (process.env.GITHUB_OUTPUT) await fs.appendFile(process.env.GITHUB_OUTPUT, `failed=${report.payload.runStatus !== "success" || !!process.exitCode}\n`);
console.log(JSON.stringify({ tradeDate: report.tradeDate, status: report.payload.runStatus, analysis: report.analysis, count: report.payload.recommendations.length }));
