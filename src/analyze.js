// Finds "idle returns" (you came back after a break and the whole conversation had to be
// re-cached) and simulates what different idle policies would have cost on the same gaps.
//
// Every number is an estimate built from token counts in your logs and list prices.
// The simulations assume the conversation would have gone the same way, which is not
// strictly true: compaction shrinks later turns too (makes it cheaper) but loses detail.

import { priceFor } from './pricing.js';

export const DEFAULTS = {
  minWrite: 20000, // re-caching at least this much of the conversation after a gap counts as a cold return
  minGapMin: 5, // shortest gap that can expire a cache (5-minute TTL)
  summaryTokens: 10000, // size of a compaction summary
  prefixTokens: 27000, // system prompt + tools re-cached after a compaction (measured live on Claude Code)
  hybridCandidates: [15, 30, 60, 120, 240, 480], // minutes to keep warm before compacting
};

const BUCKETS = [
  ['5-15 min', 5, 15],
  ['15-60 min', 15, 60],
  ['1-4 h', 60, 240],
  ['4-24 h', 240, 1440],
  ['> 1 day', 1440, Infinity],
];

const promptOf = (c) => c.read + c.write + c.input;

function writeCost(c, p) {
  return c.w5m * p.write5m + c.w1h * p.write1h;
}

/** TTL in minutes that was in force for this stream after call `c`. */
function ttlAfter(c, prevTtl) {
  if (c.w1h > 0) return 60;
  if (c.w5m > 0) return 5;
  return prevTtl;
}

export function analyze(streams, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  const S = o.summaryTokens;
  const PREFIX = o.prefixTokens;

  const totals = {
    calls: 0,
    streams: 0,
    readTokens: 0,
    writeTokens: 0,
    write5mTokens: 0,
    write1hTokens: 0,
    readCost: 0,
    writeCost: 0,
    firstT: Infinity,
    lastT: 0,
    unknownModels: new Set(),
    unpricedCalls: 0, // calls on those models, left out of every other number
  };

  const events = []; // idle returns
  const gaps = []; // every gap long enough for a policy to act on
  const ends = []; // main sessions at their last call
  const extra1h = new Map(); // per conversation: the added cost if its 5-minute writes were all 1-hour ones

  for (const s of streams) {
    // Every model has its own cache, so a call is compared with the last one on the same model.
    // Switching models re-caches everything whether you took a break or not. That isn't idle tax.
    const last = new Map(); // model -> { call, ttl, pause: the longest silence in the conversation since }
    let lastT = null;
    let end = null;
    for (const c of s.calls) {
      const silence = lastT === null ? 0 : (c.t - lastT) / 60000;
      lastT = c.t;
      for (const x of last.values()) x.pause = Math.max(x.pause, silence);
      const p = priceFor(c.model, promptOf(c));
      if (!p) {
        totals.unknownModels.add(c.model || '(no model name)');
        totals.unpricedCalls++;
        continue;
      }
      if (!end) totals.streams++;
      totals.calls++;
      totals.firstT = Math.min(totals.firstT, c.t);
      totals.lastT = Math.max(totals.lastT, c.t);
      totals.readTokens += c.read;
      totals.writeTokens += c.write;
      totals.write5mTokens += c.w5m;
      totals.write1hTokens += c.w1h;
      totals.readCost += c.read * p.read;
      totals.writeCost += writeCost(c, p);
      extra1h.set(totals.streams, (extra1h.get(totals.streams) || 0) + c.w5m * (p.write1h - p.write5m));

      const prev = last.get(p.model);
      if (prev) {
        // Two clocks. The break is the longest silence in the conversation. The cache has aged for
        // longer than that if another model was used in between.
        const pause = prev.pause;
        const g = (c.t - prev.call.t) / 60000;
        if (pause >= 4) {
          const prevCtx = promptOf(prev.call);
          // Tokens that were already in the conversation and had to be written again. The rest of the
          // write is new content on this turn. It costs the same either way, so it isn't idle tax.
          const again = Math.min(c.write, Math.max(0, prevCtx - c.read));
          // Cold = a lot written again AND reads collapsed. A big write on top of a healthy read is just new content.
          const missed = again > 0 && again >= o.minWrite && pause > o.minGapMin && c.read < 0.5 * prevCtx;
          const actual = writeCost(c, p);
          const redone = missed ? again : 0;
          // The old conversation comes first in a prompt, and 1-hour cache blocks come before 5-minute ones.
          const redone1h = Math.min(redone, c.w1h);
          const redoneCost = redone1h * p.write1h + (redone - redone1h) * p.write5m;
          const gap = {
            g, // minutes since this model's cache was last used
            pause, // minutes you were away
            ttl: prev.ttl,
            ctx: prevCtx, // what a ping or a compaction during the gap would have had to read
            ctxP: priceFor(c.model, prevCtx),
            stream: totals.streams,
            missed,
            redone,
            redoneCost,
            fresh: c.write - redone,
            freshCost: actual - redoneCost, // paid whatever you do about the gap
            // What is really new on this turn, cold return or not. After a compaction only this is left to write.
            new1h: c.w1h - Math.min(again, c.w1h),
            new5m: c.w5m - (again - Math.min(again, c.w1h)),
            input: c.input,
            w5m: c.w5m,
            actual,
            p,
            project: s.project,
            kind: s.kind || 'main',
            t: c.t,
          };
          gaps.push(gap);
          if (missed) events.push(gap);
        }
      }
      end = { call: c, p, ttl: ttlAfter(c, prev ? prev.ttl : 5), pause: 0 };
      last.set(p.model, end);
    }
    // A main session that ended. Nothing can know you won't return, so a live policy keeps paying.
    if (end && s.kind !== 'subagent') {
      const ctx = promptOf(end.call);
      if (ctx >= o.minWrite) ends.push({ t: end.call.t, ttl: end.ttl, ctx, p: end.p });
    }
  }
  const scanEnd = totals.lastT;

  // ---- idle tax: what the idle re-caches cost, minus what they'd cost as warm cache reads
  const taxOf = (e) => e.redoneCost - e.redone * e.p.read;
  let idleWriteTokens = 0;
  let idleCost = 0;
  let idleTax = 0;
  for (const e of events) {
    idleWriteTokens += e.redone;
    idleCost += e.redoneCost;
    idleTax += taxOf(e);
  }

  const buckets = BUCKETS.map(([label, lo, hi]) => {
    const inB = events.filter((e) => e.pause > lo && e.pause <= hi);
    return {
      label,
      events: inB.length,
      main: inB.filter((e) => e.kind === 'main').length,
      subagent: inB.filter((e) => e.kind === 'subagent').length,
      tokens: inB.reduce((a, e) => a + e.redone, 0),
      cost: inB.reduce((a, e) => a + e.redoneCost, 0),
    };
  });

  // ---- what a policy spends on sessions that never came back
  // No summary write here: a compacted session nobody resumes never re-caches anything.
  const endCost = (K, thenCompact) => {
    let cost = 0;
    let compactions = 0;
    let pings = 0;
    for (const e of ends) {
      const idle = (scanEnd - e.t) / 60000;
      const n = Math.floor(Math.min(idle, K) / pingEvery(e.ttl));
      pings += n;
      cost += n * e.ctx * e.p.read;
      if (thenCompact && idle > K) {
        cost += e.ctx * e.p.read + S * e.p.output;
        compactions++;
      }
    }
    return { cost, compactions, pings };
  };

  // ---- policy simulations over every gap >= 4 min
  const pingEvery = (ttl) => (ttl >= 60 ? 55 : 4.5);
  const lifetime = (ttl) => (ttl >= 60 ? 60 : 5);
  const compactAt = (ttl) => (ttl >= 60 ? 55 : 4);
  const compactCost = (gp) => {
    // The return is a much shorter prompt now, which costs less per token on some models.
    const p = priceFor(gp.p.model, S + PREFIX + gp.new1h + gp.new5m + gp.input);
    const summary = (S + PREFIX) * (gp.ttl >= 60 ? p.write1h : p.write5m);
    return gp.ctx * gp.ctxP.read + S * gp.ctxP.output + summary + gp.new1h * p.write1h + gp.new5m * p.write5m;
  };
  const pingCost = (gp, minutes) => Math.floor(minutes / pingEvery(gp.ttl)) * gp.ctx * gp.ctxP.read;
  // The same return with the cache still warm: a cheap read instead of a re-cache.
  const warmCost = (gp) => gp.redone * gp.p.read + gp.freshCost;

  // Nothing outside a running subagent can ping or compact it. Only a longer TTL reaches it.
  const untouchable = (gp) => gp.kind === 'subagent';

  const policyActual = () => gaps.reduce((a, gp) => a + gp.actual, 0);

  // A) Force 1-hour TTL on every write.
  const ttl1hCost = (gp) => {
    if (!gp.missed) return gp.actual;
    return gp.g <= 60 ? gp.redone * gp.p.read + gp.fresh * gp.p.write1h : (gp.redone + gp.fresh) * gp.p.write1h;
  };
  // Every 5-minute write now costs the 1-hour rate. Cold returns are repriced by ttl1hCost, so they don't pay twice.
  const surcharges = new Map(extra1h);
  for (const gp of gaps) if (gp.missed) surcharges.set(gp.stream, surcharges.get(gp.stream) - gp.w5m * (gp.p.write1h - gp.p.write5m));
  function policyTtl1h() {
    const surcharge = [...surcharges.values()].reduce((a, x) => a + x, 0);
    return { cost: gaps.reduce((a, gp) => a + ttl1hCost(gp), 0) + surcharge, surcharge };
  }

  // B) Compact just before the cache would expire.
  function policyCompact() {
    let cost = 0;
    let compactions = 0;
    for (const gp of gaps) {
      if (untouchable(gp)) cost += gp.actual;
      else if (gp.g > compactAt(gp.ttl)) {
        cost += compactCost(gp);
        compactions++;
      } else cost += gp.actual;
    }
    let endSpend = 0;
    for (const e of ends) {
      if ((scanEnd - e.t) / 60000 > compactAt(e.ttl)) {
        endSpend += e.ctx * e.p.read + S * e.p.output;
        compactions++;
      }
    }
    return { cost: cost + endSpend, compactions, endSpend };
  }

  // C) Keep the cache warm with tiny pings for up to K minutes, then (optionally) compact.
  function policyHybrid(K, thenCompact) {
    let cost = 0;
    let compactions = 0;
    let pings = 0;
    for (const gp of gaps) {
      if (untouchable(gp)) {
        cost += gp.actual;
        continue;
      }
      const every = pingEvery(gp.ttl);
      const n = Math.floor(Math.min(gp.g, K) / every);
      pings += n;
      cost += pingCost(gp, Math.min(gp.g, K));
      // Without a compaction, the last ping keeps the cache for one more lifetime.
      const warmUntil = thenCompact || !n ? K : n * every + lifetime(gp.ttl);
      if (gp.g <= Math.max(K, warmUntil)) {
        cost += warmCost(gp);
      } else if (thenCompact) {
        cost += compactCost(gp);
        compactions++;
      } else {
        cost += gp.actual;
      }
    }
    const end = endCost(K, thenCompact);
    return {
      cost: cost + end.cost,
      compactions: compactions + end.compactions,
      pings: pings + end.pings,
      endSpend: end.cost,
    };
  }

  // D) Hindsight: the cheapest choice for each gap if you knew when you'd return. The cache length is
  // set when a conversation starts, so that choice is made once per conversation.
  function policyOracle() {
    const perGap = new Map();
    const with1h = new Map(surcharges);
    for (const gp of gaps) {
      // Only the pings it takes for the last one to reach your return.
      const pings = Math.max(0, Math.ceil((gp.g - lifetime(gp.ttl)) / pingEvery(gp.ttl)));
      const warm = pings * gp.ctx * gp.ctxP.read + warmCost(gp);
      const best = untouchable(gp) ? gp.actual : Math.min(gp.actual, warm, compactCost(gp));
      perGap.set(gp.stream, (perGap.get(gp.stream) || 0) + best);
      with1h.set(gp.stream, with1h.get(gp.stream) + ttl1hCost(gp));
    }
    let cost = 0;
    for (const [stream, best] of perGap) cost += Math.min(best, with1h.get(stream));
    return { cost };
  }

  const actual = policyActual();
  const hybrids = o.hybridCandidates.map((K) => ({ K, ...policyHybrid(K, true) }));
  const bestHybrid = hybrids.reduce((a, b) => (b.cost < a.cost ? b : a));
  const bestKeepWarm = o.hybridCandidates
    .map((K) => ({ K, ...policyHybrid(K, false) }))
    .reduce((a, b) => (b.cost < a.cost ? b : a));

  const policies = [
    { key: 'actual', name: 'What you did', cost: actual, note: '' },
    {
      key: 'ttl1h',
      name: 'Force 1-hour cache everywhere (ENABLE_PROMPT_CACHING_1H)',
      ...policyTtl1h(),
    },
    { key: 'compact', name: 'Compact right before the cache expires', ...policyCompact() },
    {
      key: 'keepwarm',
      name: `Keep warm up to ${bestKeepWarm.K} min, then let it expire`,
      ...bestKeepWarm,
    },
    {
      key: 'hybrid',
      name: `Keep warm up to ${bestHybrid.K} min, then compact (Warm Window)`,
      ...bestHybrid,
    },
    { key: 'oracle', name: 'Best possible (hindsight, not achievable)', ...policyOracle() },
  ].map((pl) => ({ ...pl, saved: actual - pl.cost, savedPct: actual ? (actual - pl.cost) / actual : 0 }));

  // per-project idle tax
  const byProject = new Map();
  for (const e of events) {
    const k = e.project || '(unknown)';
    const r = byProject.get(k) || { project: k, events: 0, tax: 0, tokens: 0 };
    r.events++;
    r.tax += taxOf(e);
    r.tokens += e.redone;
    byProject.set(k, r);
  }

  const byKind = {};
  for (const k of ['main', 'subagent']) {
    const ev = events.filter((e) => e.kind === k);
    byKind[k] = {
      events: ev.length,
      tokens: ev.reduce((a, e) => a + e.redone, 0),
      tax: ev.reduce((a, e) => a + taxOf(e), 0),
    };
  }

  const cacheSpend = totals.readCost + totals.writeCost;
  return {
    options: o,
    totals: { ...totals, unknownModels: [...totals.unknownModels], cacheSpend },
    idle: {
      events: events.length,
      writeTokens: idleWriteTokens,
      shareOfWrites: totals.writeTokens ? idleWriteTokens / totals.writeTokens : 0,
      cost: idleCost,
      tax: idleTax,
      shareOfCacheSpend: cacheSpend ? idleTax / cacheSpend : 0,
      avgRewrite: events.length ? idleWriteTokens / events.length : 0,
      byKind,
      buckets,
    },
    gapsConsidered: gaps.length,
    policies,
    hybrids: hybrids.map(({ K, cost }) => ({ K, cost, saved: actual - cost })),
    projects: [...byProject.values()].sort((a, b) => b.tax - a.tax),
  };
}
