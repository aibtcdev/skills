#!/usr/bin/env bun
/**
 * Terlos skill CLI
 * Private payments on Stacks through Zion, the Terlos shielded pool: deposit into private notes, pay
 * privately, split, merge and withdraw. Every private operation carries a zk-STARK proof that the
 * pool contract verifies on chain; proofs are made on this machine.
 *
 * The private (shielded) wallet is derived one-way from the unlocked aibtc wallet's Stacks key:
 * no extra words or password, and the aibtc backup words restore it. Deposits are signed by the
 * aibtc wallet. Private operations are submitted by Terlos relayers, so the agent's Stacks
 * address never appears in them.
 *
 * Every subcommand prints one JSON object. Errors carry `code` and `suggestion` (see SKILL.md).
 *
 * Usage: bun run terlos-privacy/terlos-privacy.ts <subcommand> [options]
 */

import { Command } from "commander";
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { entropyToMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import {
  PostConditionMode,
  deserializePostConditionWire,
  hexToCV,
  makeContractCall,
  validateStacksAddress,
  wireToPostCondition,
} from "@stacks/transactions";
import {
  Cancelled,
  DEPLOYMENTS,
  KeyUnavailable,
  ShieldClient,
  explorerTx,
  formatUnits,
  memoryStore,
  type Approval,
  type AssetView,
  type HistoryItem,
  type KeySealer,
  type KeyValueStore,
  type OpResult,
  type Progress,
  type ProtocolConfig,
  type SignableCall,
  type Signer,
} from "@terlos/stacks-client";
import { NETWORK } from "@aibtc/skills/src/lib/config/networks.js";
import { getHiroApi, getStacksClient } from "@aibtc/skills/src/lib/services/hiro-api.js";
import { getAccount } from "@aibtc/skills/src/lib/services/x402.service.js";
import { callContract, type Account } from "@aibtc/skills/src/lib/transactions/builder.js";
import { handleError, printJson } from "@aibtc/skills/src/lib/utils/cli.js";
import { AibtcError } from "@aibtc/skills/src/lib/utils/errors.js";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/** SHA-256 of the prover engine @terlos/stacks-sdk 0.6.0 ships (wasm/stacks_shield_wasm.sha256). */
const ENGINE_SHA256 = "af441449d9486860046c93aa3aed773583445f127ef46e77fe1841e07f54bef6";

/** Terlos's hosted mainnet services (no hosted testnet services: set the URLs yourself there). */
const HOSTED: Record<string, { indexer: string; relayers: string[] } | undefined> = {
  mainnet: {
    indexer: "https://terlos-indexer-1-cq3l.onrender.com",
    relayers: ["https://terlos-relayer-1-mtou.onrender.com", "https://terlos-relayer-2-v7md.onrender.com"],
  },
};

/** Default cap on a deposit's network fee: 1 STX. */
const DEFAULT_MAX_TX_FEE = 1_000_000n;

/**
 * A deposit transaction carries its proof: about 260 KB. The funds check prices this size, a little
 * above the largest seen, so a deposit it lets through doesn't then fail on the network fee.
 */
const DEPOSIT_TX_BYTES = 270_000;

/** Terlos services: https, or plain http to this machine only (a local indexer or relayer). */
function serviceUrl(name: string, raw: string): string {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw configError(`${name} is not a URL: ${raw}`);
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) throw configError(`${name} must use https (plain http only for localhost)`);
  if (u.username || u.password) throw configError(`${name} must not carry credentials`);
  return u.href.replace(/\/+$/, "");
}

/**
 * The Stacks API comes from src/lib (the aibtc Stacks API URL setting, else Hiro; the Hiro API key).
 * Its fetch goes only to that API: the Terlos client's other requests (indexer, relayers) use a
 * plain fetch, so the key never reaches Terlos services. Rate-limit answers (429) are waited out.
 */
async function stacksAccess(): Promise<{ baseUrl: string; fetch: typeof fetch }> {
  const stacks = await getStacksClient(NETWORK);
  const baseUrl = stacks.baseUrl.replace(/\/+$/, "");
  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    if (input instanceof Request) return fetch(input, init); // the client passes URLs; a Request keeps its own headers
    const url = typeof input === "string" ? input : input.href;
    if (url !== baseUrl && !url.startsWith(`${baseUrl}/`)) return fetch(input, init);
    for (let attempt = 0; ; attempt++) {
      const res = await stacks.fetch(url, init);
      if (res.status !== 429 || attempt >= 3) return res;
      const after = Number(res.headers.get("retry-after"));
      await res.body?.cancel().catch(() => undefined);
      await new Promise((r) => setTimeout(r, Math.min(10, after > 0 ? after : 2 ** attempt) * 1000));
    }
  }) as typeof fetch;
  return { baseUrl, fetch: fetchImpl };
}

/** Terlos deployment + services: hosted ones on mainnet, TERLOS_* to override; the Stacks API from src/lib. */
function protocolConfig(stacksApi: string): ProtocolConfig {
  const hosted = HOSTED[NETWORK];
  const indexer = process.env.TERLOS_INDEXER_URL?.trim() || hosted?.indexer;
  const relayers = process.env.TERLOS_RELAYER_URLS?.trim() ? process.env.TERLOS_RELAYER_URLS.split(",").map((s) => s.trim()).filter(Boolean) : (hosted?.relayers ?? []);
  if (!indexer) throw configError(`Terlos has no hosted ${NETWORK} services`, "Set TERLOS_INDEXER_URL and TERLOS_RELAYER_URLS, or use NETWORK=mainnet.");
  return {
    ...DEPLOYMENTS[NETWORK],
    stacksApi,
    indexerUrl: serviceUrl("TERLOS_INDEXER_URL", indexer),
    relayerUrls: relayers.map((r) => serviceUrl("TERLOS_RELAYER_URLS", r)),
  };
}

function maxTxFee(): bigint {
  const raw = process.env.TERLOS_MAX_TX_FEE?.trim();
  if (!raw) return DEFAULT_MAX_TX_FEE;
  if (!/^\d+$/.test(raw)) throw configError("TERLOS_MAX_TX_FEE is in micro-STX: a whole number");
  return BigInt(raw);
}

/**
 * Hosted relayers sleep when idle and take up to a minute to wake, while the client gives each
 * relayer 10 s: ping them first (in parallel) before anything that needs a relayer.
 */
async function wakeRelayers(cfg: ProtocolConfig): Promise<void> {
  await Promise.allSettled(cfg.relayerUrls.map((u) => fetch(`${u}/health`, { signal: AbortSignal.timeout(75_000) })));
}

/**
 * The WebAssembly prover ships in @terlos/stacks-sdk, which @terlos/stacks-client pins exactly:
 * resolved from the client's own location. The client refuses it unless it matches the pin.
 */
function loadEngine(): { bytes: ArrayBuffer; sha256: string } {
  const fromClient = createRequire(import.meta.resolve("@terlos/stacks-client"));
  const path = fromClient.resolve("@terlos/stacks-sdk/wasm/stacks_shield_wasm.wasm");
  const b = readFileSync(path);
  return { bytes: b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer, sha256: ENGINE_SHA256 };
}

// ---------------------------------------------------------------------------
// Errors: every failure leaves with a `code` and a `suggestion`
// ---------------------------------------------------------------------------

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));
const invalid = (message: string, suggestion = "Fix the option and run it again.") => new AibtcError(message, "INVALID_INPUT", undefined, suggestion);
const configError = (message: string, suggestion = "Fix the setting named in the message.") => new AibtcError(message, "CONFIG_ERROR", undefined, suggestion);

/** Known failures, matched on the message: [pattern, code, what to do]. Checked in order. */
const KNOWN: [RegExp, string, string][] = [
  [/No wallet available|Wallet is locked/i, "WALLET_LOCKED", "Unlock the aibtc wallet: bun run wallet/wallet.ts unlock --password <password>"],
  [/another terlos-privacy command/, "BUSY", "Wait for the running terlos-privacy command to finish, then run this again."],
  [/no relayer configured/, "CONFIG_ERROR", "Set TERLOS_RELAYER_URLS."],
  [/No relayer fee schedule|no relayer is available|relayer did not answer|relayer connection failed|relayer unavailable/i, "RELAYER_UNAVAILABLE", "Nothing was sent. Hosted relayers sleep when idle: wait a minute and run it again."],
  [/could not sync|registry events: HTTP|node info: HTTP/, "SERVICE_UNAVAILABLE", "Nothing was sent. The indexer or the Stacks API did not answer: wait a minute and run it again."],
  [/minimum deposit|maximum single deposit|pool is capped|per 24-hour window|deposits are paused/, "LIMIT", "Use an amount within the limit in the message (see get-assets), or try later."],
  [/fees exceed this note/, "NOTE_TOO_SMALL", "Merge this note with another one first, or use a bigger note."],
  [/unknown note|no unspent note|already spent|matches \d+ notes/, "NOTE_NOT_FOUND", "Run get-notes and use a current note id."],
  [/NotEnoughFunds/, "INSUFFICIENT_FUNDS", "Fund the wallet's Stacks account (amount + protocol fee, plus about 0.5 STX network fee), or deposit less."],
  [/\(error u\d+\)\.?$/, "REJECTED", "The pool refused it for the reason in the message. Run get-notes and get-history before trying again."],
];

function classify(e: unknown): AibtcError {
  if (e instanceof AibtcError) return e;
  if (e instanceof Cancelled) return new AibtcError(messageOf(e), "CANCELLED", undefined, "Stopped before anything was sent: safe to run again.");
  const message = messageOf(e);
  const hit = KNOWN.find(([re]) => re.test(message));
  if (hit) return new AibtcError(message, hit[1], undefined, hit[2]);
  return new AibtcError(message, "TERLOS_ERROR", undefined, "Before running a write command again, check get-history: it shows whether anything was sent.");
}

/** Wraps a subcommand: prints its result as one JSON object, or the classified error (exit 1). */
function run<A extends unknown[]>(fn: (...args: A) => Promise<object>): (...args: A) => Promise<void> {
  return async (...args: A) => {
    try {
      printJson(await fn(...args));
    } catch (e) {
      handleError(classify(e));
    }
  };
}

// ---------------------------------------------------------------------------
// The shielded wallet, derived from the aibtc wallet
// ---------------------------------------------------------------------------

// Never change these labels: they define every agent's private wallet.
const SALT = new TextEncoder().encode("terlos/aibtc-skill/v1");
const SEAL_AAD = new TextEncoder().encode("terlos/aibtc-skill/v1/keyring-sealer");

/**
 * One-way from the aibtc account's Stacks private key (HKDF-SHA256, domain-separated):
 * the shielded wallet's 24 words, and the AES key that seals its keyring on disk. Nothing here
 * reveals the Stacks key, and the shielded addresses cannot be linked to the Stacks address.
 */
async function deriveFromAccount(account: Account): Promise<{ words: string; sealer: KeySealer }> {
  const hex = account.privateKey.replace(/^0x/, "").slice(0, 64); // the 32-byte secret (compression flag dropped)
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new AibtcError("the active wallet has no Stacks private key", "WALLET_LOCKED", undefined, "Unlock an aibtc wallet with a Stacks account.");
  const ikm = Uint8Array.from(hex.match(/../g)!.map((h) => parseInt(h, 16)));
  const base = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  const derive = async (label: string) =>
    new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: SALT, info: new TextEncoder().encode(label) }, base, 256));
  const words = entropyToMnemonic(await derive("shielded wallet words"), wordlist);
  const sealKey = await crypto.subtle.importKey("raw", await derive("keyring sealer"), "AES-GCM", false, ["encrypt", "decrypt"]);
  const sealer: KeySealer = {
    id: "aibtc-wallet-v1",
    async seal(dataKey) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: SEAL_AAD }, sealKey, dataKey));
      return Buffer.concat([iv, ct]).toString("base64");
    },
    async open(sealed) {
      const raw = Buffer.from(sealed, "base64");
      const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.subarray(0, 12), additionalData: SEAL_AAD }, sealKey, raw.subarray(12));
      return new Uint8Array(pt);
    },
  };
  return { words, sealer };
}

/** The client's storage: one JSON file, written atomically (its wallet and history are encrypted). */
function fileStore(home: string): KeyValueStore {
  const path = join(home, "store.json");
  const data: Record<string, string> = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  const flush = () => {
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
    renameSync(tmp, path);
  };
  return {
    get: async (k) => (Object.hasOwn(data, k) ? data[k] : null),
    set: async (k, v) => {
      data[k] = v;
      flush();
    },
    remove: async (k) => {
      if (!Object.hasOwn(data, k)) return;
      delete data[k];
      flush();
    },
  };
}

/**
 * One terlos-privacy command at a time per wallet (two at once could plan with the same note).
 * The lock appears atomically with its PID inside (written to a temp file, then hard-linked into
 * place), so it is never seen empty. A lock whose process is gone is broken by renaming it away
 * (atomic: only one process can move a given file) and checking that what moved is that same lock.
 */
function lockHome(home: string): void {
  const path = join(home, "lock");
  const mine = String(process.pid);
  const tmp = join(home, `lock.${mine}.tmp`);
  const busy = (holder: string) => new Error(`another terlos-privacy command (process ${holder || "unknown"}) is using this wallet`);
  const read = (p: string) => {
    try {
      return readFileSync(p, "utf8").trim();
    } catch {
      return null; // gone
    }
  };
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "EPERM";
    }
  };
  writeFileSync(tmp, mine, { mode: 0o600 });
  try {
    for (let i = 0; i < 3; i++) {
      try {
        linkSync(tmp, path);
        process.once("exit", () => {
          if (read(path) === mine) rmSync(path, { force: true });
        });
        return;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
      const holder = read(path);
      if (holder === null) continue; // released meanwhile: try again
      const pid = Number(holder);
      if (!/^\d+$/.test(holder) || pid <= 0 || alive(pid)) throw busy(holder);
      const grave = join(home, `lock.${mine}.stale`);
      try {
        renameSync(path, grave);
      } catch {
        continue; // someone else moved it first: try again
      }
      if (read(grave) !== holder) {
        // what moved was a fresh lock taken meanwhile: put it back, and stay out
        try {
          linkSync(grave, path);
        } catch {
          // a third process locked meanwhile; it holds the lock now
        }
        rmSync(grave, { force: true });
        throw busy(read(path) ?? "");
      }
      rmSync(grave, { force: true }); // the stale lock is gone: try again
    }
    throw new Error("cannot lock the Terlos wallet directory");
  } finally {
    rmSync(tmp, { force: true });
  }
}

const log = (m: string) => process.stderr.write(`terlos-privacy: ${m}\n`);
const progress: Progress = (step, detail) => log(detail ? `${step}: ${detail}` : step);

/** A client for public data only (assets, relayer fees): no wallet needed. */
async function publicClient(): Promise<ShieldClient> {
  const stacks = await stacksAccess();
  return ShieldClient.create(protocolConfig(stacks.baseUrl), loadEngine(), memoryStore(), stacks.fetch);
}

type StacksAccess = { baseUrl: string; fetch: typeof fetch };
type Check = (op: Approval, client: ShieldClient, account: Account, stacks: StacksAccess) => Promise<void>;

/**
 * The client with the active aibtc account's shielded wallet open. There is no spending policy:
 * every operation is approved, after the optional `check` (deposits check the account's funds).
 */
async function walletClient(check?: Check): Promise<{ client: ShieldClient; account: Account; stacks: StacksAccess }> {
  const account = await getAccount();
  if (account.network !== NETWORK) throw configError(`the active wallet is on ${account.network}, but NETWORK is ${NETWORK}`, `Run with NETWORK=${account.network}, or switch wallets.`);
  const stacks = await stacksAccess();
  const cfg = protocolConfig(stacks.baseUrl);
  const root = process.env.TERLOS_HOME?.trim() || join(homedir(), ".aibtc", "terlos");
  const home = join(root, NETWORK, account.address);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  lockHome(home);
  const { words, sealer } = await deriveFromAccount(account);
  const client: ShieldClient = await ShieldClient.create(cfg, loadEngine(), fileStore(home), stacks.fetch, {
    sealer,
    approve: async (op) => check?.(op, client, account, stacks),
  });
  if ((await client.status()).vault === "none") {
    await client.createWallet(words, null, { name: "aibtc" });
  } else {
    try {
      await client.unlock();
    } catch (e) {
      if (!(e instanceof KeyUnavailable)) throw e;
      await client.createWallet(words, null, { replace: true, name: "aibtc" }); // same words: history is kept
    }
  }
  // Ctrl-C / SIGTERM: an operation in flight stops at its next safe point (nothing not yet sent is
  // sent); with none in flight (syncing, reading, waking relayers) the command exits at once.
  let interrupts = 0;
  const onSignal = () => {
    if (++interrupts > 1 || client.cancel() === 0) process.exit(130);
    log("cancelling: nothing that was not sent yet will be sent");
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  return { client, account, stacks };
}

// ---------------------------------------------------------------------------
// Deposits: funds checked first, signed by the aibtc wallet, network fee capped
// ---------------------------------------------------------------------------

/**
 * A deposit's network fee: 2 x min(node estimate, 4) micro-STX per byte, at most `max`.
 * - The rate is capped at 4 on purpose: testnet estimates have spiked 2,000x, and a deposit is
 *   ~260 KB, so an uncapped spike would cost hundreds of STX. TERLOS_MAX_TX_FEE caps the total.
 * - `max` must cover 1 micro-STX per byte, the network's minimum relay fee; below that the
 *   transaction would never be accepted.
 */
function depositFee(bytes: number, estimate: number | null, max: bigint): bigint {
  const minimum = BigInt(bytes);
  if (max < minimum) throw configError(`TERLOS_MAX_TX_FEE (${max} micro-STX) is below the ${minimum} micro-STX minimum relay fee for this deposit`, "Raise TERLOS_MAX_TX_FEE (micro-STX).");
  const est = estimate !== null && Number.isFinite(estimate) && estimate > 0 ? Math.ceil(estimate) : 1;
  const fee = BigInt(bytes) * BigInt(Math.min(est, 4) * 2);
  return fee > max ? max : fee;
}

/** The node's fee estimate (micro-STX per byte), or null if it doesn't answer. */
async function feeEstimate(stacks: StacksAccess): Promise<number | null> {
  try {
    const r = await stacks.fetch(`${stacks.baseUrl}/v2/fees/transfer`);
    return r.ok ? Number(await r.json()) : null;
  } catch {
    return null;
  }
}

/**
 * Before proving (~20 s) and signing: the account must hold amount + protocol fee of the asset, and
 * in STX the network fee priced as the signer will price it (live estimate, deposit-sized
 * transaction, same cap). The balance is read through src/lib; if it can't be read, the check is
 * skipped and the node decides.
 */
const checkDepositFunds: Check = async (op, client, account, stacks) => {
  if (op.type !== "shield") return;
  const a = byAsset(await client.assets(), op.asset);
  if (!a) return;
  let b: Awaited<ReturnType<ReturnType<typeof getHiroApi>["getAccountBalances"]>>;
  try {
    b = await getHiroApi(NETWORK).getAccountBalances(account.address);
  } catch (e) {
    log(`could not check the account's balance first (${messageOf(e)}); the node will`);
    return;
  }
  const networkFee = depositFee(DEPOSIT_TX_BYTES, await feeEstimate(stacks), maxTxFee());
  const total = op.amount + (op.fee ?? 0n);
  const stx = BigInt(b.stx.balance) - BigInt(b.stx.locked);
  const needStx = (a.token ? 0n : total) + networkFee;
  const token = a.token ? BigInt(Object.entries(b.fungible_tokens ?? {}).find(([k]) => k.startsWith(`${a.token}::`))?.[1].balance ?? "0") : null;
  const stxView = byAsset(await client.assets(), null);
  const short = [
    ...(a.token && token !== null && token < total ? [{ asset: a.symbol, required: money(a, total), available: money(a, token) }] : []),
    ...(stx < needStx ? [{ asset: "STX", required: money(stxView, needStx), available: money(stxView, stx) }] : []),
  ];
  if (short.length === 0) return;
  const what = short.map((s) => `${s.required.formatted} (has ${s.available.formatted})`).join(" and ");
  throw new AibtcError(
    `${account.address} needs at least ${what}: the amount + protocol fee${a.token ? ` in ${a.symbol}` : ""}, and a network fee of about ${money(stxView, networkFee).formatted}`,
    "INSUFFICIENT_FUNDS",
    { address: account.address, shortfall: short },
    "Nothing was sent. Fund the wallet's Stacks account, or deposit less.",
  );
};

function depositSigner(account: Account, cfg: ProtocolConfig, stacks: StacksAccess): Signer {
  return {
    async signAndBroadcast(call: SignableCall): Promise<string> {
      if (call.network !== NETWORK) throw new Error(`refusing to sign a ${call.network} call on ${NETWORK}`);
      const [contractAddress, contractName, ...rest] = call.contract.split(".");
      if (rest.length || contractAddress !== cfg.deployer || !contractName) throw new Error(`refusing to sign a call to ${call.contract}: not a Terlos contract`);
      if (call.postConditionMode !== "deny") throw new Error("refusing to sign a call without deny-mode post-conditions");
      const functionArgs = call.functionArgs.map((h) => hexToCV(h));
      const postConditions = call.postConditions.map((h) => wireToPostCondition(deserializePostConditionWire(h)));
      // size the transaction (nonce and fee have fixed widths) to price it
      const sized = await makeContractCall({
        contractAddress,
        contractName,
        functionName: call.functionName,
        functionArgs,
        senderKey: account.privateKey,
        network: NETWORK,
        fee: 0n,
        nonce: 0n,
        postConditionMode: PostConditionMode.Deny,
        postConditions,
      });
      const bytes = sized.serialize().length / 2;
      const fee = depositFee(bytes, await feeEstimate(stacks), maxTxFee());
      log(`deposit transaction ${(bytes / 1024).toFixed(1)} KB, network fee ${fee} micro-STX, from ${account.address}`);
      const r = await callContract(account, { contractAddress, contractName, functionName: call.functionName, functionArgs, postConditionMode: PostConditionMode.Deny, postConditions, fee });
      return r.txid;
    },
  };
}

// ---------------------------------------------------------------------------
// Input and output
// ---------------------------------------------------------------------------

const byAsset = (list: AssetView[], asset: number | null) => list.find((a) => a.asset === asset);

/** An amount as base units (a string, for arithmetic) and as display text. */
const money = (a: AssetView | undefined, units: bigint, asset: number | null = null) => ({
  base: units.toString(),
  formatted: formatUnits(units, a?.decimals ?? 0, a?.symbol ?? (asset === null ? "STX" : `asset ${asset}`)),
});

function baseUnits(text: string): bigint {
  if (!/^\d+$/.test(text.trim())) throw invalid(`--amount is in base units (micro-STX, satoshis): a whole number, not "${text}"`);
  const v = BigInt(text.trim());
  if (v <= 0n) throw invalid("--amount must be more than zero");
  return v;
}

async function assetNamed(client: ShieldClient, text: string | undefined): Promise<AssetView> {
  const list = await client.assets();
  const t = (text ?? "STX").trim();
  const found = /^\d+$/.test(t) ? list.find((a) => a.uid === Number(t)) : list.find((a) => a.symbol.toLowerCase() === t.toLowerCase());
  if (!found) throw invalid(`unknown asset "${t}"; registered: ${list.map((a) => a.symbol).join(", ")}`, "Use a symbol from get-assets.");
  return found;
}

/** A full note id, or a unique prefix of at least 8 hex characters, among the unspent notes. */
function noteId(client: ShieldClient, text: string): string {
  const want = text.trim().toLowerCase().replace(/^0x/, "");
  if (!/^[0-9a-f]{8,}$/.test(want)) throw invalid(`not a note id: "${text}"`, "Use an id from get-notes (8 or more characters).");
  const hits = client.notes().filter((n) => !n.spent && n.commitment.toLowerCase().replace(/^0x/, "").startsWith(want));
  if (hits.length === 0) throw new Error(`no unspent note ${text}`);
  if (hits.length > 1) throw invalid(`${text} matches ${hits.length} notes`, "Give more characters of the note id.");
  return hits[0].commitment;
}

function shieldedAddress(client: ShieldClient, text: string): string {
  const to = text.trim();
  if (!client.isShieldedAddress(to)) throw invalid(`not a ${NETWORK} shielded address: "${text}"`, `Shielded addresses start with ${NETWORK === "mainnet" ? "zsp1" : "zst1"}.`);
  return to;
}

function stacksPrincipal(text: string): string {
  const t = text.trim();
  const [address, name, ...rest] = t.split(".");
  const version = NETWORK === "mainnet" ? /^S[PM]/ : /^S[TN]/;
  const okName = name === undefined || /^[a-zA-Z]([a-zA-Z0-9]|[-_]){0,127}$/.test(name); // Clarity contract names (as stacks.js)
  if (rest.length || !okName || !version.test(address) || !validateStacksAddress(address))
    throw invalid(`not a ${NETWORK} Stacks address: "${text}"`, `Use an ${NETWORK === "mainnet" ? "SP/SM" : "ST/SN"} address.`);
  return t;
}

async function historyView(client: ShieldClient, item: HistoryItem) {
  const a = byAsset(await client.assets(), item.asset);
  return {
    id: item.id,
    type: item.type,
    status: item.status,
    amount: money(a, item.amount, item.asset),
    ...(item.fee !== undefined ? { fee: money(a, item.fee, item.asset) } : {}),
    ...(item.counterparty ? { counterparty: item.counterparty } : {}),
    txids: item.txids,
    explorer: item.txids.map((t) => explorerTx(NETWORK, t)),
    time: new Date(item.timestamp).toISOString(),
    ...(item.error ? { error: item.error } : {}),
  };
}

/** The history type each write subcommand records. */
const HISTORY_TYPE: Record<string, HistoryItem["type"]> = {
  deposit: "shield",
  pay: "payment",
  "send-note": "transfer",
  split: "split",
  merge: "merge",
  withdraw: "withdraw",
};

/**
 * Runs one write operation. Success: its history entry. Failure after sending with the outcome
 * unknown: OUTCOME_PENDING (never retried: a retry with other notes could pay twice).
 * The entry is the new one of this operation's type: a sync during the operation can also add
 * `receive` entries (payments that arrived meanwhile), and those must not be reported.
 */
async function operate(client: ShieldClient, operation: keyof typeof HISTORY_TYPE, op: () => Promise<OpResult>) {
  const before = new Set(client.history().map((h) => h.id));
  const entry = () => client.history().find((h) => !before.has(h.id) && h.type === HISTORY_TYPE[operation]);
  try {
    const r = await op();
    const item = entry();
    const view = item ? await historyView(client, item) : { txids: r.txids, explorer: r.txids.map((t) => explorerTx(NETWORK, t)) };
    return { success: true, network: NETWORK, operation, attempts: r.attempts, ...view };
  } catch (e) {
    const item = entry();
    if (item?.status === "pending") {
      throw new AibtcError(
        `${operation} was sent, but its outcome is not known yet: ${messageOf(e)}`,
        "OUTCOME_PENDING",
        await historyView(client, item),
        "Do not retry: it may still confirm, and a retry could pay twice. Run get-history later; the entry turns confirmed or failed on its own.",
      );
    }
    throw e;
  }
}

// ---------------------------------------------------------------------------
// Program
// ---------------------------------------------------------------------------

const program = new Command();

program
  .name("terlos-privacy")
  .description("Terlos private payments on Stacks: deposit into the Zion shielded pool, pay privately, split, merge, withdraw")
  .version("0.1.0");

// ---- read-only -------------------------------------------------------------

program
  .command("status")
  .description("Network, Terlos services, and whether the private wallet is ready (with its addresses). Never fails: problems are reported in the output.")
  .action(
    run(async () => {
      const problem = (e: unknown) => {
        const err = classify(e);
        return { ready: false, code: err.code, error: err.message, suggestion: err.suggestion };
      };
      let services: object;
      try {
        const cfg = protocolConfig((await stacksAccess()).baseUrl);
        services = { ready: true, deployer: cfg.deployer, indexer: cfg.indexerUrl, relayers: cfg.relayerUrls, stacksApi: cfg.stacksApi };
      } catch (e) {
        return { network: NETWORK, services: problem(e), wallet: { ready: false, code: "CONFIG_ERROR", error: "see services", suggestion: "Fix the services setting first." } };
      }
      let wallet: object;
      try {
        const { client, account } = await walletClient();
        wallet = { ready: true, stacksAddress: account.address, shieldedAddress: client.address() };
      } catch (e) {
        wallet = problem(e);
      }
      return { network: NETWORK, services, wallet };
    }),
  );

program
  .command("get-balance")
  .description("Sync with the chain, then the private balance per asset. Requires an unlocked wallet.")
  .action(
    run(async () => {
      const { client } = await walletClient();
      await client.sync();
      const list = await client.assets();
      const balances = Object.entries(client.balances()).map(([k, units]) => {
        const asset = k === "stx" ? null : Number(k);
        const a = byAsset(list, asset);
        return { asset: a?.symbol ?? k, ...money(a, units, asset) };
      });
      return { network: NETWORK, shieldedAddress: client.address(), balances, pending: client.history().filter((h) => h.status === "pending").length };
    }),
  );

program
  .command("get-notes")
  .description("Unspent private notes with their ids (the input of send-note, split, merge and withdraw). Requires an unlocked wallet.")
  .option("--all", "Include spent notes")
  .action(
    run(async (opts: { all?: boolean }) => {
      const { client } = await walletClient();
      await client.sync();
      const list = await client.assets();
      const notes = client
        .notes()
        .filter((n) => opts.all || !n.spent)
        .map((n) => {
          const a = byAsset(list, n.asset);
          return { id: n.commitment, asset: a?.symbol ?? String(n.asset), ...money(a, n.amount, n.asset), spent: n.spent };
        });
      return { network: NETWORK, notes };
    }),
  );

program
  .command("get-address")
  .description("The wallet's shielded address, or --new: a fresh one never handed out (use one per payer). Requires an unlocked wallet.")
  .option("--new", "A fresh receiving address")
  .option("--label <text>", "Who the fresh address is for, up to 40 characters (kept encrypted; with --new)")
  .action(
    run(async (opts: { new?: boolean; label?: string }) => {
      if (opts.label !== undefined && !opts.new) throw invalid("--label goes with --new");
      const label = opts.label?.trim();
      if (label !== undefined && (label.length === 0 || label.length > 40)) throw invalid("--label must be 1 to 40 characters");
      const { client } = await walletClient();
      if (!opts.new) return { network: NETWORK, address: client.address(), index: 0 };
      const a = await client.newAddress();
      if (label) await client.setAddressLabel(a.index, label);
      return { network: NETWORK, address: a.address, index: a.index, ...(label ? { label } : {}) };
    }),
  );

program
  .command("get-assets")
  .description("Assets the pool accepts, with deposit limits and protocol fees. No wallet needed.")
  .action(
    run(async () => {
      const client = await publicClient();
      const assets = (await client.assets()).map((a) => ({
        symbol: a.symbol,
        uid: a.uid,
        token: a.token,
        decimals: a.decimals,
        active: a.active,
        minDeposit: a.minShield.toString(),
        maxDeposit: a.maxShield.toString(),
        depositFee: { bps: a.shieldFee.bps.toString(), flat: a.shieldFee.flat.toString() },
        withdrawFee: { bps: a.withdrawFee.bps.toString(), flat: a.withdrawFee.flat.toString() },
      }));
      return { network: NETWORK, note: "amounts and flat fees are in base units", assets };
    }),
  );

program
  .command("get-quote")
  .description("Relayer fee per private operation and asset, in base units (paid from the notes spent). No wallet needed.")
  .action(
    run(async () => {
      const client = await publicClient();
      await wakeRelayers(client.cfg);
      const q = await client.quote();
      const list = await client.assets();
      const fees = Object.entries(q.fees).map(([k, ops]) => ({ asset: byAsset(list, k === "stx" ? null : Number(k))?.symbol ?? k, ...ops }));
      return { network: NETWORK, relayer: q.relayer, fees };
    }),
  );

program
  .command("get-history")
  .description("Private operations, newest first (status pending / confirmed / failed). Requires an unlocked wallet.")
  .option("--limit <n>", "How many entries (default 20)", "20")
  .action(
    run(async (opts: { limit: string }) => {
      const limit = Number(opts.limit);
      if (!Number.isInteger(limit) || limit < 1) throw invalid("--limit must be a positive whole number");
      const { client } = await walletClient();
      await client.sync();
      const history = await Promise.all(client.history().slice(0, limit).map((h) => historyView(client, h)));
      return { network: NETWORK, history };
    }),
  );

// ---- write -----------------------------------------------------------------

program
  .command("deposit")
  .description("Deposit from the active wallet's Stacks account into a new private note. The protocol fee is added on top; the network fee is capped. Requires an unlocked wallet.")
  .requiredOption("--amount <base>", "Amount in base units (micro-STX for STX, satoshis for sBTC)")
  .option("--asset <symbol>", "STX (default), sBTC, or another symbol from get-assets")
  .action(
    run(async (opts: { amount: string; asset?: string }) => {
      const amount = baseUnits(opts.amount);
      const { client, account, stacks } = await walletClient(checkDepositFunds);
      const a = await assetNamed(client, opts.asset);
      const signer = depositSigner(account, client.cfg, stacks);
      return { ...(await operate(client, "deposit", () => client.shield(amount, a.asset, account.address, signer, progress))), from: account.address };
    }),
  );

program
  .command("pay")
  .description("Pay exactly --amount privately to a shielded address, from any notes (splits and merges are planned automatically; each step pays the relayer fee). Requires an unlocked wallet.")
  .requiredOption("--recipient <address>", "Shielded address (zsp1... on mainnet, zst1... on testnet)")
  .requiredOption("--amount <base>", "Amount in base units")
  .option("--asset <symbol>", "STX (default) or a symbol from get-assets")
  .action(
    run(async (opts: { recipient: string; amount: string; asset?: string }) => {
      const amount = baseUnits(opts.amount);
      const { client } = await walletClient();
      const to = shieldedAddress(client, opts.recipient);
      const a = await assetNamed(client, opts.asset);
      await wakeRelayers(client.cfg);
      return operate(client, "pay", () => client.pay(to, amount, a.asset, progress));
    }),
  );

program
  .command("send-note")
  .description("Send one whole note to a shielded address; the recipient gets its value minus the relayer fee. Requires an unlocked wallet.")
  .requiredOption("--note <id>", "Note id from get-notes (a unique prefix of 8+ characters works)")
  .requiredOption("--recipient <address>", "Shielded address")
  .action(
    run(async (opts: { note: string; recipient: string }) => {
      const { client } = await walletClient();
      const to = shieldedAddress(client, opts.recipient);
      await Promise.all([client.sync(), wakeRelayers(client.cfg)]);
      const note = noteId(client, opts.note);
      return operate(client, "send-note", () => client.send(note, to, progress));
    }),
  );

program
  .command("split")
  .description("Split a note into --amount and the rest (minus the relayer fee), both yours. Requires an unlocked wallet.")
  .requiredOption("--note <id>", "Note id from get-notes")
  .requiredOption("--amount <base>", "Value of the first new note, in base units")
  .action(
    run(async (opts: { note: string; amount: string }) => {
      const amount = baseUnits(opts.amount);
      const { client } = await walletClient();
      await Promise.all([client.sync(), wakeRelayers(client.cfg)]);
      const note = noteId(client, opts.note);
      return operate(client, "split", () => client.split(note, amount, progress));
    }),
  );

program
  .command("merge")
  .description("Merge two notes of the same asset into one (minus the relayer fee). Requires an unlocked wallet.")
  .requiredOption("--note <id>", "First note id")
  .requiredOption("--other <id>", "Second note id")
  .action(
    run(async (opts: { note: string; other: string }) => {
      const { client } = await walletClient();
      await Promise.all([client.sync(), wakeRelayers(client.cfg)]);
      const ids: [string, string] = [noteId(client, opts.note), noteId(client, opts.other)];
      if (ids[0] === ids[1]) throw invalid("merge needs two different notes");
      return operate(client, "merge", () => client.merge(ids, progress));
    }),
  );

program
  .command("withdraw")
  .description("Withdraw one whole note to a public Stacks address (minus the protocol and relayer fees). Split first to withdraw part of a note. Requires an unlocked wallet.")
  .requiredOption("--note <id>", "Note id from get-notes")
  .requiredOption("--recipient <address>", "Stacks address (SP... on mainnet, ST... on testnet)")
  .action(
    run(async (opts: { note: string; recipient: string }) => {
      const to = stacksPrincipal(opts.recipient);
      const { client } = await walletClient();
      await Promise.all([client.sync(), wakeRelayers(client.cfg)]);
      const note = noteId(client, opts.note);
      return operate(client, "withdraw", () => client.withdraw(note, to, progress));
    }),
  );

await program.parseAsync(process.argv);
