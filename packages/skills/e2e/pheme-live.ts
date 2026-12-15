// Live smoke test for Pheme against the real sources (Hyperliquid info API, the news feeds, Bluesky). Run from
// packages/skills:
//   node e2e/pheme-live.ts [coin]
// No language model is used: every Pheme text is written from fixed rules. X is used only when XAI_API_KEY is set.

import { createChains } from "../src/chains.ts";
import { createNet } from "../src/net.ts";
import { runSkill, type RuntimeDeps } from "../src/runtime.ts";
import { coinBrief, crowdVsBook, narrativeRadar } from "../src/agents/pheme/index.ts";
import type { CoinBriefResult } from "../src/agents/pheme/coin-brief.ts";
import type { CrowdVsBookResult } from "../src/agents/pheme/crowd-vs-book.ts";
import type { RadarResult } from "../src/agents/pheme/narrative-radar.ts";
import type { SourceStatus } from "../src/agents/pheme/news.ts";
import { assertNumbersTrace } from "../test/metron-fakes.ts";

const coin = process.argv[2] ?? "HYPE";
const net = createNet();
const deps: RuntimeDeps = {
  net,
  chains: createChains({ net }),
  keys: { xaiApiKey: process.env.XAI_API_KEY },
};
const line = (s: string) => console.log(s);
const showSources = (sources: SourceStatus[]) => line(`  sources: ${sources.map((s) => `${s.ok ? "OK" : "FAIL"} ${s.name}${s.detail ? ` (${s.detail})` : ""}`).join(" | ")}`);
let failures = 0;
// Pause between skills: Hyperliquid's info API answers 429 when hammered.
const pause = () => new Promise((res) => setTimeout(res, 2000));

line(`Pheme live smoke, coin ${coin}, rules only, xAI ${deps.keys?.xaiApiKey ? "on" : "off"}`);

{
  await pause();
  const r = await runSkill(narrativeRadar, { limit: 5 }, deps);
  line(`\n== pheme/narrative-radar (${r.ms} ms) ok=${r.ok}`);
  if (r.ok) {
    const o = r.output as RadarResult;
    line(`  scanned ${JSON.stringify(o.scanned)}, basis ${o.basis}`);
    for (const p of o.picks) {
      const m = p.market;
      line(`  #${p.rank} ${p.coin} score ${p.score} ${JSON.stringify(p.scoreParts)}  px ${m.markPx} chg ${m.change24hPct}% vol $${(m.volume24hUsd / 1e6).toFixed(1)}M (x${m.volumeVsAverage ?? "?"} avg) OI $${(m.openInterestUsd / 1e6).toFixed(1)}M funding ${m.fundingAprPct}%/y premium ${m.premiumPct}%`);
      line(`     reasons: ${p.reasons.join("; ")}`);
      line(`     headlines ${p.headlines.length}/${p.headlineMatches}; bluesky ${p.social.mood ? `${p.social.mood.posts} posts, ${p.social.mood.authors} authors, ${p.social.mood.label} ${p.social.mood.score}` : "unavailable"}`);
      for (const h of p.headlines.slice(0, 2)) line(`     - [${h.source}] ${h.publishedAt} (${h.matchedIn}) ${h.title}\n       ${h.url}`);
      for (const s of p.social.topPosts.slice(0, 2)) line(`     * @${s.author}: ${s.text.slice(0, 110)}`);
      line(`     sector: ${p.sector.sector}${p.sector.ecosystem ? ` / ${p.sector.ecosystem}` : ""}; focus ${JSON.stringify(p.sector.focus)}`);
      line(`     why [${p.why.regime}]: ${p.why.text} ${JSON.stringify(p.why.cites)}`);
    }
    showSources(o.sources);
    line(`  notes: ${o.notes.join(" ")}`);
  } else {
    failures++;
    line(`  error: ${JSON.stringify(r.error)}`);
  }
}

{
  await pause();
  const r = await runSkill(coinBrief, { coin }, deps);
  line(`\n== pheme/coin-brief ${coin} (${r.ms} ms) ok=${r.ok}`);
  if (r.ok) {
    const o = r.output as CoinBriefResult;
    line(`  matched on: ${o.matchedOn.join(", ")}`);
    line(`  perp: ${JSON.stringify(o.market.perp)}`);
    line(`  spot: ${JSON.stringify(o.market.spot)}`);
    line(`  headlines ${o.headlines.length} of ${o.headlineMatches}`);
    for (const h of o.headlines.slice(0, 5)) line(`  - [${h.source}] ${h.publishedAt} (${h.matchedIn}) ${h.title}\n    ${h.url}`);
    line(`  mood: ${JSON.stringify(o.social.mood)}`);
    for (const p of o.social.topPosts.slice(0, 3)) line(`  * ${p.source} @${p.author} (${p.label}) ${p.text.slice(0, 120)}\n    ${p.url}`);
    line(`  sector: ${o.sector.sector}${o.sector.ecosystem ? ` / ${o.sector.ecosystem}` : ""}; focus ${JSON.stringify(o.sector.focus)}`);
    line(`  brief [${o.brief.regime}, crowd ${o.brief.crowd}, ${o.brief.crowdVsBook}] (${o.brief.text.split(/\s+/).length} words): ${o.brief.text}`);
    for (const s of o.brief.sentences) line(`    - ${JSON.stringify(s.cites)} ${s.text.slice(0, 60)}`);
    showSources(o.sources);
    line(`  notes: ${o.notes.join(" ")}`);
  } else {
    failures++;
    line(`  error: ${JSON.stringify(r.error)}`);
  }
}

for (const c of [coin, "BTC"]) {
  await pause();
  const r = await runSkill(crowdVsBook, { coin: c }, deps);
  line(`\n== pheme/crowd-vs-book ${c} (${r.ms} ms) ok=${r.ok}`);
  if (r.ok) {
    const o = r.output as CrowdVsBookResult;
    line(`  label ${o.label}: ${o.reading}`);
    try {
      assertNumbersTrace(o.reading, o);
    } catch (e) {
      failures++;
      line(`  FAIL reading trace: ${(e as Error).message}`);
    }
    line(`  crowd ${o.crowd.stance} ${JSON.stringify(o.crowd.mood)} by source ${JSON.stringify(o.crowd.bySource)}`);
    line(`  book ${o.book.lean}${o.book.strong ? " (strong)" : ""}: funding ${o.book.fundingAprPct}%/y, premium ${o.book.premiumPct}%, OI $${(o.book.openInterestUsd / 1e6).toFixed(1)}M, OI/vol ${o.book.oiToVolume}`);
    line(`  drivers: ${o.book.drivers.join("; ")}`);
    showSources(o.sources);
  } else {
    failures++;
    line(`  error: ${JSON.stringify(r.error)}`);
  }
}

// BTC on Hyperliquid spot is Unit's UBTC, whose reported circulating supply is the bridge's genesis mint: the market
// cap must be withheld with a note, not shown as hundreds of billions.
{
  await pause();
  const r = await runSkill(coinBrief, { coin: "BTC" }, deps);
  const spot = r.ok ? (r.output as CoinBriefResult).market.spot : null;
  line(`\n== coin-brief BTC spot market cap: ${JSON.stringify(spot && { name: spot.name, markPx: spot.markPx, circulatingSupply: spot.circulatingSupply, marketCapUsd: spot.marketCapUsd, marketCapNote: spot.marketCapNote })}`);
  if (!r.ok || !spot || spot.marketCapUsd !== null || !spot.marketCapNote) failures++;
}

{
  await pause();
  const r = await runSkill(coinBrief, { coin: "NOTACOINXYZ" }, deps);
  line(`\n== not_found check: ok=${r.ok} ${r.ok ? "" : JSON.stringify(r.error)}`);
  if (r.ok || r.error.code !== "not_found") failures++;
}

line(`\n${failures === 0 ? "All live calls answered." : `${failures} live call(s) failed.`}`);
process.exitCode = failures === 0 ? 0 : 1;
