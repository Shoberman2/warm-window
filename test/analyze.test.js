import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, existsSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseTranscript, parseFile, loadStreams, cachePath } from '../src/parse.js';
import { analyze } from '../src/analyze.js';
import { priceFor, priceForOpenAI } from '../src/pricing.js';
import { parseCodexFile, parseCodexLines, analyzeCodex } from '../src/codex.js';

process.env.XDG_CACHE_HOME = mkdtempSync(join(tmpdir(), 'ww-cache-')); // never touch the real cache

const T0 = Date.parse('2026-10-01T09:00:00Z');
const min = (m) => T0 + m * 60000;

function line({ t, id, model = 'claude-opus-5-5', read = 0, w5m = 0, w1h = 0, sidechain = false }) {
  return JSON.stringify({
    type: 'assistant',
    timestamp: new Date(t).toISOString(),
    cwd: '/home/me/proj',
    isSidechain: sidechain,
    message: {
      id,
      model,
      usage: {
        input_tokens: 3,
        output_tokens: 100,
        cache_read_input_tokens: read,
        cache_creation_input_tokens: w5m + w1h,
        cache_creation: { ephemeral_5m_input_tokens: w5m, ephemeral_1h_input_tokens: w1h },
      },
    },
  });
}

// Main session: warm turns, then a 2-hour break and a full 150k re-cache (1h TTL).
const MAIN = [
  line({ t: min(0), id: 'a', w1h: 140000 }),
  line({ t: min(1), id: 'b', read: 140000, w1h: 2000 }),
  line({ t: min(1), id: 'b', read: 140000, w1h: 2000 }), // duplicate streamed line
  line({ t: min(121), id: 'c', read: 0, w1h: 150000 }),
  '{"type":"user","message":{"content":"hi"}}',
  'not json',
].join('\n');

// Subagent: 5m TTL, waits 10 min on a slow tool, re-caches 60k.
const SUB = [
  line({ t: min(0), id: 's1', w5m: 50000, sidechain: true }),
  line({ t: min(10), id: 's2', w5m: 60000, sidechain: true }),
].join('\n');

test('parse dedupes streamed lines and skips junk', () => {
  const s = parseTranscript(MAIN, '/x/session.jsonl');
  assert.equal(s.calls.length, 3);
  assert.equal(s.kind, 'main');
  assert.equal(s.project, '/home/me/proj');
});

test('subagent streams are detected by path or sidechain flag', () => {
  assert.equal(parseTranscript(SUB, '/x/y.jsonl').kind, 'subagent');
  assert.equal(parseTranscript(MAIN, '/x/abc/subagents/agent-1.jsonl').kind, 'subagent');
});

test('idle tax = re-cache cost minus warm read cost', () => {
  const r = analyze([parseTranscript(MAIN, '/x/m.jsonl'), parseTranscript(SUB, '/x/s.jsonl')]);
  const p = priceFor('claude-opus-5-5');
  assert.equal(r.idle.events, 2);
  assert.equal(r.idle.byKind.main.events, 1);
  assert.equal(r.idle.byKind.subagent.events, 1);
  // Only what was already in each conversation: 142,003 of the 150,000 and 50,003 of the 60,000.
  const expected = 142003 * (p.write1h - p.read) + 50003 * (p.write5m - p.read);
  assert.ok(Math.abs(r.idle.tax - expected) < 1e-9, `${r.idle.tax} vs ${expected}`);
  assert.equal(r.idle.writeTokens, 192006);
});

test('policies: hindsight is the floor, hybrid beats doing nothing here', () => {
  const r = analyze([parseTranscript(MAIN, '/x/m.jsonl'), parseTranscript(SUB, '/x/s.jsonl')]);
  const by = Object.fromEntries(r.policies.map((p) => [p.key, p]));
  for (const k of ['actual', 'compact', 'keepwarm', 'hybrid'])
    assert.ok(by.oracle.cost <= by[k].cost + 1e-12, `oracle > ${k}`);
  assert.ok(by.hybrid.cost < by.actual.cost);
  assert.equal(by.actual.saved, 0);
});

test('small writes after a gap are not counted as cold returns', () => {
  const s = parseTranscript(
    [line({ t: min(0), id: 'a', w1h: 100000 }), line({ t: min(30), id: 'b', read: 100000, w1h: 500 })].join('\n'),
  );
  assert.equal(analyze([s]).idle.events, 0);
});

test('new content after a break is not idle tax, on Claude as on Codex', () => {
  // 100k in the conversation, then back after 2 hours with a 60k file: only the 100k was redone.
  const s = parseTranscript(
    [line({ t: min(0), id: 'a', w1h: 99997 }), line({ t: min(120), id: 'b', w1h: 160000 })].join('\n'),
  );
  const r = analyze([s]);
  const p = priceFor('claude-opus-5-5');
  assert.equal(r.idle.writeTokens, 100000);
  assert.ok(Math.abs(r.idle.tax - 100000 * (p.write1h - p.read)) < 1e-9);
  assert.equal(r.idle.buckets.reduce((a, b) => a + b.tokens, 0), 100000);
  assert.equal(r.projects[0].tokens, 100000);

  // A short conversation that comes back with a huge paste re-caches too little to count.
  const paste = parseTranscript(
    [line({ t: min(0), id: 'a', w1h: 5000 }), line({ t: min(120), id: 'b', w1h: 160000 })].join('\n'),
  );
  assert.equal(analyze([paste]).idle.events, 0);
});

test('every strategy still pays for the new content', () => {
  const s = parseTranscript(
    [line({ t: min(0), id: 'a', w1h: 99997 }), line({ t: min(120), id: 'b', w1h: 160000 })].join('\n'),
  );
  const r = analyze([s], { hybridCandidates: [240] });
  const p = priceFor('claude-opus-5-5');
  const fresh = 60000 * p.write1h;
  for (const x of r.policies) assert.ok(x.cost >= fresh - 1e-9, `${x.key} forgot the new content`);
  // Kept warm: two pings of the 100k that existed during the break, a cheap read of it, and the new content.
  const warm = 2 * 100000 * p.read + 100000 * p.read + fresh;
  assert.ok(Math.abs(r.policies.find((x) => x.key === 'keepwarm').cost - warm) < 1e-9);
});

test('prices match the published list, cache reads included', () => {
  const perM = (model, prompt) => {
    const p = priceFor(model, prompt);
    return [p.input, p.write5m, p.write1h, p.read, p.output].map((x) => Number((x * 1e6).toFixed(4)));
  };
  assert.deepEqual(perM('claude-fable-5-2'), [8, 10, 16, 0.2, 40]);
  assert.deepEqual(perM('claude-opus-5-6'), [4, 5, 8, 0.2, 20]);
  assert.deepEqual(perM('claude-opus-5'), [5, 6.25, 10, 0.5, 25]);
  assert.deepEqual(perM('claude-sonnet-5-6'), [2, 2.5, 4, 0.1, 10]);
  assert.deepEqual(perM('claude-sonnet-5-5'), [2, 2.5, 4, 0.1, 10]);
  assert.deepEqual(perM('claude-haiku-5-5', 100000), [0.1, 0.125, 0.2, 0.01, 0.5]);
  assert.deepEqual(perM('claude-haiku-5-5', 100001), [0.5, 0.625, 1, 0.05, 2.5]);
});

test('a new version never borrows an older price', () => {
  for (const m of ['claude-opus-5-7', 'claude-opus-6', 'claude-opus-9', 'claude-opus-4-1-turbo', 'claude-opus-5-6-v2', 'claude-opus-5-6-latest', 'someone/claude-opus-5-6', 'claude-fable-5-3', 'gpt-5.6-sol', '', undefined, 'constructor'])
    assert.equal(priceFor(m), null, String(m));
  for (const m of ['gpt-6.4-astra', 'gpt-6.3-astra-law', 'gpt-6.3-astra-v2', 'gpt-5.4-ultra', 'claude-opus-5-6', 'toString']) assert.equal(priceForOpenAI(m), null, m);
});

test('made-up dates and versions are not a known model', () => {
  for (const name of ['claude-opus-5-6-20269999', 'claude-opus-5-6@20260231', 'claude-opus-5-6-20260001', 'us.anthropic.claude-opus-4-6-v7', 'anthropic.claude-opus-4-6-v1:9']) assert.equal(priceFor(name), null, name);
  for (const name of ['gpt-6.3-astra-2026-99-99', 'gpt-6.3-astra-2026-02-31', 'gpt-6.3-astra-1999-01-01']) assert.equal(priceForOpenAI(name), null, name);
});

test('the same model is recognised under the names other tools give it', () => {
  for (const m of ['claude-opus-4-5', 'claude-opus-4-5-20251101', 'claude-opus-4-5@20251101', 'us.anthropic.claude-opus-4-5-20251101-v1:0', 'arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-opus-4-5-20251101-v1:0', 'anthropic.claude-opus-4-5', 'anthropic/claude-opus-4-5', 'claude-opus-4-5[1m]'])
    assert.equal(priceFor(m)?.model, 'claude-opus-4-5', m);
  assert.equal(priceFor('claude-opus-4-20250514').model, 'claude-opus-4');
  assert.equal(priceFor('claude-3-5-haiku-latest').model, 'claude-3-5-haiku');
  assert.equal(priceForOpenAI('gpt-5.4-2026-03-05').model, 'gpt-5.4');
});

test('calls on a model without a known price are left out and named', () => {
  const known = parseTranscript(MAIN, '/x/m.jsonl');
  const unknown = parseTranscript(
    [line({ t: min(0), id: 'n1', model: 'claude-opus-9', w1h: 100000 }), line({ t: min(200), id: 'n2', model: 'claude-opus-9', w1h: 100000 })].join('\n'),
    '/x/n.jsonl',
  );
  const alone = analyze([known]);
  const both = analyze([known, unknown]);
  assert.deepEqual(both.totals.unknownModels, ['claude-opus-9']);
  assert.equal(both.totals.unpricedCalls, 2);
  assert.equal(both.totals.calls, alone.totals.calls);
  assert.equal(both.totals.cacheSpend, alone.totals.cacheSpend);
  assert.deepEqual(both.idle, alone.idle);
  assert.deepEqual(both.policies, alone.policies);
  assert.equal(both.totals.streams, alone.totals.streams);

  // An unpriced call can't put a cost on the priced one after it.
  const switched = parseTranscript(
    [line({ t: min(0), id: 's1', model: 'claude-opus-9', w1h: 100000 }), line({ t: min(120), id: 's2', w1h: 100000 })].join('\n'),
  );
  assert.equal(analyze([switched]).idle.events, 0);

  const dir = mkdtempSync(join(tmpdir(), 'ww-'));
  mkdirSync(join(dir, 'p'));
  writeFileSync(join(dir, 'p', 'a.jsonl'), line({ t: min(0), id: 'n1', model: 'claude-opus-9', w1h: 100000 }));
  const bin = fileURLToPath(new URL('../bin/warm-window.js', import.meta.url));
  const text = execFileSync(process.execPath, [bin, 'scan', '--dir', dir], { env: { ...process.env, NO_COLOR: '1' } }).toString();
  assert.match(text, /Unknown price: claude-opus-9/);
  assert.match(text, /No calls it can price/);
  assert.doesNotMatch(text, /None of your long conversations went cold|NaN|Infinity/);
  const receipt = execFileSync(process.execPath, [bin, 'scan', '--dir', dir, '--receipt']).toString();
  assert.match(receipt, /no known price for claude-opus-9/);
});

test('a call on an unknown model hides neither the break around it nor the end of the session', () => {
  const at = (t, id, model, w1h, read = 0) => line({ t: min(t), id, model, w1h, read });
  const opus = 'claude-opus-5-6';
  // Break, one call on a model without a price, then back on Opus: its cache died during that break.
  const back = analyze([parseTranscript([at(0, 'a', opus, 100000), at(120, 'b', 'claude-opus-9', 100000), at(121, 'c', opus, 100000)].join('\n'))]);
  assert.equal(back.idle.events, 1);
  assert.equal(back.policies[0].cost, 100000 * priceFor(opus).write1h);
  // Two hours of steady work on the other model is not a break.
  const busy = Array.from({ length: 60 }, (_, i) => at(2 + i * 2, `x${i}`, 'claude-opus-9', 1000));
  assert.equal(analyze([parseTranscript([at(0, 'a', opus, 100000), ...busy, at(122, 'c', opus, 100000)].join('\n'))]).idle.events, 0);
  // A session that ends on the unknown model still costs something to compact.
  const other = parseTranscript(at(3000, 'z', opus, 1000), '/x/other.jsonl');
  const ended = analyze([parseTranscript([at(0, 'a', opus, 100000), at(1, 'b', 'claude-opus-9', 1000)].join('\n'), '/x/m.jsonl'), other]);
  assert.ok(ended.policies.find((x) => x.key === 'compact').endSpend > 0);
});

test('switching models after a break is not idle tax: the new model has its own cache', () => {
  const r = analyze([
    parseTranscript([line({ t: min(0), id: 'a', model: 'claude-opus-5-6', w1h: 80000 }), line({ t: min(120), id: 'b', model: 'claude-haiku-5-5', w1h: 80000 })].join('\n')),
  ]);
  assert.equal(r.idle.events, 0);
  assert.equal(r.gapsConsidered, 0);
});

test('a cache keeps ageing while you use another model', () => {
  const at = (t, id, model, use) => line({ t: min(t), id, model, ...use });
  const opus = 'claude-opus-5-6';
  // Silent for 35 minutes twice, but Opus itself was last used 70 minutes ago: a 1-hour cache would be gone too.
  const r = analyze([
    parseTranscript([at(0, 'a', opus, { w5m: 100000 }), at(35, 'b', 'claude-haiku-5-5', { w1h: 100000 }), at(70, 'c', opus, { w5m: 100000 })].join('\n')),
  ]);
  assert.equal(r.idle.events, 1);
  assert.equal(r.idle.buckets.find((b) => b.label === '15-60 min').events, 1);
  const p = priceFor(opus);
  const extra = 100000 * (p.write1h - p.write5m);
  assert.ok(Math.abs(r.policies.find((x) => x.key === 'ttl1h').saved + 2 * extra) < 1e-9);
});

test('what counts as a cold return does not change what a compaction costs', () => {
  const back = parseTranscript([line({ t: min(0), id: 'a', w1h: 100000 }), line({ t: min(120), id: 'b', w1h: 100000 })].join('\n'));
  const cost = (minWrite) => {
    const x = analyze([back], { minWrite }).policies.find((pl) => pl.key === 'compact');
    return x.cost - x.endSpend;
  };
  assert.equal(cost(120000), cost(20000));
});

test('a cache is as old as its own last call, even if the session went on with an unknown model', () => {
  const s = parseTranscript([line({ t: min(0), id: 'a', w1h: 100000 }), line({ t: min(70), id: 'b', model: 'claude-opus-9', w1h: 1000 })].join('\n'), '/x/m.jsonl');
  const other = parseTranscript(line({ t: min(75), id: 'z', w1h: 1000 }), '/x/other.jsonl');
  assert.ok(analyze([s, other]).policies.find((x) => x.key === 'compact').endSpend > 0);
});

test('the last ping keeps a cache warm for one more lifetime', () => {
  const back = (t) => parseTranscript([line({ t: min(0), id: 'a', w1h: 100000 }), line({ t: min(t), id: 'b', w1h: 100000 })].join('\n'));
  const keep = (t) => analyze([back(t)], { hybridCandidates: [60] }).policies.find((x) => x.key === 'keepwarm');
  assert.ok(keep(114).saved > 0); // pinged at 55 minutes, so warm until 115
  assert.ok(keep(116).saved < 0);
});

test('a compacted return is priced as the short prompt it became', () => {
  const haiku = 'claude-haiku-5-5';
  // 95k before the break and about 10k new on return: over the 100k step. Compacted it is 47k, under it.
  const r = analyze([parseTranscript([line({ t: min(0), id: 'a', model: haiku, w1h: 95000 }), line({ t: min(120), id: 'b', model: haiku, w1h: 105000 })].join('\n'))]);
  const low = priceFor(haiku, 47000);
  const before = 95003; // with its 3 uncached tokens
  const compact = r.policies.find((x) => x.key === 'compact');
  const expected = before * low.read + 10000 * low.output + (37000 + 105000 - before) * low.write1h;
  assert.ok(Math.abs(compact.cost - compact.endSpend - expected) < 1e-9, `${compact.cost - compact.endSpend} vs ${expected}`);
});

test('CLI scan works end to end on a folder', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ww-'));
  mkdirSync(join(dir, 'proj', 'sess', 'subagents'), { recursive: true });
  writeFileSync(join(dir, 'proj', 'sess.jsonl'), MAIN);
  writeFileSync(join(dir, 'proj', 'sess', 'subagents', 'agent-1.jsonl'), SUB);
  const bin = fileURLToPath(new URL('../bin/warm-window.js', import.meta.url));
  const json = JSON.parse(execFileSync(process.execPath, [bin, 'scan', '--dir', dir, '--json']).toString());
  assert.equal(json.idle.events, 2);
  const text = execFileSync(process.execPath, [bin, 'scan', '--dir', dir], { env: { ...process.env, NO_COLOR: '1' } }).toString();
  assert.match(text, /Idle tax/);
  const receipt = execFileSync(process.execPath, [bin, 'scan', '--dir', dir, '--receipt']).toString();
  assert.ok(receipt.includes('npx github:Shoberman2/warm-window scan'));
  const help = execFileSync(process.execPath, [bin, '--help'], { encoding: 'utf8' });
  assert.ok(help.includes('npx github:Shoberman2/warm-window record'));
  assert.doesNotMatch(help, /npx warm-window/);
  const { streams } = loadStreams(dir);
  assert.equal(streams.length, 2);
});

test('no cold returns: report says so instead of pitching a $0 fix', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ww-'));
  mkdirSync(join(dir, 'p'));
  writeFileSync(
    join(dir, 'p', 'a.jsonl'),
    [line({ t: min(0), id: 'a', w1h: 30000 }), line({ t: min(1), id: 'b', read: 30000, w1h: 100 })].join('\n'),
  );
  const bin = fileURLToPath(new URL('../bin/warm-window.js', import.meta.url));
  const text = execFileSync(process.execPath, [bin, 'scan', '--dir', dir], { env: { ...process.env, NO_COLOR: '1' } }).toString();
  assert.match(text, /No idle tax found/);
  assert.doesNotMatch(text, /WHAT EACH FIX/);
});

test('a big write on top of a healthy cache read is not a cold return', () => {
  const s = parseTranscript(
    [line({ t: min(0), id: 'a', w1h: 100000 }), line({ t: min(10), id: 'b', read: 100000, w1h: 30000 })].join('\n'),
  );
  assert.equal(analyze([s]).idle.events, 0);
});

test('force-1h does not double-charge cold returns', () => {
  const s = parseTranscript(
    [line({ t: min(0), id: 'a', w5m: 100000 }), line({ t: min(10), id: 'b', w5m: 100000 })].join('\n'),
  );
  const ttl = analyze([s]).policies.find((x) => x.key === 'ttl1h');
  const p = priceFor('claude-opus-5-5');
  // First write pays the 1h premium; the return is a warm read under a 1h cache.
  const expected = 100000 * p.read + 100000 * (p.write1h - p.write5m);
  assert.ok(Math.abs(ttl.cost - expected) < 1e-9, `${ttl.cost} vs ${expected}`);
});

test('compaction cost includes re-caching the system prompt', () => {
  const s = parseTranscript(
    [line({ t: min(0), id: 'a', w1h: 100000 }), line({ t: min(120), id: 'b', w1h: 100000 })].join('\n'),
  );
  const compact = analyze([s]).policies.find((x) => x.key === 'compact');
  const p = priceFor('claude-opus-5-5');
  const expected = 100003 * p.read + 10000 * p.output + 37000 * p.write1h;
  assert.ok(Math.abs(compact.cost - expected) < 1e-9, `${compact.cost} vs ${expected}`);
});

test('reading a file in chunks matches parsing the text', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ww-'));
  const f = join(dir, 'a.jsonl');
  // A huge line straddles the read chunks, and the last line has no newline.
  const huge = JSON.stringify({ type: 'user', message: { content: 'x'.repeat(3 << 20) } });
  const text = [line({ t: min(0), id: 'a', w1h: 1000 }), huge, line({ t: min(1), id: 'b', read: 1000 })].join('\n');
  writeFileSync(f, text);
  assert.deepEqual(parseFile(f), parseTranscript(text, f));
  assert.equal(parseFile(f).calls.length, 2);
});

test('saved results are reused until the log changes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ww-'));
  const f = join(dir, 'a.jsonl');
  writeFileSync(f, line({ t: min(0), id: 'a', w1h: 1000 }));
  assert.equal(loadStreams(dir).streams[0].calls.length, 1);
  assert.ok(existsSync(cachePath()));

  // Same size and time: served from the cache, proving the file wasn't re-read.
  const stamp = new Date(T0);
  utimesSync(f, stamp, stamp);
  loadStreams(dir);
  writeFileSync(f, line({ t: min(0), id: 'z', w1h: 1000 }).replace(/1000/g, '2000'));
  utimesSync(f, stamp, stamp);
  assert.equal(loadStreams(dir).streams[0].calls[0].write, 1000);
  assert.equal(loadStreams(dir, { useCache: false }).streams[0].calls[0].write, 2000);

  // A real change is picked up.
  writeFileSync(f, line({ t: min(0), id: 'y', w1h: 3000 }));
  assert.equal(loadStreams(dir).streams[0].calls[0].write, 3000);
});

test('policies pay for sessions that never come back', () => {
  const ended = parseTranscript(line({ t: min(0), id: 'e', w1h: 100000 }), '/x/ended.jsonl');
  const later = parseTranscript(line({ t: min(600), id: 'l', w1h: 1000 }), '/x/later.jsonl');
  const r = analyze([ended, later], { hybridCandidates: [120] });
  const p = priceFor('claude-opus-5-5');
  const ctx = 100003;
  const hybrid = r.policies.find((x) => x.key === 'hybrid');
  assert.equal(hybrid.pings, 2); // 120 min at one ping per 55
  assert.equal(hybrid.compactions, 1);
  assert.ok(Math.abs(hybrid.cost - (2 * ctx * p.read + ctx * p.read + 10000 * p.output)) < 1e-9);
  assert.equal(r.policies.find((x) => x.key === 'oracle').cost, 0); // hindsight wouldn't spend anything
});

test('finished subagents are not kept warm', () => {
  const sub = parseTranscript(line({ t: min(0), id: 's', w5m: 100000, sidechain: true }), '/x/s.jsonl');
  const later = parseTranscript(line({ t: min(600), id: 'l', w1h: 1000 }), '/x/later.jsonl');
  assert.equal(analyze([sub, later]).policies.find((x) => x.key === 'hybrid').pings, 0);
});

test('compact and keep-warm leave subagents alone, a longer TTL does not', () => {
  const r = analyze([parseTranscript(SUB, '/x/s.jsonl')]);
  const by = Object.fromEntries(r.policies.map((p) => [p.key, p]));
  for (const k of ['compact', 'keepwarm', 'hybrid']) assert.equal(by[k].saved, 0);
  assert.ok(by.ttl1h.saved > 0); // a 10-minute wait survives a 1-hour cache
  assert.ok(by.oracle.saved >= by.ttl1h.saved - 1e-12); // so hindsight would have picked it too
});

test('hindsight is never beaten, and no total is ever NaN, over many made-up histories', () => {
  let seed = 7;
  const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const pick = (xs) => xs[Math.floor(next() * xs.length)];
  const models = ['claude-opus-5-6', 'claude-haiku-5-5', 'claude-sonnet-5-6', 'claude-opus-9'];
  for (let round = 0; round < 1500; round++) {
    const streams = Array.from({ length: 1 + Math.floor(next() * 3) }, (_, k) => {
      let t = min(next() * 600);
      let ctx = 0;
      const calls = Array.from({ length: 1 + Math.floor(next() * 6) }, () => {
        t += pick([1, 4.2, 10, 18, 50, 70, 114, 300, 2000]) * 60000;
        const read = pick([0, 0, ctx, Math.floor(ctx / 3)]);
        const w1h = pick([0, 0, 30000, 120000]);
        const w5m = pick([0, 5000, 60000, 150000]);
        ctx = read + w1h + w5m + 3;
        return { t, model: pick(models), read, w1h, w5m, write: w1h + w5m, input: 3, output: 100, sidechain: false };
      });
      return { file: `/x/${k}`, project: '/p', kind: pick(['main', 'subagent']), calls };
    });
    const r = analyze(streams, { minWrite: pick([0, 2000, 20000]) });
    const oracle = r.policies.find((x) => x.key === 'oracle').cost;
    for (const x of r.policies) {
      assert.ok(Number.isFinite(x.cost), `${x.key} is ${x.cost}`);
      assert.ok(oracle <= x.cost + 1e-9, `round ${round}: hindsight ${oracle} costs more than ${x.key} ${x.cost}`);
    }
    assert.ok(Number.isFinite(r.idle.tax) && r.idle.tax >= 0);
  }
});

test('with mixed cache lengths, the old conversation is the 1-hour part', () => {
  const s = parseTranscript(
    [line({ t: min(0), id: 'a', w1h: 99997 }), line({ t: min(120), id: 'b', w1h: 100000, w5m: 60000 })].join('\n'),
  );
  const p = priceFor('claude-opus-5-5');
  assert.ok(Math.abs(analyze([s]).idle.tax - 100000 * (p.write1h - p.read)) < 1e-9);
});

// ---- Codex

const meta = (extra = {}) => JSON.stringify({ timestamp: new Date(min(0)).toISOString(), type: 'session_meta', payload: { cwd: '/home/me/app', source: 'vscode', ...extra } });
const ctx = (model) => JSON.stringify({ timestamp: new Date(min(0)).toISOString(), type: 'turn_context', payload: { model } });
const rec = (m, id, input, cached, output = 100, write = 0) =>
  JSON.stringify({
    timestamp: new Date(min(m)).toISOString(),
    type: 'token_usage_record',
    payload: { response_id: id, usage: { input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: write, output_tokens: output } },
  });
const count = (m, input, cached, total) =>
  JSON.stringify({
    timestamp: new Date(min(m)).toISOString(),
    type: 'event_msg',
    payload: { type: 'token_count', info: { total_token_usage: { total_tokens: total }, last_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: 10 } } },
  });
const codexLines = (...rows) => parseCodexLines(rows, '/x/rollout.jsonl');

test('codex: a collapsed cache is a cold return, priced on redone tokens only', () => {
  // 100k warm, then back after 40 min: 21k cached, 130k input, so 30k of it is new content.
  const s = codexLines(meta(), ctx('gpt-6-astra'), rec(0, 'a', 100000, 90000), rec(40, 'b', 130000, 21000));
  const r = analyzeCodex([s]);
  const p = priceForOpenAI('gpt-6-astra');
  assert.equal(r.idle.events, 1);
  assert.equal(r.idle.tokens, 79000); // 100k already there, minus the 21k still cached
  assert.ok(Math.abs(r.idle.tax - 79000 * (p.input - p.read)) < 1e-9);
  assert.equal(r.projects[0].project, '/home/me/app');
});

test('codex: a warm return after a gap is not a cold return', () => {
  const s = codexLines(meta(), ctx('gpt-6-astra'), rec(0, 'a', 100000, 90000), rec(30, 'b', 150000, 99000));
  assert.equal(analyzeCodex([s]).idle.events, 0);
});

test('codex: spend counts cached and uncached input at their own rates', () => {
  const s = codexLines(ctx('gpt-6.1-sol'), rec(0, 'a', 1000, 600, 50));
  const p = priceForOpenAI('gpt-6.1-sol');
  assert.ok(Math.abs(analyzeCodex([s]).totals.spend - (400 * p.input + 600 * p.read + 50 * p.output)) < 1e-12);
});

test('codex: repeated records and token_count fallback', () => {
  assert.equal(codexLines(ctx('gpt-6-luna'), rec(0, 'a', 10, 0), rec(1, 'a', 10, 0)).calls.length, 1);
  const old = codexLines(ctx('gpt-6-luna'), count(0, 10, 0, 20), count(0, 10, 0, 20), count(1, 30, 10, 60));
  assert.equal(old.calls.length, 2);
  // When a file has both, the record wins so nothing is counted twice.
  assert.equal(codexLines(ctx('gpt-6-luna'), count(0, 10, 0, 20), rec(0, 'a', 10, 0)).calls.length, 1);
});

test('codex: subagent threads are detected', () => {
  assert.equal(codexLines(meta({ source: { subagent: { other: 'guardian' } } })).kind, 'subagent');
  assert.equal(codexLines(meta({ parent_thread_id: 'x' })).kind, 'subagent');
  assert.equal(codexLines(meta()).kind, 'main');
});

test('codex: unknown models are reported, never guessed', () => {
  assert.equal(priceForOpenAI('llama-99'), null);
  assert.equal(priceForOpenAI('gpt-5.4-mini').model, 'gpt-5.4-mini');
  assert.equal(priceForOpenAI('gpt-5.1-codex').model, 'gpt-5.1-codex');
  assert.equal(priceForOpenAI('gpt-5.1-codex-mini').input * 1e6, 0.25); // not the full-size price
  const r = analyzeCodex([codexLines(ctx('llama-99'), rec(0, 'a', 100, 0))]);
  assert.deepEqual(r.totals.unknownModels, ['llama-99']);
  assert.equal(r.totals.calls, 0);
  assert.equal(r.totals.hitRate, 0);
  // An unpriced call can't put a cost on the priced one after it.
  const switched = codexLines(ctx('llama-99'), rec(0, 'a', 100000, 90000), ctx('gpt-6-astra'), rec(40, 'b', 100000, 0));
  assert.equal(analyzeCodex([switched]).idle.events, 0);
  assert.equal(r.totals.spend, 0);
});

test('codex: an unknown model in between hides no break, and a switch is not one', () => {
  const call = (t, model, input, read) => ({ t: min(t), model, input, read, uncached: input - read, write: 0, output: 10 });
  const run = (...calls) => analyzeCodex([{ kind: 'main', project: '/p', calls }]).idle.events;
  assert.equal(run(call(0, 'gpt-5.4', 90000, 0), call(120, 'llama-99', 90000, 0), call(121, 'gpt-5.4', 90000, 0)), 1);
  assert.equal(run(call(0, 'gpt-5.4', 90000, 0), call(120, 'gpt-5.5', 90000, 0)), 0);
});

test('codex: the file reader skips message text and handles huge lines', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ww-'));
  const f = join(dir, 'rollout.jsonl');
  const noise = JSON.stringify({ type: 'response_item', payload: { text: 'x'.repeat(3 << 20) } });
  writeFileSync(f, [meta(), noise, ctx('gpt-6-astra'), rec(0, 'a', 10, 0), noise, rec(1, 'b', 20, 10)].join('\n'));
  const s = parseCodexFile(f);
  assert.equal(s.calls.length, 2);
  assert.equal(s.project, '/home/me/app');
});

test('CLI: --agent picks the report, and --dir alone stays on Claude', () => {
  const codexDir = mkdtempSync(join(tmpdir(), 'ww-'));
  writeFileSync(join(codexDir, 'rollout.jsonl'), [meta(), ctx('gpt-6-astra'), rec(0, 'a', 100000, 90000), rec(40, 'b', 130000, 21000)].join('\n'));
  const claudeDir = mkdtempSync(join(tmpdir(), 'ww-'));
  writeFileSync(join(claudeDir, 'sess.jsonl'), MAIN);
  const bin = fileURLToPath(new URL('../bin/warm-window.js', import.meta.url));
  const run = (...a) => execFileSync(process.execPath, [bin, 'scan', ...a], { env: { ...process.env, NO_COLOR: '1' } }).toString();

  const only = run('--agent', 'codex', '--codex-dir', codexDir);
  assert.match(only, /your Codex idle tax/);
  assert.doesNotMatch(only, /WHAT EACH FIX/);
  assert.equal(JSON.parse(run('--codex-dir', codexDir, '--json')).codex.idle.events, 1);
  assert.doesNotMatch(run('--dir', claudeDir), /Codex/);

  const both = run('--dir', claudeDir, '--codex-dir', codexDir);
  assert.match(both, /Claude Code idle tax/);
  assert.match(both, /your Codex idle tax/);
  assert.match(run('--dir', claudeDir, '--codex-dir', codexDir, '--receipt'), /My Codex idle tax/);
  assert.throws(() => execFileSync(process.execPath, [bin, 'scan', '--agent', 'gemini'], { stdio: 'pipe' }));
});
