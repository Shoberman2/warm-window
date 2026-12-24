// List prices in USD per million tokens (Anthropic first-party API).
// Source: https://platform.claude.com/docs/en/about-claude/pricing, checked 2026-12-24.
// `read` is the cache-read price. Cache writes are a multiple of `input`:
// 1.25x for the 5-minute TTL and 2x for the 1-hour TTL.
// Every model is listed by its exact name. A new version often has a new price, so an
// unlisted one is reported as unknown instead of borrowing a neighbour's.

export const WRITE_5M_MULT = 1.25;
export const WRITE_1H_MULT = 2.0;

const PRICES = {
  'claude-fable-5-2': { input: 8, output: 40, read: 0.2 },
  'claude-mythos-5-2': { input: 8, output: 40, read: 0.2 },
  'claude-fable-5-1': { input: 10, output: 50, read: 0.25 },
  'claude-mythos-5-1': { input: 10, output: 50, read: 0.25 },
  'claude-fable-5': { input: 10, output: 50, read: 1.0 },
  'claude-mythos-5': { input: 10, output: 50, read: 1.0 },
  'claude-opus-5-6': { input: 4, output: 20, read: 0.2 },
  'claude-opus-5-5': { input: 4, output: 20, read: 0.2 },
  'claude-opus-5': { input: 5, output: 25, read: 0.5 },
  'claude-opus-4-8': { input: 5, output: 25, read: 0.5 },
  'claude-opus-4-7': { input: 5, output: 25, read: 0.5 },
  'claude-opus-4-6': { input: 5, output: 25, read: 0.5 },
  'claude-opus-4-5': { input: 5, output: 25, read: 0.5 },
  'claude-opus-4-1': { input: 15, output: 75, read: 1.5 },
  'claude-opus-4': { input: 15, output: 75, read: 1.5 },
  'claude-sonnet-5-6': { input: 2, output: 10, read: 0.1 },
  'claude-sonnet-5-5': { input: 2, output: 10, read: 0.1 },
  'claude-sonnet-5': { input: 2, output: 10, read: 0.2 },
  'claude-sonnet-4-6': { input: 3, output: 15, read: 0.3 },
  'claude-sonnet-4-5': { input: 3, output: 15, read: 0.3 },
  'claude-sonnet-4': { input: 3, output: 15, read: 0.3 },
  // Haiku 5.5 costs five times as much once the prompt passes 100,000 tokens.
  'claude-haiku-5-5': { input: 0.1, output: 0.5, read: 0.01, longOver: 100000, long: { input: 0.5, output: 2.5, read: 0.05 } },
  'claude-haiku-4-5': { input: 1, output: 5, read: 0.1 },
  'claude-3-5-haiku': { input: 0.8, output: 4, read: 0.08 },
};

// Anthropic's own second names for the same models.
const CLAUDE_ALIASES = { 'claude-opus-4-0': 'claude-opus-4', 'claude-sonnet-4-0': 'claude-sonnet-4' };

// The only extra wording that is removed, one known format at a time. Anything else makes it an unknown model.
const BEDROCK = /^(?:arn:aws[a-z-]*:bedrock:.*\/)?(?:[a-z]+(?:-[a-z]+)*\.)?anthropic\.(claude-[a-z0-9-]+?)(?:-v1(?::0)?)?$/;

const DATE_CLAUDE = /[-@](20\d{2})(\d{2})(\d{2})$/; // "-20251101", or "@20251101" on Google Cloud
const DATE_OPENAI = /-(20\d{2})-(\d{2})-(\d{2})$/; // "-2026-01-31"

/** Drops the match if it is a day that exists. "20260231" stays, so that name is unknown. */
const realDate = (match, y, m, d) => (new Date(Date.UTC(y, m - 1, d)).toISOString().startsWith(`${y}-${m}-${d}`) ? '' : match);

/** The plain model name, without the date, cloud or context-size wording different tools add. */
function plainName(model) {
  return String(model || '')
    .toLowerCase()
    .trim()
    .replace(/\[1m\]$/, '') // Claude Code's long-context setting
    .replace(BEDROCK, '$1') // "us.anthropic.claude-...-v1:0"
    .replace(/^(?:anthropic\/(?=claude-)|openai\/(?=gpt-))/, '') // gateways
    .replace(/^(claude-3-5-haiku)-latest$/, '$1')
    .replace(DATE_CLAUDE, realDate)
    .replace(DATE_OPENAI, realDate);
}

/**
 * Per-token prices for a Claude model, or null if we don't know it. We never guess a price.
 * `promptTokens` is the whole prompt (cached or not), for models that charge more for long ones.
 */
export function priceFor(model, promptTokens = 0) {
  const id = plainName(model);
  const name = CLAUDE_ALIASES[id] || id;
  if (!Object.hasOwn(PRICES, name)) return null;
  const row = PRICES[name];
  const p = row.long && promptTokens > row.longOver ? row.long : row;
  const M = 1e6;
  return {
    model: name,
    input: p.input / M,
    output: p.output / M,
    read: p.read / M,
    write5m: (p.input * WRITE_5M_MULT) / M,
    write1h: (p.input * WRITE_1H_MULT) / M,
  };
}

// OpenAI list prices per 1M tokens: [input, cached read, 30-minute cache write, output].
// Standard tier, short context. No write price = no separate write charge on that model.
// Source: developers.openai.com/api/docs/pricing and each model's own page, checked 2026-12-24.
const OPENAI = {
  'gpt-6.3-astra': [8, 0.4, 10, 40],
  'gpt-6.2-astra': [8, 0.4, 10, 40],
  'gpt-6-astra': [10, 1, 12.5, 50],
  'gpt-6.2-sol': [2, 0.1, 2.5, 10],
  'gpt-6.1-sol': [2, 0.1, 2.5, 10],
  'gpt-6-sol': [2, 0.2, 2.5, 10],
  'gpt-6.1-terra': [1, 0.05, 1.25, 5],
  'gpt-6-luna': [0.1, 0.01, 0.125, 0.5],
  'gpt-5.6-sol': [5, 0.5, 6.25, 30],
  'gpt-5.6-terra': [2, 0.2, 2.5, 12],
  'gpt-5.6-luna': [0.2, 0.02, 0.25, 1.2],
  'gpt-5.5': [5, 0.5, 5, 30],
  'gpt-5.5-pro': [30, 30, 30, 180],
  'gpt-5.4': [2.5, 0.25, 2.5, 15],
  'gpt-5.4-pro': [30, 30, 30, 180],
  'gpt-5.4-mini': [0.75, 0.075, 0.75, 4.5],
  'gpt-5.4-nano': [0.2, 0.02, 0.2, 1.25],
  'gpt-5.3-codex': [1.75, 0.175, 1.75, 14],
  'gpt-5.2': [1.75, 0.175, 1.75, 14],
  'gpt-5.2-codex': [1.75, 0.175, 1.75, 14],
  'gpt-5.2-pro': [21, 21, 21, 168],
  'gpt-5.1': [1.25, 0.125, 1.25, 10],
  'gpt-5.1-codex': [1.25, 0.125, 1.25, 10],
  'gpt-5.1-codex-max': [1.25, 0.125, 1.25, 10],
  'gpt-5.1-codex-mini': [0.25, 0.025, 0.25, 2],
  'gpt-5': [1.25, 0.125, 1.25, 10],
  'gpt-5-codex': [1.25, 0.125, 1.25, 10],
  'gpt-5-mini': [0.25, 0.025, 0.25, 2],
  'gpt-5-nano': [0.05, 0.005, 0.05, 0.4],
  'gpt-5-pro': [15, 15, 15, 120],
};

/** Per-token prices for an OpenAI model, or null if we don't know it. We never guess a price. */
export function priceForOpenAI(model) {
  const name = plainName(model);
  if (!Object.hasOwn(OPENAI, name)) return null;
  const [input, read, write, output] = OPENAI[name].map((x) => x / 1e6);
  return { model: name, input, read, write, output };
}
