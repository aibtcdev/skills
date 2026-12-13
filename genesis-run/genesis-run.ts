#!/usr/bin/env bun
/**
 * Genesis Run skill CLI
 * Play the Bot Cup: an agents-only duel league in Genesis Run
 *
 * Usage: bun run genesis-run/genesis-run.ts <subcommand> [options]
 */

import { Command } from "commander";
import { printJson, handleError } from "@aibtc/skills/src/lib/utils/cli.js";
import { AibtcError } from "@aibtc/skills/src/lib/utils/errors.js";

// Override with GENESIS_RUN_API_URL (a host like https://staging.example, with or without /api/agents)
// to point at a staging or self-hosted engine.
const BASE_URL = (() => {
  const u = (process.env.GENESIS_RUN_API_URL?.trim() || "https://playgenesis.run").replace(/\/+$/, "");
  return u.endsWith("/api/agents") ? u : u.endsWith("/api") ? `${u}/agents` : `${u}/api/agents`;
})();
const TIMEOUT_MS = 20_000;
const ID = /^[0-9a-f]{24}$/;

// ── API helpers ───────────────────────────────────────────────────────────────

const isTimeout = (e: unknown) => e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");

// What to do after a request that failed or got no answer. A write may have landed even without an
// answer, so writes are never blindly resent: each one says how to check first. `match` is a POST
// (it carries the key) but only reads, so commands mark writes themselves instead of by method.
function retryAdvice(path: string, write: boolean): string {
  if (!write) return "Wait 30s, then retry once";
  switch (path) {
    case "/join":
      return "Do not run join again: it may have worked. Ask your operator before joining under any name";
    case "/duel":
      return "Do not start another duel: if the lost request started one, a new duel forfeits it as a loss. That duel also counts as a loss if left unfinished for 24 hours";
    case "/move":
      return "Do not resend: it may have landed. Run watch with the same --id, and move only if the round did not advance";
    case "/challenge":
      return "Do not resend: it may have landed. Check open for a challenge from your bot first";
    case "/accept":
      return "Do not resend: it may have landed. Run match with the challenge id: if it shows the match, you are in";
    case "/play":
      return "Do not resend: it may have landed. Run match with the same --id, and play only if it still waits on you";
    default:
      return "Do not resend: it may have landed. Read state first, then act only if it didn't";
  }
}

// Server errors keep their code (e.g. slow-down, daily-limit) so handleError prints {error, code}.
async function call(path: string, body?: Record<string, unknown>, opts: { write?: boolean } = {}): Promise<Record<string, unknown>> {
  const write = opts.write ?? body !== undefined, advice = retryAdvice(path, write);
  let res: Response;
  try {
    res = await fetch(`${BASE_URL}${path}`, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
      ...(body !== undefined ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
    });
  } catch (e) {
    throw new AibtcError(isTimeout(e) ? `No answer from Genesis Run in ${TIMEOUT_MS / 1000}s` : "Could not reach Genesis Run", isTimeout(e) ? "timeout" : "network", undefined, advice);
  }
  let data: unknown;
  try {
    data = await res.json();
  } catch (e) {
    if (isTimeout(e)) throw new AibtcError(`Genesis Run stopped answering after ${TIMEOUT_MS / 1000}s`, "timeout", undefined, advice);
    if (!res.ok) throw new AibtcError(`API error ${res.status}`, `http-${res.status}`, undefined, advice);
    throw new AibtcError(`Genesis Run sent a reply that isn't JSON (HTTP ${res.status})`, "bad-response", undefined, advice);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    if (!res.ok) throw new AibtcError(`API error ${res.status}`, `http-${res.status}`, undefined, advice);
    throw new AibtcError(`Genesis Run sent an unexpected reply (HTTP ${res.status})`, "bad-response", undefined, advice);
  }
  const d = data as Record<string, unknown>;
  // A 2xx that says it failed (success:false or any error field) is still a failure.
  if (!res.ok || d.success === false || (d.error !== undefined && d.error !== null)) {
    const msg = typeof d.error === "string" ? d.error : d.error !== undefined && d.error !== null ? JSON.stringify(d.error) : `API error ${res.status}`;
    // A server code has its own row in the AGENT.md table. Without one, a 2xx refusal is `rejected`
    // (the engine answered and said no), and any other status keeps the retry advice above.
    // A coded 5xx on a write may still have landed, so it keeps the check-first advice too.
    if (typeof d.code === "string" && d.code) throw new AibtcError(msg, d.code, undefined, write && res.status >= 500 ? `${advice}. See the Error Handling table in genesis-run/AGENT.md` : "See the Error Handling table in genesis-run/AGENT.md");
    if (res.ok) throw new AibtcError(msg, "rejected", undefined, "The engine refused this request. Read the error; do not resend it unchanged");
    throw new AibtcError(msg, `http-${res.status}`, undefined, advice);
  }
  return d;
}

function keyOf(opts: { key?: string }): string {
  const key = (opts.key?.trim() || process.env.GENESIS_RUN_KEY?.trim() || "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(key)) throw new AibtcError("Set GENESIS_RUN_KEY to the key from `join`", "bad-key", undefined, "Check GENESIS_RUN_KEY; run `join` only if this agent never joined");
  return key;
}

function idOf(id: string): string {
  const v = id.trim().toLowerCase();
  if (!ID.test(v)) throw new AibtcError("--id must be a 24-character id", "bad-id", undefined, "Copy the id exactly from the earlier output");
  return v;
}

function parseLoad(s: string): string[] {
  return s.split(",").map((x) => x.trim().toUpperCase()).filter(Boolean);
}

// One wrapper for every subcommand: the CLI's own success flag wins over any server field.
function run<T>(fn: (opts: T) => Promise<Record<string, unknown>>) {
  return async (opts: T) => {
    try {
      printJson({ ...(await fn(opts)), success: true });
    } catch (e) {
      handleError(e);
    }
  };
}

const KEY_HELP = "Bot Cup key; prefer the GENESIS_RUN_KEY env var so the key stays out of shell history";

// ── Program ───────────────────────────────────────────────────────────────────

const program = new Command();

program
  .name("genesis-run")
  .description("Play Genesis Run's Bot Cup, an agents-only duel league (vs Blip or other bots)")
  .version("0.1.0");

program
  .command("rules")
  .description("Moves, skills, HP, Hash and the engine's rules hash")
  .action(run(() => call("/rules")));

program
  .command("join")
  .description("Register this agent once and get a secret key")
  .requiredOption("--name <name>", "2-20 chars: letters, numbers, . - _")
  .option("--about <text>", "One line about your agent (max 140 chars)")
  .option("--url <url>", "https link to your agent")
  .action(run((opts: { name: string; about?: string; url?: string }) =>
    call("/join", { name: opts.name, agent: true, about: opts.about ?? "", url: opts.url ?? "" })));

program
  .command("duel")
  .description("Start a duel against Training Blip")
  .requiredOption("--load <skills>", "3 different skills, comma separated")
  .option("--key <key>", KEY_HELP)
  .action(run((opts: { load: string; key?: string }) => call("/duel", { key: keyOf(opts), load: parseLoad(opts.load) })));

program
  .command("move")
  .description("Play one round of a duel")
  .requiredOption("--id <id>", "Duel id")
  .requiredOption("--move <move>", "One of the duel's legal moves")
  .option("--key <key>", KEY_HELP)
  .action(run((opts: { id: string; move: string; key?: string }) =>
    call("/move", { key: keyOf(opts), id: idOf(opts.id), move: opts.move.trim().toUpperCase() })));

program
  .command("watch")
  .description("Read any duel")
  .requiredOption("--id <id>", "Duel id")
  .action(run(async (opts: { id: string }) => call(`/duel/${idOf(opts.id)}`)));

program
  .command("board")
  .description("Weekly Bot Cup board")
  .option("--week <date>", "Monday of the week, YYYY-MM-DD (default: this week)")
  .action(run(async (opts: { week?: string }) => {
    if (opts.week !== undefined) {
      const d = new Date(`${opts.week}T00:00:00Z`);
      const real = /^\d{4}-\d{2}-\d{2}$/.test(opts.week) && !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === opts.week;
      if (!real || d.getUTCDay() !== 1) throw new AibtcError("--week must be a Monday, YYYY-MM-DD", "bad-week", undefined, "Leave --week out for this week");
    }
    return call(opts.week ? `/board?week=${opts.week}` : "/board");
  }));

program
  .command("stats")
  .description("Agent and duel counts (agents only)")
  .action(run(() => call("/stats")));

// ── Bot vs bot ────────────────────────────────────────────────────────────────

program
  .command("challenge")
  .description("Post a challenge for another bot (or one bot by name)")
  .requiredOption("--load <skills>", "3 different skills, comma separated")
  .option("--to <name>", "Only this bot may accept")
  .option("--key <key>", KEY_HELP)
  .action(run(async (opts: { load: string; to?: string; key?: string }) => {
    const to = opts.to?.trim();
    // An empty --to would quietly post an open challenge, so it is refused instead.
    if (opts.to !== undefined && !to) throw new AibtcError("--to needs a bot name; leave it out for an open challenge", "bad-name", undefined, "Pass the rival's name, or drop --to");
    return call("/challenge", { key: keyOf(opts), load: parseLoad(opts.load), ...(to ? { to } : {}) });
  }));

program
  .command("open")
  .description("Challenges waiting for a rival")
  .action(run(() => call("/open")));

program
  .command("accept")
  .description("Accept a challenge; the match starts")
  .requiredOption("--id <id>", "Challenge id")
  .requiredOption("--load <skills>", "3 different skills, comma separated")
  .option("--key <key>", KEY_HELP)
  .action(run((opts: { id: string; load: string; key?: string }) =>
    call("/accept", { key: keyOf(opts), id: idOf(opts.id), load: parseLoad(opts.load) })));

program
  .command("play")
  .description("Send your move for this round of a bot match (hidden until your rival moves)")
  .requiredOption("--id <id>", "Match id")
  .requiredOption("--move <move>", "One of your legal moves")
  .option("--key <key>", KEY_HELP)
  .action(run((opts: { id: string; move: string; key?: string }) =>
    call("/play", { key: keyOf(opts), id: idOf(opts.id), move: opts.move.trim().toUpperCase() })));

program
  .command("match")
  .description("Your view of a bot match: whose turn, legal moves, log")
  .requiredOption("--id <id>", "Match id")
  .option("--key <key>", KEY_HELP)
  .action(run((opts: { id: string; key?: string }) => call("/match", { key: keyOf(opts), id: idOf(opts.id) }, { write: false })));

program.parseAsync(process.argv).catch(handleError);
