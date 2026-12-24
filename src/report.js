import { basename } from 'node:path';

export const REPO = 'https://github.com/Shoberman2/warm-window';
export const RUN = 'npx github:Shoberman2/warm-window';
export const AUTO_POLICY_ISSUE = `${REPO}/issues/1`;

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code) => (s) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const bold = c('1');
const dim = c('2');
const green = c('32');
const yellow = c('33');
const cyan = c('36');

export const usd = (n) => {
  const sign = n < 0 ? '-' : '';
  const a = Math.abs(n);
  return `${sign}$${a >= 100 ? a.toFixed(0) : a.toFixed(2)}`;
};
export const tok = (n) => {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(0)}k`;
  return String(Math.round(n));
};
export const pct = (x) => `${(x * 100).toFixed(1)}%`;
const day = (t) => new Date(t).toISOString().slice(0, 10);
const pad = (s, n) => String(s) + ' '.repeat(Math.max(0, n - visible(s)));
const padL = (s, n) => ' '.repeat(Math.max(0, n - visible(s))) + String(s);
// eslint-disable-next-line no-control-regex
const visible = (s) => String(s).replace(/\x1b\[[0-9;]*m/g, '').length;

function bar(frac, width = 24) {
  const n = Math.round(Math.max(0, Math.min(1, frac)) * width);
  return '█'.repeat(n) + dim('░'.repeat(width - n));
}

const callsLine = (t) =>
  t.calls ? `${t.calls.toLocaleString()} model calls · ${t.streams} sessions & subagents · ${day(t.firstT)} → ${day(t.lastT)}` : 'No calls it can price';

/** Names the models it has no price for, so a missing cost is never mistaken for a small one. */
function unpricedNote(t) {
  if (!t.unpricedCalls) return [];
  const n = t.unpricedCalls;
  return [
    yellow(`  Unknown price: ${t.unknownModels.join(', ')}`),
    dim(`  ${n.toLocaleString()} ${n === 1 ? 'call is' : 'calls are'} left out of every number below, not guessed.`),
  ];
}

// A receipt gets shared on its own, so it says when part of the history is missing from it.
const partial = (t) => (t.unpricedCalls ? ', priced calls only' : '');

const noReceipt = (what, t) => `No ${what} receipt: no known price for ${t.unknownModels.join(', ')}.`;

export function receiptLine(r) {
  if (!r.totals.calls && r.totals.unpricedCalls) return noReceipt('Claude Code', r.totals);
  return `My Claude Code idle tax: ${usd(r.idle.tax)} across ${r.idle.events} cold returns (${pct(
    r.idle.shareOfCacheSpend,
  )} of cache spend${partial(r.totals)}). Check yours: ${RUN} scan`;
}

export function renderReport(r, { showPaths = false, top = 5 } = {}) {
  const L = [];
  const t = r.totals;
  const I = r.idle;

  L.push('');
  L.push(bold('  warm-window') + dim('  ·  your Claude Code idle tax'));
  L.push(
    dim(
      `  ${callsLine(t)}`,
    ),
  );
  L.push(...unpricedNote(t));
  L.push('');

  // ---- receipt
  L.push(bold('  THE RECEIPT'));
  const hit = t.readTokens / Math.max(1, t.readTokens + t.writeTokens);
  const hitNote = hit >= 0.9 && I.events > 0 ? dim('(looks great, hides the expensive moments)') : '';
  L.push(`  Cache hit rate          ${pct(hit)} ${hitNote}`);
  L.push(`  Cache spend (est.)      ${usd(t.cacheSpend)} ${dim(`= ${usd(t.readCost)} reads + ${usd(t.writeCost)} writes`)}`);
  L.push(`  Cold returns            ${bold(I.events)} ${dim(`times a conversation resumed after its cache expired${I.events ? ` (~${tok(I.avgRewrite)} tokens re-cached each)` : ''}`)}`);
  L.push(dim(`    you took a break      ${padL(I.byKind.main.events, 4)} · ${usd(I.byKind.main.tax)} idle tax`));
  L.push(dim(`    a subagent waited     ${padL(I.byKind.subagent.events, 4)} · ${usd(I.byKind.subagent.tax)} idle tax (slow tool, 5-min cache)`));
  L.push(`  Re-cached after gaps    ${tok(I.writeTokens)} tokens ${dim(`= ${pct(I.shareOfWrites)} of all cache writes`)}`);
  L.push(`  ${bold('Idle tax')}                ${bold(yellow(usd(I.tax)))} ${dim(`= ${pct(I.shareOfCacheSpend)} of cache spend, extra paid vs. a warm cache`)}`);
  L.push('');

  if (I.events === 0) {
    if (t.unpricedCalls) {
      L.push(green('  No idle tax found') + ' in the calls it could price.');
    } else {
      L.push(green('  No idle tax found.') + ' None of your long conversations went cold and had to be re-cached.');
      L.push(dim('  Nothing to fix. Run this again after a few weeks of longer sessions.'));
    }
    L.push('');
    L.push(dim(`  A "cold return" = at least ${tok(r.options.minWrite)} tokens of the conversation cached again after a gap > ${r.options.minGapMin} min, where cache reads fell below half the prior context. Nothing was sent anywhere.`));
    L.push('');
    return L.join('\n');
  }

  // ---- when you come back
  L.push(bold('  HOW LONG THE GAPS WERE') + dim('  (you / subagent)'));
  const maxEv = Math.max(1, ...I.buckets.map((b) => b.events));
  for (const b of I.buckets) {
    L.push(`  ${pad(b.label, 11)} ${bar(b.events / maxEv)} ${padL(b.main, 4)} / ${pad(b.subagent, 4)} ${dim(`· ${usd(b.cost)}`)}`);
  }
  L.push('');

  // ---- policies
  L.push(bold('  WHAT EACH FIX WOULD HAVE COST') + dim(`  (same ${r.gapsConsidered} gaps, cache cost around them)`));
  for (const p of r.policies) {
    const saved =
      p.key === 'actual'
        ? dim('baseline')
        : p.saved >= 0
          ? green(`saves ${usd(p.saved)} (${pct(p.savedPct)})`)
          : yellow(`costs ${usd(-p.saved)} more`);
    const name = p.key === 'hybrid' ? bold(p.name) : p.key === 'oracle' ? dim(p.name) : p.name;
    L.push(`  ${pad(name, 64)} ${padL(usd(p.cost), 8)}  ${saved}`);
    const extra = [];
    if (p.surcharge) extra.push(`includes ${usd(p.surcharge)} extra for paying the 1-hour rate on every write`);
    if (p.compactions) extra.push(`${p.compactions} compactions (each one is lossy)`);
    if (p.pings) extra.push(`${p.pings.toLocaleString()} keep-warm pings`);
    if (p.endSpend) extra.push(`includes ${usd(p.endSpend)} on sessions you never returned to`);
    if (extra.length) L.push(dim(`      ${extra.join(' · ')}`));
  }
  L.push('');

  // ---- projects
  if (r.projects.length) {
    L.push(bold('  WHERE THE IDLE TAX CAME FROM'));
    for (const p of r.projects.slice(0, top)) {
      const name = showPaths ? p.project : basename(p.project) || p.project;
      L.push(`  ${pad(name, 32)} ${padL(usd(p.tax), 8)}  ${dim(`${p.events} returns · ${tok(p.tokens)} re-cached`)}`);
    }
    L.push('');
  }

  // ---- what to do
  const best = r.policies.find((p) => p.key === 'hybrid');
  L.push(bold('  WHAT YOU CAN DO TODAY'));
  L.push(`  1. Before you step away from a long session, run ${cyan('/compact')} (or start a fresh session with a handoff note).`);
  L.push(`  2. If "Force 1-hour cache" shows a saving, run claude with ${cyan('ENABLE_PROMPT_CACHING_1H=1')}, the only fix that reaches subagents.`);
  L.push(`  3. Want Warm Window to do this for you automatically (est. ${usd(best.saved)} here)?`);
  L.push(`     👍 or comment on ${cyan(AUTO_POLICY_ISSUE)}. That decides whether it gets built.`);
  L.push('');

  L.push(dim('  Share your receipt:'));
  L.push(`  ${receiptLine(r)}`);
  L.push('');

  L.push(
    dim(
      `  Estimates at Anthropic API list prices. On a Pro/Max plan you pay in usage limits, not dollars, but the proportions hold.\n` +
        `  A "cold return" = at least ${tok(r.options.minWrite)} tokens of the conversation cached again after a gap > ${r.options.minGapMin} min, where cache reads fell below half the prior context. Some may be deliberate fresh starts.\n` +
        `  Simulations assume a ${tok(r.options.summaryTokens)}-token summary plus ${tok(r.options.prefixTokens)} tokens of system prompt re-cached after compacting, and ignore that compaction also makes later turns cheaper.\n` +
        `  Compact and keep-warm apply to main sessions only: nothing can ping a subagent while it waits.\n` +
        `  Keep-warm pings may count against plan usage limits. Nothing was sent anywhere: this ran entirely on your machine.`,
    ),
  );
  L.push('');
  return L.join('\n');
}

export function codexReceiptLine(r) {
  if (!r.totals.calls && r.totals.unpricedCalls) return noReceipt('Codex', r.totals);
  return `My Codex idle tax: ${usd(r.idle.tax)} across ${r.idle.events} cold returns (${pct(
    r.idle.shareOfSpend,
  )} of spend${partial(r.totals)}). Check yours: ${RUN} scan`;
}

export function renderCodexReport(r, { showPaths = false, top = 5 } = {}) {
  const L = [];
  const t = r.totals;
  const I = r.idle;
  L.push('');
  L.push(bold('  warm-window') + dim('  ·  your Codex idle tax (measuring only)'));
  L.push(dim(`  ${callsLine(t)}`));
  L.push(...unpricedNote(t));
  L.push('');
  L.push(bold('  THE RECEIPT'));
  L.push(`  Cache hit rate          ${pct(t.hitRate)}`);
  L.push(`  Model spend (est.)      ${usd(t.spend)}`);
  L.push(`  Cold returns            ${bold(I.events)} ${dim(`times a conversation resumed after its cache expired${I.events ? ` (~${tok(I.avgRedone)} tokens redone each)` : ''}`)}`);
  L.push(dim(`    you took a break      ${padL(I.main.events, 4)} · ${usd(I.main.tax)} idle tax`));
  L.push(dim(`    a subagent waited     ${padL(I.subagent.events, 4)} · ${usd(I.subagent.tax)} idle tax`));
  L.push(`  ${bold('Idle tax')}                ${bold(yellow(usd(I.tax)))} ${dim(`= ${pct(I.shareOfSpend)} of spend, extra paid vs. a warm cache`)}`);
  L.push('');
  if (I.events) {
    L.push(bold('  HOW LONG THE GAPS WERE') + dim('  (you / subagent)'));
    const maxEv = Math.max(1, ...I.buckets.map((b) => b.main + b.subagent));
    for (const b of I.buckets) {
      L.push(`  ${pad(b.label, 11)} ${bar((b.main + b.subagent) / maxEv)} ${padL(b.main, 4)} / ${pad(b.subagent, 4)} ${dim(`· ${usd(b.tax)}`)}`);
    }
    L.push('');
    L.push(bold('  WHERE THE IDLE TAX CAME FROM'));
    for (const p of r.projects.slice(0, top)) {
      const name = showPaths ? p.project : basename(p.project) || p.project;
      L.push(`  ${pad(name, 32)} ${padL(usd(p.tax), 8)}  ${dim(`${p.events} returns · ${tok(p.tokens)} redone`)}`);
    }
    L.push('');
  } else {
    L.push(green('  No idle tax found') + (t.unpricedCalls ? ' in the calls it could price.' : '.'));
    L.push('');
  }
  L.push(dim(`  Estimates at OpenAI API list prices. On a ChatGPT plan you pay in usage limits, not dollars.\n  Fix simulations aren't available for Codex yet. Long-context pricing isn't modeled, so very large sessions may cost more.`));
  L.push('');
  return L.join('\n');
}

const secs = (n) => (n >= 3600 ? `${(n / 3600).toFixed(1)} h` : n >= 90 ? `${(n / 60).toFixed(1)} min` : `${n.toFixed(1)} s`);

export function openReceiptLine(r) {
  const I = r.idle;
  const cost = [I.tax > 0 && usd(I.tax), I.seconds >= 1 && `${secs(I.seconds)} of waiting`].filter(Boolean).join(' and ') || `${tok(I.tokens)} tokens redone`;
  return `My AI model idle tax: ${cost} across ${I.events} cold return${I.events === 1 ? '' : 's'}. Check yours: ${RUN} scan`;
}

export function renderOpenReport(r) {
  const L = [];
  const t = r.totals;
  const I = r.idle;
  L.push('');
  L.push(bold('  warm-window') + dim('  ·  your idle tax on recorded models (measuring only)'));
  L.push(dim(`  ${t.calls.toLocaleString()} model calls · ${t.conversations} conversation${t.conversations === 1 ? '' : 's'} · ${day(t.firstT)} → ${day(t.lastT)}`));
  L.push('');
  L.push(bold('  THE RECEIPT'));
  L.push(`  Cache hit rate          ${t.hitRate === null ? dim('not reported by this server') : pct(t.hitRate)}`);
  if (t.spend) L.push(`  Model spend (est.)      ${usd(t.spend)}`);
  L.push(`  Cold returns            ${bold(I.events)} ${dim(`time${I.events === 1 ? '' : 's'} a conversation resumed after its cache was gone`)}`);
  L.push(`  Tokens redone           ${tok(I.tokens)}`);
  if (I.seconds) L.push(`  ${bold('Extra waiting')}           ${bold(yellow(secs(I.seconds)))} ${dim('compared with a warm start')}`);
  if (I.tax) L.push(`  ${bold('Idle tax')}                ${bold(yellow(usd(I.tax)))}`);
  L.push('');
  if (!I.events) {
    L.push(green('  No idle tax found.'));
    L.push('');
  } else {
    L.push(bold('  HOW LONG THE GAPS WERE'));
    const maxEv = Math.max(1, ...I.buckets.map((b) => b.events));
    for (const b of I.buckets.filter((x) => x.events || x.label !== 'under 5 min')) L.push(`  ${pad(b.label, 12)} ${bar(b.events / maxEv)} ${padL(b.events, 4)} ${dim(`· ${[b.seconds >= 0.1 && secs(b.seconds), b.tax > 0 && usd(b.tax)].filter(Boolean).join(' · ') || 'none'}`)}`);
    L.push('');
  }
  L.push(bold('  BY MODEL'));
  for (const m of r.models) {
    const cost = [m.seconds >= 0.1 && secs(m.seconds), m.tax > 0 && usd(m.tax)].filter(Boolean).join(' · ');
    L.push(`  ${pad(m.model.slice(0, 40), 42)} ${padL(m.events, 4)} cold of ${pad(m.calls, 6)} ${dim(`${m.local ? 'local' : m.host}${cost ? ` · ${cost}` : ''}`)}`);
  }
  L.push('');
  if (r.unpriced.length) L.push(dim(`  No dollar figures for ${r.unpriced.join(', ')}. Add yours with --price input,cached,output (dollars per 1M tokens).`));
  if (t.noCacheData) L.push(dim(`  ${t.noCacheData} calls had no cache data, so those are judged by wait time alone.`));
  L.push(dim('  Local models show time because there is no bill. Fix simulations are not available for these models yet.'));
  L.push('');
  return L.join('\n');
}
