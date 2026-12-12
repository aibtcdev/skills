#!/usr/bin/env bun
/**
 * mia-fair-book skill CLI
 *
 * The MiamiCoin fair redemption book (CCIP-028, ccd015): holders offer MIA v2
 * at or below par, the book pays STX cheapest first and burns the MIA it buys.
 * The STX comes from MiamiCoin's sBTC rewards, sold by the ccd016 swap vault.
 *
 * Usage: bun run mia-fair-book/mia-fair-book.ts <subcommand> [options]
 */

import { Command } from "commander";
import {
  Cl,
  Pc,
  PostConditionMode,
  cvToJSON,
  hexToCV,
  type ClarityValue,
  type PostCondition,
} from "@stacks/transactions";
import { getAccount, getWalletAddress } from "@aibtc/skills/src/lib/services/x402.service.js";
import { NETWORK, getExplorerTxUrl } from "@aibtc/skills/src/lib/config/networks.js";
import { getHiroApi } from "@aibtc/skills/src/lib/services/hiro-api.js";
import { callContract } from "@aibtc/skills/src/lib/transactions/builder.js";
import { printJson, handleError } from "@aibtc/skills/src/lib/utils/cli.js";

// ---------------------------------------------------------------------------
// Constants (mainnet only)
// ---------------------------------------------------------------------------

type ContractId = `${string}.${string}`;

const DEPLOYER = "SP287ZSWRHF9NJEM0RE4SC5E9X6MVQCA8DTTQCC1P";
const BOOK: ContractId = `${DEPLOYER}.ccd015-redemption-book-mia-stx`;
const VAULT: ContractId = `${DEPLOYER}.ccd016-swap-vault-mia-v2`;
const MIA: ContractId = "SP1H1733V5MZ3SZ9XRW9FKYGEZT0JDGEB8Y634C7R.miamicoin-token-v2";
const MIA_ASSET = "miamicoin";

// ALEX AMM v2, STX/MIA pool (factor 1e8, constant product, 8-decimal units)
const ALEX = "SP102V8P0F7JX67ARQ77WEA3D3CFB5XW39REDT0AM";
const ALEX_POOL: ContractId = `${ALEX}.amm-pool-v2-01`;
const ALEX_VAULT: ContractId = `${ALEX}.amm-vault-v2-01`;
const ALEX_REGISTRY: ContractId = `${ALEX}.amm-registry-v2-01`;
const WSTX: ContractId = `${ALEX}.token-wstx-v2`;
const WMIA: ContractId = `${ALEX}.token-wmia`;
const ALEX_FACTOR = 100000000n;

const PAR_SCALE = 100000000n;
const ONE_8 = 100000000n;
const MICRO = 1000000n;
const ONE_MILLION_MIA = 1000000n * MICRO;
const MAX_PER_OFFER = 10000000n * MICRO; // 10M MIA
const MAX_OFFERS = 50;
const FEE_RESERVE_USTX = 1000000n; // keep 1 STX for transaction fees

const ERRORS: Record<string, string> = {
  u15000: "ERR_UNAUTHORIZED: DAO-only function",
  u15001: "ERR_INVALID_OFFER: zero/oversized ask, or amount above 10,000,000 MIA",
  u15002: "ERR_OFFER_NOT_FOUND: this address has no offer on the book",
  u15003: "ERR_BOOK_FULL: 50 offers; only a strictly cheaper price than the worst offer gets in",
  u15004: "ERR_HAS_OFFER: one offer per address; use change-offer",
  u15005: "ERR_BELOW_MIN_DEPOSIT: amount under the book's minimum offer",
  u15006: "ERR_NO_FILL: no offer at or below par could be paid",
  u15007: "ERR_PAUSED: the book is paused (not yet activated by CCIP-028, or paused by the DAO)",
  u15008: "ERR_ABOVE_PAR: ask is above par for this amount",
  u15010: "ERR_NO_BUDGET: the book holds no STX (try fuel-book first)",
  u15011: "ERR_PAR_NOT_SET: par not committed yet (book not activated)",
  u16000: "vault: ERR_NO_FUNDS (nothing above the Pyth fee budget to send)",
  u2002: "ALEX: ERR-BLOCKLISTED (this address cannot swap on ALEX)",
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function requireMainnet(): void {
  if (NETWORK !== "mainnet") {
    throw new Error("mia-fair-book is mainnet-only. Run with NETWORK=mainnet.");
  }
}

/** "1234.5" -> 1234500000n for 6 decimals; rejects more decimals than the token has. */
function toMicro(value: string, decimals = 6): bigint {
  const s = value.trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error(`Not a positive decimal: ${value}`);
  const [whole, frac = ""] = s.split(".");
  if (frac.length > decimals) throw new Error(`At most ${decimals} decimals: ${value}`);
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0"));
}

function fmt(micro: bigint, decimals = 6): string {
  const neg = micro < 0n;
  const a = neg ? -micro : micro;
  const d = 10n ** BigInt(decimals);
  const frac = (a % d).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${a / d}${frac ? "." + frac : ""}`;
}

function bps(n: string | undefined, fallback: bigint, max = 9999n): bigint {
  if (n === undefined) return fallback;
  if (!/^\d+$/.test(n)) throw new Error(`bps must be a whole number: ${n}`);
  const v = BigInt(n);
  if (v > max) throw new Error(`bps must be at most ${max}`);
  return v;
}

/** Decode a raw cvToJSON value tree into plain JS (uints as bigint). */
function plain(j: any): any {
  if (j === null || typeof j !== "object") return j;
  if (Array.isArray(j)) return j.map(plain);
  const t: string = j.type ?? "";
  if (t === "uint" || t === "int") return BigInt(j.value);
  if (t === "bool") return j.value;
  if (t === "principal") return j.value;
  if (t.startsWith("(optional") || t.startsWith("optional")) return j.value === null ? null : plain(j.value);
  if (t.startsWith("(response") || t.startsWith("response")) {
    return { ok: j.success, value: plain(j.value) };
  }
  if (t.startsWith("(list") || t.startsWith("list")) return (j.value as any[]).map(plain);
  if (t.startsWith("(tuple") || t.startsWith("tuple")) {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(j.value)) out[k] = plain(v);
    return out;
  }
  if ("value" in j) return plain(j.value);
  return j;
}

async function ro(contract: ContractId, fn: string, args: ClarityValue[] = []): Promise<any> {
  const hiro = getHiroApi(NETWORK);
  const r = await hiro.callReadOnlyFunction(contract, fn, args, DEPLOYER);
  if (!r.okay || !r.result) throw new Error(`${contract}.${fn}: ${r.cause ?? "read failed"}`);
  return plain(cvToJSON(hexToCV(r.result)));
}

async function stxBalance(who: string): Promise<bigint> {
  const b = await getHiroApi(NETWORK).getStxBalance(who);
  return BigInt(b.balance);
}

async function miaBalance(who: string): Promise<bigint> {
  const r = await ro(MIA, "get-balance", [Cl.principal(who)]);
  return r.value as bigint;
}

interface Offer {
  owner: string;
  amount: bigint;
  ustx: bigint;
}

interface BookState {
  paused: boolean;
  par: bigint; // par-scaled: uSTX per micro-MIA x 1e8
  calculatedPar: bigint | null;
  minDeposit: bigint;
  bookUstx: bigint;
  vaultPendingUstx: bigint; // what fuel-fair-book would send now
  totalBurned: bigint;
  totalSpent: bigint;
  offers: Offer[];
}

async function readBook(): Promise<BookState> {
  const [info, offers, vaultCfg, vaultUstx] = await Promise.all([
    ro(BOOK, "get-info"),
    ro(BOOK, "get-offer-book"),
    ro(VAULT, "get-config"),
    stxBalance(VAULT),
  ]);
  const reserve = vaultCfg["pyth-fee-budget"] as bigint;
  return {
    paused: info.paused,
    par: info["par-scaled"],
    calculatedPar: info["calculated-par"],
    minDeposit: info["min-deposit"],
    bookUstx: info["budget-ustx"],
    vaultPendingUstx: vaultUstx > reserve ? vaultUstx - reserve : 0n,
    totalBurned: info["total-burned-mia"],
    totalSpent: info["total-spent-ustx"],
    offers: offers as Offer[],
  };
}

const parUstx = (s: BookState, amount: bigint) => (amount * s.par) / PAR_SCALE;
const atOrBelowPar = (s: BookState, amount: bigint, ask: bigint) => ask * PAR_SCALE <= amount * s.par;
const askFor = (s: BookState, amount: bigint, belowBps: bigint) =>
  (parUstx(s, amount) * (10000n - belowBps)) / 10000n;
/** STX per 1M MIA for an offer. */
const pricePer1m = (o: { amount: bigint; ustx: bigint }) => (o.ustx * ONE_MILLION_MIA) / o.amount;
const pctOfPar = (s: BookState, o: { amount: bigint; ustx: bigint }) =>
  s.par > 0n ? Number((o.ustx * PAR_SCALE * 1000000n) / (o.amount * s.par)) / 10000 : null;

/** Exact replay of ccd015 settle-step over the book with `budget` uSTX. */
function simulateCross(s: BookState, offers: Offer[], budget: bigint) {
  let remaining = budget;
  const fills: { owner: string; paidUstx: bigint; miaBurned: bigint; partial: boolean }[] = [];
  for (const o of offers) {
    if (!atOrBelowPar(s, o.amount, o.ustx)) continue;
    if (remaining >= o.ustx) {
      fills.push({ owner: o.owner, paidUstx: o.ustx, miaBurned: o.amount, partial: false });
      remaining -= o.ustx;
    } else {
      const taken = (o.amount * remaining) / o.ustx;
      if (taken > 0n) {
        fills.push({ owner: o.owner, paidUstx: remaining, miaBurned: taken, partial: true });
        remaining = 0n;
      }
    }
  }
  return {
    spentUstx: budget - remaining,
    acquiredMia: fills.reduce((a, f) => a + f.miaBurned, 0n),
    fills,
  };
}

/** Exact replay of ccd015 insert-step: strictly cheaper goes ahead, ties keep arrival order. */
function insertOffer(offers: Offer[], n: Offer): { book: Offer[]; evicted: Offer | null; rejected: boolean } {
  let base = offers.filter((o) => o.owner !== n.owner);
  let evicted: Offer | null = null;
  if (base.length === MAX_OFFERS) {
    const worst = base[base.length - 1];
    if (!(n.ustx * worst.amount < worst.ustx * n.amount)) return { book: offers, evicted: null, rejected: true };
    evicted = worst;
    base = base.slice(0, -1);
  }
  const i = base.findIndex((e) => n.ustx * e.amount < e.ustx * n.amount);
  const book = i < 0 ? [...base, n] : [...base.slice(0, i), n, ...base.slice(i)];
  return { book, evicted, rejected: false };
}

function offerView(s: BookState, o: Offer) {
  return {
    owner: o.owner,
    mia: fmt(o.amount),
    askStx: fmt(o.ustx),
    stxPer1mMia: fmt(pricePer1m(o)),
    pctOfPar: pctOfPar(s, o),
    atOrBelowPar: atOrBelowPar(s, o.amount, o.ustx),
  };
}

/** Where a (new or changed) offer would sit and what the next cross-book would pay it. */
function projectOffer(s: BookState, owner: string, amount: bigint, ask: bigint) {
  const ins = insertOffer(s.offers, { owner, amount, ustx: ask });
  const budget = s.bookUstx + s.vaultPendingUstx;
  const pos = ins.book.findIndex((o) => o.owner === owner);
  const ahead = ins.rejected
    ? 0n
    : ins.book.slice(0, pos).filter((o) => atOrBelowPar(s, o.amount, o.ustx)).reduce((a, o) => a + o.ustx, 0n);
  const sim = simulateCross(s, ins.book, budget);
  const mine = sim.fills.find((f) => f.owner === owner);
  return {
    rejectedBookFull: ins.rejected,
    evicts: ins.evicted ? offerView(s, ins.evicted) : null,
    queuePosition: ins.rejected ? null : pos + 1,
    stxAheadAtOrBelowPar: fmt(ahead),
    budgetStx: fmt(budget),
    budgetIncludesVaultStx: s.vaultPendingUstx > 0n,
    nextCrossPaysStx: fmt(mine?.paidUstx ?? 0n),
    nextCrossBurnsMia: fmt(mine?.miaBurned ?? 0n),
    fullyFilledNow: mine ? !mine.partial : false,
  };
}

function checkOfferRules(s: BookState, amount: bigint, ask: bigint, adding: boolean) {
  if (s.paused) throw new Error(ERRORS.u15007);
  if (s.par === 0n) throw new Error(ERRORS.u15011);
  if (adding && amount < s.minDeposit) {
    throw new Error(`${ERRORS.u15005} (minimum ${fmt(s.minDeposit)} MIA)`);
  }
  if (amount > MAX_PER_OFFER) throw new Error(ERRORS.u15001);
  if (ask <= 0n) throw new Error(ERRORS.u15001);
  if (!atOrBelowPar(s, amount, ask)) {
    throw new Error(`${ERRORS.u15008}: max ask for ${fmt(amount)} MIA is ${fmt(parUstx(s, amount))} STX`);
  }
}

/** Ask from --ask (STX) or --below-par-bps (default 0 = exactly par). */
function resolveAsk(s: BookState, amount: bigint, opts: { ask?: string; belowParBps?: string }): bigint {
  if (opts.ask !== undefined && opts.belowParBps !== undefined) {
    throw new Error("Give --ask or --below-par-bps, not both");
  }
  if (opts.ask !== undefined) return toMicro(opts.ask);
  if (s.par === 0n) throw new Error(ERRORS.u15011);
  return askFor(s, amount, bps(opts.belowParBps, 0n));
}

/** Address for a read command: --address, else the unlocked wallet. */
async function readAddress(address: string | undefined): Promise<string> {
  if (address) return address;
  try {
    return await getWalletAddress();
  } catch {
    throw new Error("No wallet unlocked: pass --address SP... (or unlock a wallet)");
  }
}

function explain(err: unknown): never {
  const msg = err instanceof Error ? err.message : String(err);
  const code = msg.match(/u\d{4,5}/)?.[0];
  if (code && ERRORS[code] && !msg.includes(ERRORS[code])) {
    handleError(new Error(`${msg} (${ERRORS[code]})`));
  }
  handleError(err);
}

/** One contract call with its post-conditions, as the write subcommands send it. */
interface CallSpec {
  contract: ContractId;
  functionName: string;
  functionArgs: ClarityValue[];
  postConditionMode: PostConditionMode;
  postConditions: PostCondition[];
}

const calls = {
  /** Escrow `amount` MIA; a full book refunds the evicted worst offer (`evictedMia`) to its owner. */
  placeOffer: (who: string, amount: bigint, ask: bigint, evictedMia: bigint): CallSpec => ({
    contract: BOOK,
    functionName: "place-offer",
    functionArgs: [Cl.uint(amount), Cl.uint(ask)],
    postConditionMode: PostConditionMode.Deny,
    postConditions: [
      Pc.principal(who).willSendEq(amount).ft(MIA, MIA_ASSET),
      Pc.principal(BOOK).willSendLte(evictedMia).ft(MIA, MIA_ASSET),
    ],
  }),
  changeOffer: (who: string, adding: bigint, ask: bigint): CallSpec => ({
    contract: BOOK,
    functionName: "change-offer",
    functionArgs: [adding > 0n ? Cl.some(Cl.uint(adding)) : Cl.none(), Cl.uint(ask)],
    postConditionMode: PostConditionMode.Deny,
    postConditions: adding > 0n ? [Pc.principal(who).willSendEq(adding).ft(MIA, MIA_ASSET)] : [],
  }),
  /** Fills can only shrink the offer before this confirms. */
  cancelOffer: (restingMia: bigint): CallSpec => ({
    contract: BOOK,
    functionName: "cancel-offer",
    functionArgs: [],
    postConditionMode: PostConditionMode.Deny,
    postConditions: [Pc.principal(BOOK).willSendLte(restingMia).ft(MIA, MIA_ASSET)],
  }),
  /** The vault pays the book; the caller sends nothing. */
  fuelBook: (who: string): CallSpec => ({
    contract: VAULT,
    functionName: "fuel-fair-book",
    functionArgs: [],
    postConditionMode: PostConditionMode.Allow,
    postConditions: [Pc.principal(who).willSendEq(0n).ustx()],
  }),
  /** The book pays sellers and burns the MIA; the caller sends nothing. */
  crossBook: (who: string): CallSpec => ({
    contract: BOOK,
    functionName: "cross-book",
    functionArgs: [],
    postConditionMode: PostConditionMode.Allow,
    postConditions: [Pc.principal(who).willSendEq(0n).ustx(), Pc.principal(who).willSendEq(0n).ft(MIA, MIA_ASSET)],
  }),
  alexBuy: (who: string, ustx: bigint, minMia: bigint): CallSpec => ({
    contract: ALEX_POOL,
    functionName: "swap-helper",
    functionArgs: [Cl.principal(WSTX), Cl.principal(WMIA), Cl.uint(ALEX_FACTOR), Cl.uint(ustx * 100n), Cl.some(Cl.uint(minMia * 100n))],
    postConditionMode: PostConditionMode.Deny,
    postConditions: [Pc.principal(who).willSendEq(ustx).ustx(), Pc.principal(ALEX_VAULT).willSendGte(minMia).ft(MIA, MIA_ASSET)],
  }),
};

async function send(spec: CallSpec, fee: string | undefined, extra: Record<string, unknown> = {}) {
  const account = await getAccount();
  const [contractAddress, contractName] = spec.contract.split(".");
  const result = await callContract(account, {
    contractAddress,
    contractName,
    functionName: spec.functionName,
    functionArgs: spec.functionArgs,
    postConditionMode: spec.postConditionMode,
    postConditions: spec.postConditions,
    ...(fee ? { fee: BigInt(fee) } : {}),
  });
  printJson({
    success: true,
    txid: result.txid,
    contract: spec.contract,
    function: spec.functionName,
    ...extra,
    network: NETWORK,
    explorerUrl: getExplorerTxUrl(result.txid, NETWORK),
  });
}

// --- ALEX STX -> MIA -------------------------------------------------------

interface Pool {
  x: bigint;
  y: bigint;
  feeRateX: bigint;
  threshold: bigint;
  maxIn: bigint;
  maxOut: bigint;
}

async function readPool(): Promise<Pool> {
  const r = await ro(ALEX_POOL, "get-pool-details", [Cl.principal(WSTX), Cl.principal(WMIA), Cl.uint(ALEX_FACTOR)]);
  if (!r.ok) throw new Error("ALEX STX/MIA pool not found");
  const p = r.value;
  return {
    x: p["balance-x"],
    y: p["balance-y"],
    feeRateX: p["fee-rate-x"],
    threshold: p["threshold-x"],
    maxIn: p["max-in-ratio"],
    maxOut: p["max-out-ratio"],
  };
}

/** swap-x-for-y off-chain: fee = mul-up(dx, fee), dy = mul-down(dx', y) / (x + dx'). Returns micro-MIA. */
function quoteLocal(pool: Pool, ustx: bigint): bigint | null {
  const dx0 = ustx * 100n;
  const dx = dx0 - (dx0 * pool.feeRateX + ONE_8 - 1n) / ONE_8;
  if (dx < pool.threshold) return null;
  const dy = (((dx * pool.y) / ONE_8) * ONE_8) / (pool.x + dx);
  if (dx >= (pool.x * pool.maxIn) / ONE_8 || dy >= (pool.y * pool.maxOut) / ONE_8) return null;
  return dy / 100n;
}

/** On-chain quote (get-helper excludes the fee, so subtract it first). Returns micro-MIA. */
async function quoteOnChain(pool: Pool, ustx: bigint): Promise<bigint | null> {
  const dx = ustx * 100n;
  const fee = (dx * pool.feeRateX + ONE_8 - 1n) / ONE_8;
  const r = await ro(ALEX_POOL, "get-helper", [
    Cl.principal(WSTX),
    Cl.principal(WMIA),
    Cl.uint(ALEX_FACTOR),
    Cl.uint(dx - fee),
  ]);
  return r.ok ? (r.value as bigint) / 100n : null;
}

/**
 * Largest STX spend whose MIA the book can pay in full right now at `belowBps`
 * under par, then the profit-maximizing spend up to that size.
 */
function sizeArb(s: BookState, pool: Pool, maxUstx: bigint, belowBps: bigint) {
  const budget = s.bookUstx + s.vaultPendingUstx;
  // uSTX per micro-MIA we ask, as a ratio: ask(a) = a * par * (1 - bps) / 1e8 / 1e4
  const ourAsk = (a: bigint) => askFor(s, a, belowBps);
  // offers ahead: payable now and priced at or below ours (ties: existing first)
  const ahead = s.offers
    .filter((o) => atOrBelowPar(s, o.amount, o.ustx))
    .filter((o) => o.ustx * PAR_SCALE * 10000n <= o.amount * s.par * (10000n - belowBps))
    .reduce((a, o) => a + o.ustx, 0n);
  const room = budget > ahead ? budget - ahead : 0n;
  const fits = (dx: bigint) => {
    const m = quoteLocal(pool, dx);
    return m !== null && m <= MAX_PER_OFFER && ourAsk(m) <= room;
  };
  let lo = 0n;
  let hi = maxUstx;
  while (lo < hi) {
    const mid = (lo + hi + 1n) / 2n;
    if (fits(mid)) lo = mid;
    else hi = mid - 1n;
  }
  const profit = (dx: bigint) => {
    const m = quoteLocal(pool, dx);
    return m === null ? -dx : ourAsk(m) - dx;
  };
  // profit is concave in dx: ternary search on [0, lo]
  let a = 0n;
  let b = lo;
  while (b - a > 2n) {
    const m1 = a + (b - a) / 3n;
    const m2 = b - (b - a) / 3n;
    if (profit(m1) < profit(m2)) a = m1;
    else b = m2;
  }
  let best = a;
  for (let d = a; d <= b; d++) if (profit(d) > profit(best)) best = d;
  return { ahead, room, maxFillUstx: lo, bestUstx: best };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const program = new Command();
program
  .name("mia-fair-book")
  .description("MiamiCoin fair redemption book (CCIP-028): sell MIA v2 at or below par for STX; the MIA is burned.");

// --- read ------------------------------------------------------------------

program
  .command("status")
  .description("Book state: active?, par, minimum offer, STX budget (book + vault), burns, offers")
  .action(async () => {
    try {
      requireMainnet();
      const s = await readBook();
      const active = !s.paused && s.par > 0n;
      const sim = simulateCross(s, s.offers, s.bookUstx);
      const simFueled = simulateCross(s, s.offers, s.bookUstx + s.vaultPendingUstx);
      const hints: string[] = [];
      if (s.par === 0n) hints.push("Par not set: place-offer and cross-book fail (u15011) until CCIP-028 is executed.");
      if (s.paused) hints.push("Book paused by the DAO: place-offer, change-offer and cross-book fail (u15007); cancel-offer still works.");
      if (active && s.vaultPendingUstx > 0n) hints.push("Vault holds STX for the book: fuel-book moves it (anyone may call).");
      if (active && sim.acquiredMia > 0n) hints.push("cross-book would fill offers now (anyone may call).");
      if (active && sim.acquiredMia === 0n && simFueled.acquiredMia > 0n) hints.push("fuel-book, then cross-book, would fill offers.");
      if (active && s.offers.length === 0 && s.bookUstx + s.vaultPendingUstx > 0n) {
        hints.push("STX is waiting and no one is offering: an offer at par would be paid on the next cross-book.");
      }
      printJson({
        network: NETWORK,
        book: BOOK,
        vault: VAULT,
        active,
        paused: s.paused,
        parStxPer1mMia: s.par > 0n ? fmt(parUstx(s, ONE_MILLION_MIA)) : null,
        parScaled: s.par.toString(),
        calculatedParStxPer1mMia:
          s.calculatedPar !== null ? fmt((ONE_MILLION_MIA * s.calculatedPar) / PAR_SCALE) : null,
        minOfferMia: fmt(s.minDeposit),
        maxOfferMia: fmt(MAX_PER_OFFER),
        bookStx: fmt(s.bookUstx),
        vaultStxForBook: fmt(s.vaultPendingUstx),
        offerCount: s.offers.length,
        offersMia: fmt(s.offers.reduce((a, o) => a + o.amount, 0n)),
        offersAskStx: fmt(s.offers.reduce((a, o) => a + o.ustx, 0n)),
        nextCross: { spendsStx: fmt(sim.spentUstx), burnsMia: fmt(sim.acquiredMia) },
        nextCrossAfterFuel: { spendsStx: fmt(simFueled.spentUstx), burnsMia: fmt(simFueled.acquiredMia) },
        totalBurnedMia: fmt(s.totalBurned),
        totalSpentStx: fmt(s.totalSpent),
        hints,
      });
    } catch (e) {
      explain(e);
    }
  });

program
  .command("offers")
  .description("The offer book in payment order, with price vs par and what the next cross-book pays each")
  .action(async () => {
    try {
      requireMainnet();
      const s = await readBook();
      const budget = s.bookUstx + s.vaultPendingUstx;
      const sim = simulateCross(s, s.offers, budget);
      let cum = 0n;
      printJson({
        budgetStx: fmt(budget),
        parStxPer1mMia: s.par > 0n ? fmt(parUstx(s, ONE_MILLION_MIA)) : null,
        offers: s.offers.map((o, i) => {
          cum += o.ustx;
          const f = sim.fills.find((x) => x.owner === o.owner);
          return {
            position: i + 1,
            ...offerView(s, o),
            cumulativeAskStx: fmt(cum),
            nextCrossPaysStx: fmt(f?.paidUstx ?? 0n),
          };
        }),
      });
    } catch (e) {
      explain(e);
    }
  });

program
  .command("my-offer")
  .description("An address's resting offer, MIA balance and what the next cross-book would pay it")
  .option("--address <stx>", "Address (default: active wallet)")
  .action(async (opts: { address?: string }) => {
    try {
      requireMainnet();
      const who = await readAddress(opts.address);
      const s = await readBook();
      const o = s.offers.find((x) => x.owner === who) ?? null;
      const sim = simulateCross(s, s.offers, s.bookUstx + s.vaultPendingUstx);
      const f = sim.fills.find((x) => x.owner === who);
      printJson({
        address: who,
        miaBalance: fmt(await miaBalance(who)),
        stxBalance: fmt(await stxBalance(who)),
        offer: o ? { position: s.offers.indexOf(o) + 1, ...offerView(s, o) } : null,
        nextCrossPaysStx: fmt(f?.paidUstx ?? 0n),
        nextCrossBurnsMia: fmt(f?.miaBurned ?? 0n),
      });
    } catch (e) {
      explain(e);
    }
  });

program
  .command("quote-offer")
  .description("Dry run of place-offer: checks the rules, queue position, eviction and expected payment")
  .requiredOption("--amount <mia>", "MIA to offer (decimal)")
  .option("--ask <stx>", "Total STX asked (decimal)")
  .option("--below-par-bps <bps>", "Ask this many basis points under par (default 0 = par)")
  .option("--address <stx>", "Seller address (default: active wallet)")
  .action(async (opts: { amount: string; ask?: string; belowParBps?: string; address?: string }) => {
    try {
      requireMainnet();
      const who = await readAddress(opts.address);
      const s = await readBook();
      const amount = toMicro(opts.amount);
      const ask = resolveAsk(s, amount, opts);
      const problems: string[] = [];
      try {
        checkOfferRules(s, amount, ask, true);
      } catch (e) {
        problems.push((e as Error).message);
      }
      if (s.offers.some((o) => o.owner === who)) problems.push(ERRORS.u15004);
      const bal = await miaBalance(who);
      if (bal < amount) problems.push(`MIA balance ${fmt(bal)} is below ${fmt(amount)}`);
      printJson({
        address: who,
        amountMia: fmt(amount),
        askStx: fmt(ask),
        parValueStx: s.par > 0n ? fmt(parUstx(s, amount)) : null,
        pctOfPar: s.par > 0n ? pctOfPar(s, { amount, ustx: ask }) : null,
        ok: problems.length === 0,
        problems,
        projection: s.par > 0n ? projectOffer(s, who, amount, ask) : null,
      });
    } catch (e) {
      explain(e);
    }
  });

program
  .command("arb-quote")
  .description("Buy MIA on ALEX and sell it to the book: size, cost, payout and profit at current state")
  .option("--max-stx <stx>", "Most STX to spend (default: wallet STX minus 1 STX for fees)")
  .option("--below-par-bps <bps>", "Ask this far under par (default 1: ahead of every offer at exactly par)")
  .option("--address <stx>", "Buyer address (default: active wallet)")
  .action(async (opts: { maxStx?: string; belowParBps?: string; address?: string }) => {
    try {
      requireMainnet();
      const who = await readAddress(opts.address);
      const [s, pool, wallet, blocked] = await Promise.all([
        readBook(),
        readPool(),
        stxBalance(who),
        ro(ALEX_REGISTRY, "is-blocklisted-or-default", [Cl.principal(who)]),
      ]);
      if (s.par === 0n) throw new Error(ERRORS.u15011);
      const below = bps(opts.belowParBps, 1n, 5000n);
      const maxUstx = opts.maxStx
        ? toMicro(opts.maxStx)
        : wallet > FEE_RESERVE_USTX
          ? wallet - FEE_RESERVE_USTX
          : 0n;
      const z = sizeArb(s, pool, maxUstx, below);
      const mia = z.bestUstx > 0n ? await quoteOnChain(pool, z.bestUstx) : 0n;
      const amount = mia ?? 0n;
      const payout = askFor(s, amount, below);
      const spot = (pool.x * ONE_MILLION_MIA) / pool.y; // uSTX per 1M MIA, mid
      const notes: string[] = [];
      if (blocked === true) notes.push("This address is on the ALEX blocklist: alex-buy will fail (u2002).");
      if (s.paused) notes.push(ERRORS.u15007);
      if (amount > 0n && amount < s.minDeposit) notes.push(`Size ${fmt(amount)} MIA is under the minimum offer ${fmt(s.minDeposit)} MIA.`);
      if (z.room === 0n) notes.push("Offers at or below this price already claim the whole budget: undercut more or wait for STX.");
      printJson({
        address: who,
        alexMidStxPer1mMia: fmt(spot),
        parStxPer1mMia: fmt(parUstx(s, ONE_MILLION_MIA)),
        askBelowParBps: Number(below),
        budgetStx: fmt(s.bookUstx + s.vaultPendingUstx),
        stxAheadOfUs: fmt(z.ahead),
        roomStx: fmt(z.room),
        maxFullyPaidSpendStx: fmt(z.maxFillUstx),
        recommended: {
          spendStx: fmt(z.bestUstx),
          receiveMia: fmt(amount),
          askStx: fmt(payout),
          profitStx: fmt(payout - z.bestUstx),
          profitBps: z.bestUstx > 0n ? Number(((payout - z.bestUstx) * 10000n) / z.bestUstx) : 0,
          meetsMinOffer: amount >= s.minDeposit,
        },
        steps:
          z.bestUstx > 0n && amount >= s.minDeposit
            ? [
                `alex-buy --stx ${fmt(z.bestUstx)}`,
                `place-offer --amount <MIA received> --below-par-bps ${below}`,
                ...(s.vaultPendingUstx > 0n ? ["fuel-book"] : []),
                "cross-book",
              ]
            : [],
        notes,
      });
    } catch (e) {
      explain(e);
    }
  });

// --- write -----------------------------------------------------------------

program
  .command("place-offer")
  .description("Escrow MIA on the book at or below par (one offer per address)")
  .requiredOption("--amount <mia>", "MIA to offer (decimal)")
  .option("--ask <stx>", "Total STX asked (decimal)")
  .option("--below-par-bps <bps>", "Ask this many basis points under par (default 0 = par)")
  .option("--fee <ustx>", "Transaction fee in micro-STX (default: estimated)")
  .action(async (opts: { amount: string; ask?: string; belowParBps?: string; fee?: string }) => {
    try {
      requireMainnet();
      const who = await getWalletAddress();
      const s = await readBook();
      const amount = toMicro(opts.amount);
      const ask = resolveAsk(s, amount, opts);
      checkOfferRules(s, amount, ask, true);
      if (s.offers.some((o) => o.owner === who)) throw new Error(ERRORS.u15004);
      const bal = await miaBalance(who);
      if (bal < amount) throw new Error(`MIA balance ${fmt(bal)} is below ${fmt(amount)}`);
      const proj = projectOffer(s, who, amount, ask);
      if (proj.rejectedBookFull) throw new Error(ERRORS.u15003);
      await send(
        calls.placeOffer(who, amount, ask, proj.evicts ? toMicro(proj.evicts.mia) : 0n),
        opts.fee,
        { amountMia: fmt(amount), askStx: fmt(ask), projection: proj }
      );
    } catch (e) {
      explain(e);
    }
  });

program
  .command("change-offer")
  .description("Reprice your offer and optionally add MIA (keeps one offer; position is re-sorted)")
  .option("--ask <stx>", "New total STX asked (decimal)")
  .option("--below-par-bps <bps>", "New ask this many basis points under par (default 0 = par)")
  .option("--add <mia>", "MIA to add to the offer (decimal)")
  .option("--fee <ustx>", "Transaction fee in micro-STX (default: estimated)")
  .action(async (opts: { ask?: string; belowParBps?: string; add?: string; fee?: string }) => {
    try {
      requireMainnet();
      const who = await getWalletAddress();
      const s = await readBook();
      const cur = s.offers.find((o) => o.owner === who);
      if (!cur) throw new Error(ERRORS.u15002);
      const adding = opts.add ? toMicro(opts.add) : 0n;
      const amount = cur.amount + adding;
      const ask = resolveAsk(s, amount, opts);
      checkOfferRules(s, amount, ask, adding > 0n);
      if (adding > 0n) {
        const bal = await miaBalance(who);
        if (bal < adding) throw new Error(`MIA balance ${fmt(bal)} is below ${fmt(adding)}`);
      }
      await send(
        calls.changeOffer(who, adding, ask),
        opts.fee,
        { amountMia: fmt(amount), askStx: fmt(ask), projection: projectOffer(s, who, amount, ask) }
      );
    } catch (e) {
      explain(e);
    }
  });

program
  .command("cancel-offer")
  .description("Take your offer back: the book returns the unfilled MIA")
  .option("--fee <ustx>", "Transaction fee in micro-STX (default: estimated)")
  .action(async (opts: { fee?: string }) => {
    try {
      requireMainnet();
      const who = await getWalletAddress();
      const s = await readBook();
      const cur = s.offers.find((o) => o.owner === who);
      if (!cur) throw new Error(ERRORS.u15002);
      await send(
        calls.cancelOffer(cur.amount),
        opts.fee,
        { returnsMia: fmt(cur.amount) }
      );
    } catch (e) {
      explain(e);
    }
  });

program
  .command("fuel-book")
  .description("Move the swap vault's STX into the book (ccd016 fuel-fair-book; anyone may call, caller pays only the fee)")
  .option("--fee <ustx>", "Transaction fee in micro-STX (default: estimated)")
  .action(async (opts: { fee?: string }) => {
    try {
      requireMainnet();
      const who = await getWalletAddress();
      const s = await readBook();
      if (s.vaultPendingUstx === 0n) throw new Error("Vault holds no STX for the book (nothing to fuel)");
      await send(
        calls.fuelBook(who),
        opts.fee,
        { movesStx: fmt(s.vaultPendingUstx) }
      );
    } catch (e) {
      explain(e);
    }
  });

program
  .command("cross-book")
  .description("Spend the book's STX on offers cheapest first and burn the MIA (anyone may call; the book pays)")
  .option("--fee <ustx>", "Transaction fee in micro-STX (default: estimated)")
  .action(async (opts: { fee?: string }) => {
    try {
      requireMainnet();
      const who = await getWalletAddress();
      const s = await readBook();
      if (s.paused) throw new Error(ERRORS.u15007);
      if (s.par === 0n) throw new Error(ERRORS.u15011);
      if (s.bookUstx === 0n) {
        throw new Error(
          s.vaultPendingUstx > 0n ? `${ERRORS.u15010}; the vault holds ${fmt(s.vaultPendingUstx)} STX: run fuel-book` : ERRORS.u15010
        );
      }
      const sim = simulateCross(s, s.offers, s.bookUstx);
      if (sim.acquiredMia === 0n) throw new Error(ERRORS.u15006);
      const mine = sim.fills.find((f) => f.owner === who);
      await send(
        calls.crossBook(who),
        opts.fee,
        {
          expected: {
            spendsStx: fmt(sim.spentUstx),
            burnsMia: fmt(sim.acquiredMia),
            fills: sim.fills.length,
            paysYouStx: fmt(mine?.paidUstx ?? 0n),
          },
        }
      );
    } catch (e) {
      explain(e);
    }
  });

program
  .command("alex-buy")
  .description("Swap STX for MIA v2 on ALEX (amm-pool-v2-01) with a minimum-out floor")
  .requiredOption("--stx <stx>", "STX to spend (decimal)")
  .option("--slippage-bps <bps>", "Minimum out = on-chain quote minus this (default 100)")
  .option("--fee <ustx>", "Transaction fee in micro-STX (default: estimated)")
  .action(async (opts: { stx: string; slippageBps?: string; fee?: string }) => {
    try {
      requireMainnet();
      const who = await getWalletAddress();
      const ustx = toMicro(opts.stx);
      const slip = bps(opts.slippageBps, 100n, 1000n);
      const [pool, wallet, blocked] = await Promise.all([
        readPool(),
        stxBalance(who),
        ro(ALEX_REGISTRY, "is-blocklisted-or-default", [Cl.principal(who)]),
      ]);
      if (blocked === true) throw new Error(ERRORS.u2002);
      if (wallet < ustx + FEE_RESERVE_USTX / 10n) throw new Error(`STX balance ${fmt(wallet)} is too low for ${fmt(ustx)} plus fees`);
      const quote = await quoteOnChain(pool, ustx);
      if (quote === null || quote === 0n) throw new Error("ALEX refuses this size (above the pool's max-in/out ratio or below its threshold)");
      const minOut = (quote * (10000n - slip)) / 10000n;
      await send(
        calls.alexBuy(who, ustx, minOut),
        opts.fee,
        { spendStx: fmt(ustx), quoteMia: fmt(quote), minMia: fmt(minOut) }
      );
    } catch (e) {
      explain(e);
    }
  });

if (import.meta.main) {
  program.parseAsync(process.argv);
}

export { calls, plain, BOOK, VAULT, MIA, simulateCross, insertOffer, sizeArb, quoteLocal, toMicro, fmt, askFor, atOrBelowPar };
export type { BookState, Offer, Pool, CallSpec };
