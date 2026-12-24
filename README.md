# warm-window

**Find out what it costs when any AI model "forgets" a long conversation during a break. It works across models and tools, not just Claude Code: OpenAI, Claude, DeepSeek, Qwen, Llama and more, hosted or running on your own computer.**

```
npx github:Shoberman2/warm-window scan
```

`warm-window` is a free, open-source command-line tool. It shows you your **idle tax**: the extra money, plan usage or waiting time spent re-loading long conversations after they sat idle.

| What you use | How it works | What you get |
|---|---|---|
| **Claude Code** | Reads its logs automatically | Idle tax, plus simulated fixes on your real history |
| **OpenAI Codex** | Reads its logs automatically | Idle tax |
| **Any other model or tool** | [Run the recorder](#any-other-model) in front of any server with an OpenAI, Anthropic or Ollama style API | Idle tax in dollars for hosted models, or waiting time for local ones |

The recorder covers open models such as Qwen, Llama, DeepSeek, Kimi, GLM and Mistral, through llama.cpp, Ollama, vLLM, OpenRouter and most other servers.

- **Private:** the analysis runs entirely on your machine. It keeps only token counts and timing, never your messages or code. The recorder forwards your calls to the server you choose and nowhere else. warm-window saves those numbers and project folder paths in `~/.cache/warm-window` so repeat scans are instant (`--no-cache` skips this).
- **Scan speed** — About 2 seconds for 4 GB of logs and under 0.1 seconds on repeat scans. These timings exclude fetching and starting the CLI through npx.
- **Requirements** — Node.js 18 or newer. The GitHub command above also needs npm, Git on PATH and network access. The analyzer has no runtime dependencies and requires no account or API key.

For offline use, [get a local checkout](#contributing) and run `node bin/warm-window.js scan` from its root. Help and receipts show the GitHub command. Substitute `node bin/warm-window.js` for `npx github:Shoberman2/warm-window` when working offline.

---

## What it is

Every long AI conversation has a **context**: everything said so far, plus files read, tool output and instructions. A long coding session can hold 100,000–400,000 tokens of context, and with most models the **whole context is sent again on every single turn.**

To make that affordable, models use **prompt caching**. The already-processed conversation is kept in memory, so re-reading it is far cheaper and faster (a **cache hit**). On Claude, for example, it costs only 2.5–10% of the normal price. A model on your own computer does the same thing to avoid reprocessing everything.

But the cache doesn't last. How long it survives depends on the model and server: 5 minutes to 1 hour on Claude, around 30 minutes on recent OpenAI models, and on your own computer until the model is unloaded or the cache is replaced. When it's gone, the whole conversation has to be processed again. That is a **cache miss**, and on a 200k-token session one miss can cost as much as dozens of warm turns. On Claude you also pay a *premium* write price, 1.25x–2x the normal input price.

`warm-window` measures how often that happens to you, what it costs, and which strategy would have cost the least.

## Why you need it

**Your dashboard says everything is fine.** A typical heavy user sees a 95–98% cache hit rate and assumes caching is working. But hit rate counts tokens, not money. The few misses are the most expensive moments in your bill, and no existing tool reports them separately.

Here's a real example from the author's own Claude Code logs (August 3 to November 6, 2026, measured again on December 24 with corrected prices). The same problem showed up on Codex, at $205 or 22.7% of estimated spend.

| | |
|---|---|
| Cache hit rate | **97.9%**, looks perfect |
| Times a long conversation went cold and was re-cached | **339** |
| Cost of those re-caches above a warm cache (the idle tax) | **$422, 14.4% of all cache spend** |
| Share of all cache writes that were just re-caching after a gap | **35.3%** |

On Claude Code it happened in two ways, and both surprised us:

1. **You take a break.** Lunch, a meeting, overnight. The 1-hour cache dies and the next message re-caches everything.
2. **A subagent waits.** Subagents use the 5-minute cache by default. If one waits more than 5 minutes on a slow build or test run, its whole conversation is re-cached. In the data above, this was **46% of the idle tax**, and invisible from the main session.

**The obvious fix may not help.** The 1-hour cache is the only setting that reaches subagents, but every subagent write then costs 2x instead of 1.25x, including the many that never wait. On the history above it **cost $13 more** overall, and it lost $40 in the last 30 days of it. Choosing projects to turn it on for didn't help either: that didn't hold up on later data. You can't tell which fix is right without replaying your own pattern of breaks, and that's what this tool does.

**Nothing else does this.** Provider dashboards show hit rate and spend. Observability tools (Langfuse, Helicone and others) show per-request cost. Claude Code's compaction triggers on how *full* the context is, never on *how long you've been gone*. No tool connects "you stepped away" to "you paid to re-cache", and none tests a fix against your own history before you commit to it.

## How it works

The idea is the same for every model: find the long gaps, see what had to be reprocessed afterwards, and work out what that cost. Here is the full version for Claude Code, which also replays possible fixes. [Codex](#codex) and [other models](#any-other-model) use the same kind of measurement without the fix simulations.

```
~/.claude/projects/**/*.jsonl   →   find every gap   →   price it   →   replay 5 strategies
 (logs Claude Code already keeps)    (per session &       (real model        (on the same gaps)
                                      per subagent)        prices)
```

1. **Read your logs.** Claude Code saves each session and each subagent as a `.jsonl` file under `~/.claude/projects`. Every model reply in them records token usage: how much was read from cache, how much was written, and whether the write used the 5-minute or 1-hour cache. `warm-window` reads only those numbers and timestamps.
2. **Find the cold returns.** Each session and subagent has its own cache, so they're analyzed separately. A **cold return** is a pause longer than 5 minutes, followed by at least 20k tokens of the conversation written to the cache again, where cache reads fell below half of the previous context. Only tokens that were already in the conversation count. New content on that turn, such as a file you paste in, would cost the same either way. Coming back on a different model doesn't count, because each model has its own cache and would have started cold anyway.
3. **Price them.** Each re-cache is priced at that exact model's list price, with 5-minute or 1-hour write rates. A model it has no price for is named in the report and left out of the totals, never priced as a similar one. The **idle tax** is what you paid minus what the same tokens would have cost as a cheap cache read if the cache had still been warm.
4. **Replay the fixes.** Every gap in your history is re-run under each strategy below, and the costs are compared side by side.

### The strategies it compares

| Strategy | What it does | Trade-off |
|---|---|---|
| **What you did** | Your actual history | The baseline |
| **Force 1-hour cache** | Run Claude Code with `ENABLE_PROMPT_CACHING_1H=1` so subagents use the 1-hour cache too (main sessions already do on the setups tested) | Every subagent write costs 2x instead of 1.25x, even when it never waits. |
| **Compact before expiry** | Summarize the conversation just before the cache expires, then continue from the short summary. Main sessions only. | Costs a model call, and the system prompt must be re-cached on return. Summaries can lose detail such as exact file paths and IDs. |
| **Keep warm** | Send a tiny request that generates nothing (`max_tokens: 0`) just before expiry, up to a limit. Main sessions only. | Costs a ping per hour, including on sessions you never return to. May count against plan limits. |
| **Warm Window** (keep warm, then compact) | Keep the cache warm through short breaks; if you're gone longer than *K* minutes, compact while it's still warm. *K* is tuned on your own history. | The strategy this project wants to automate |
| **Best possible** | The cheapest choice for each gap, and the best cache length for each conversation, picked with hindsight | A floor no real policy can reach; shows how much is left on the table |

## Example output

```
  THE RECEIPT
  Cache hit rate          97.9% (looks great, hides the expensive moments)
  Cache spend (est.)      $2933 = $1672 reads + $1260 writes
  Cold returns            339 times a conversation resumed after its cache expired (~178k tokens re-cached each)
    you took a break       171 · $226 idle tax
    a subagent waited      168 · $196 idle tax (slow tool, 5-min cache)
  Re-cached after gaps    60.2M tokens = 35.3% of all cache writes
  Idle tax                $422 = 14.4% of cache spend, extra paid vs. a warm cache

  HOW LONG THE GAPS WERE  (you / subagent)
  5-15 min    ████████████████████████    0 / 149  · $176
  15-60 min   ███░░░░░░░░░░░░░░░░░░░░░    1 / 16   · $22.80
  1-4 h       █████████████░░░░░░░░░░░   77 / 1    · $92.34
  4-24 h      ███████████░░░░░░░░░░░░░   66 / 1    · $90.58
  > 1 day     █████░░░░░░░░░░░░░░░░░░░   27 / 1    · $52.65

  WHAT EACH FIX WOULD HAVE COST  (same 1104 gaps, cache cost around them)
  What you did                                                         $453  baseline
  Force 1-hour cache everywhere (ENABLE_PROMPT_CACHING_1H)             $466  costs $12.71 more
  Compact right before the cache expires                               $399  saves $54.22 (12.0%)
  Keep warm up to 120 min, then let it expire                          $414  saves $38.47 (8.5%)
  Keep warm up to 120 min, then compact (Warm Window)                  $384  saves $68.87 (15.2%)
  Best possible (hindsight, not achievable)                            $149  saves $304 (67.1%)
```

The full report also lists which projects the idle tax came from (folder names only), what you can do about it today, and a one-line receipt you can share.

**How to read it:** in this history, most subagent misses were 5–15 minute waits, and most of the user's own misses were 1–24 hour breaks. Nothing outside a running subagent can ping or compact it, so those strategies only count main sessions, and they also pay for sessions you never came back to. Warm Window would have saved about 15%. With *K* tuned only on the earlier logs and scored on the unseen last 30 days, it saved 10%. That's a real but modest saving, not a way to erase the idle tax.

## Does it work for real?

The numbers above are simulations, so we also ran a live test: the same coding task in three separate Claude Code sessions (Sonnet, about 118k tokens of context), each left idle for over an hour, then given the same follow-up.

| Approach | Cost of the gap + follow-up | Saved | Tests passing | Memory check |
|---|---|---|---|---|
| Do nothing | $0.54 | – | 9/9 | 4/4 |
| Compact before leaving | $0.41 | $0.13 (23%) | 9/9 | 4/4 |
| Keep warm with one ping | $0.13 | $0.41 (75%) | 9/9 | 4/4 |

This is one run per approach, by hand, at API list prices, so treat it as an example rather than a rate. This gap was also an ideal one for keep-warm: you came back. Across real history you sometimes don't, which is why the simulated savings above are lower. The automatic version doesn't exist yet.

### Subagents

A second live test had a subagent read about 90k tokens, then wait 6 minutes on a slow command:

| Setup | Cache after the wait | Whole run |
|---|---|---|
| Default | Cold, 80k tokens re-cached | $0.55 |
| `promptCacheTtl: "1h"` in settings | Cold, 80k tokens re-cached | $0.55 |
| `ENABLE_PROMPT_CACHING_1H=1` | Warm, 110 tokens written | $0.49 |

So the environment variable works and the setting doesn't reach subagents. It pays off when subagents wait, and costs more when they don't, so check the "Force 1-hour cache" line in your own report.

## What you can do today

Based on your report:

1. **Before you step away from a long session for a long time, run `/compact`** (or start a fresh session with a short handoff note). Compacting while the cache is warm uses a cheap read; coming back to a cold 200k-token session costs a full re-cache. On small sessions the saving is modest.
2. **If the "Force 1-hour cache" line shows a saving,** start Claude Code with `ENABLE_PROMPT_CACHING_1H=1`. It's the only fix that reaches subagents. If that line says *costs more*, skip it.
3. **Want this done automatically?** 👍 [issue #1](https://github.com/Shoberman2/warm-window/issues/1). It decides whether the auto-policy gets built.

## Codex

If you have Codex installed, `scan` adds a second report from `~/.codex/sessions`. Use `--agent codex` to see only that one.

Codex support **measures only** for now: it shows your cold returns, idle tax, gap lengths and top projects, but no fix simulations, because the Claude ones haven't been tested on OpenAI's caching.

A Codex cold return is a gap over 5 minutes where the cached tokens fell below half of the previous context and at least 20k tokens had to be redone. Only tokens already in the conversation count, so new content on that turn isn't called idle tax. Models it can't price are named in the report and left out of the totals, not guessed. Costs use OpenAI API list prices, without long-context rates, so very large sessions may cost more. Compressed archived sessions (`.jsonl.zst`) aren't read.

## Any other model

warm-window isn't tied to one provider. It works with open models such as Qwen, Llama, DeepSeek, Kimi, GLM and Mistral, on your own machine or a hosted service, and with any other model behind an OpenAI, Anthropic or Ollama style API. Tools that run these models don't share a log format, so warm-window includes a small recorder that sits between your tool and the model server:

```bash
npx github:Shoberman2/warm-window record --target http://127.0.0.1:8080
```

Then point your tool at `http://127.0.0.1:8788` (keep any path such as `/v1`) and use it normally. Run `npx github:Shoberman2/warm-window scan` whenever you want the report.

| Running on | `--target` |
|---|---|
| llama.cpp | `http://127.0.0.1:8080` |
| Ollama | `http://127.0.0.1:11434` |
| LM Studio | `http://127.0.0.1:1234` |
| vLLM | `http://127.0.0.1:8000` |
| OpenRouter | `https://openrouter.ai/api` |
| DeepSeek | `https://api.deepseek.com` |
| Anything else with an OpenAI, Anthropic or Ollama style API | its base address |

**What you get.** A hosted model's idle tax is money. A local model has no bill, so its idle tax is **waiting**: when the cache is gone, the machine has to read the whole conversation again. In live tests with Qwen 0.5B on llama.cpp and Ollama, a 9,400-token conversation took over a second of prompt processing after its cache was cleared, against about 22 milliseconds when warm. That was a tiny model, so larger models will take longer. Results on bigger models are still to come.

**Prices.** warm-window doesn't guess what a host charges for an open model. It uses the cost the server reports if there is one (OpenRouter can include this). Otherwise pass yours in dollars per 1M tokens:

```bash
npx github:Shoberman2/warm-window scan --agent open --price 0.14,0.014,0.28   # input, cached, output
```

**Privacy.** The recorder only listens on your own machine. It forwards each call, including your API key, to `--target` and nowhere else. It saves token counts, timing, the model name and the server's hostname to `~/.local/share/warm-window/calls.jsonl`, readable only by you. Prompts, replies and keys are never saved. To group calls into conversations, it stores a keyed hash of how each conversation starts, not the text.

**One small change to your calls.** Streaming chat replies leave out token counts unless asked, so the recorder asks for them and removes that extra piece before your tool sees the reply.

**How well each server is tested.**

| Server | Status |
|---|---|
| llama.cpp | Tested live, streaming and non-streaming |
| Ollama | Tested live on its native, OpenAI-style, Anthropic-style and Responses-style APIs, with the official OpenAI client, calls at once, and a client hanging up mid-reply |
| OpenRouter, DeepSeek | Forwarding and errors tested against the live services without an API key. Real token counts are tested against their documented format only |
| vLLM | Tested live on CPU, streaming and non-streaming. Start it with `--enable-prompt-tokens-details` so it reports cached tokens |
| LM Studio | Not tested live. It uses an OpenAI-style API |

Non-streaming replies from Ollama's OpenAI-style API and from vLLM don't carry wait times, so those calls can show a cold return without the extra seconds. If a server doesn't report cache use, cold returns are judged by a wait more than twice the usual one, with at least three warm calls to compare with.

## Options

```
npx github:Shoberman2/warm-window record --target <url> [--port <n>] [--log <path>]
npx github:Shoberman2/warm-window scan [options]

  --agent <name>        claude, codex, open or all (default: all found on this machine)
  --dir <path>          Claude Code transcripts folder (default: ~/.claude/projects)
  --codex-dir <path>    Codex sessions folder (default: ~/.codex/sessions)
  --log <path>          recorded calls (default: ~/.local/share/warm-window/calls.jsonl)
  --price <i,c,o[,w]>   recorded-model prices per 1M tokens: input, cached, output, cache write
  --min-gap <minutes>   recorded models: shortest gap that counts as a return (default 5)
  --days <n>            only the last n days
  --min-write <tokens>  fewest re-cached tokens that count as a cold return (default 20000, or 2000 for local models)
  --summary <tokens>    assumed compaction summary size (default 10000)
  --json                machine-readable output (project names shortened unless --paths)
  --receipt             print only the one-line shareable receipt
  --paths               show full project paths instead of folder names
  --top <n>             projects to list (default 5)
  --no-cache            re-read every log instead of using saved results
  -v, --version
  -h, --help
```

## Limits and honesty

- **Estimates, not a bill.** Costs use Anthropic API list prices, checked on December 24, 2026, and apply today's price to older calls. On a Pro or Max plan you pay in usage limits instead of dollars, but the proportions are the same: an idle re-cache burns limit just like it burns money.
- **An upper bound.** Some cold returns are deliberate fresh starts that would have happened anyway.
- **Simulations are simplified.** They assume the conversation would otherwise have gone the same way, assume a 10k-token summary (`--summary`) plus 27k tokens of system prompt re-cached after compacting, and ignore that compaction also makes later turns cheaper.
- **Compaction loses information.** The cost model doesn't yet measure what a summary forgets. That's on the roadmap.
- **Logs don't last forever.** Claude Code removes old logs, so totals can fall between scans.
- **Fix simulations are Claude Code only.** Codex and other models get measurements, not simulated fixes.
- **Other API formats aren't recorded yet.** A server has to use an OpenAI, Anthropic or Ollama style API. Google's native Gemini API, for example, isn't read yet.
- **The recorder only sees calls that go through it.** Past usage on open models can't be measured. Tools that send only new messages each turn (for example with `previous_response_id`) may appear as many short conversations.

## Roadmap

This first version only measures. What gets built next depends on whether people want it:

- [ ] **Auto-policy:** a Claude Code hook or local proxy that keeps the cache warm and compacts before expiry for you. **[👍 issue #1](https://github.com/Shoberman2/warm-window/issues/1) if you want this.**
- [ ] **Quality guard:** a precise index of files, IDs and open tasks kept alongside each summary, so compaction stops forgetting exact details.
- [ ] **Replay scoring:** grade a compaction strategy on your own past sessions for both cost *and* what it forgot.
- [x] Measure the idle tax on OpenAI Codex.
- [ ] Fix simulations for Codex, tested live like the Claude ones.
- [x] Measure the idle tax on open models through a local recorder.
- [ ] Live results on larger models and paid hosted services.

## Contributing

```
git clone https://github.com/Shoberman2/warm-window
cd warm-window
npm test                 # 50 tests, no dependencies to install
node bin/warm-window.js scan
```

Issues and pull requests are welcome. The most useful contribution right now is running `npx github:Shoberman2/warm-window scan --receipt` and pasting the line into [issue #1](https://github.com/Shoberman2/warm-window/issues/1): it shows whether the idle tax is big for people other than the author.

## Background

Inspired by Lee Robinson's Stanford CS146S lecture *How always-on agents work*: "treat a cache miss like a bug" and "compact while the cache is still warm". Also informed by Manus's [context engineering](https://manus.im/blog/Context-Engineering-for-AI-Agents-Lessons-from-Building-Manus) write-up and Claude Code cache-TTL issues [#46829](https://github.com/anthropics/claude-code/issues/46829) and [#103673](https://github.com/anthropics/claude-code/issues/103673).

Not affiliated with Anthropic.

## License

MIT
