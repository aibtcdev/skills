import { describe, expect, test } from "bun:test";
import {
  simulateCross,
  insertOffer,
  sizeArb,
  quoteLocal,
  toMicro,
  fmt,
  askFor,
  atOrBelowPar,
  type BookState,
  type Offer,
  type Pool,
} from "./mia-fair-book.ts";

const PAR = 204249n; // 2,042.49 STX per 1M MIA
const M = 1000000n;

function state(offers: Offer[], bookUstx: bigint, vaultPendingUstx = 0n): BookState {
  return {
    paused: false,
    par: PAR,
    calculatedPar: PAR,
    minDeposit: 10000n * M,
    bookUstx,
    vaultPendingUstx,
    totalBurned: 0n,
    totalSpent: 0n,
    offers,
  };
}

// ALEX STX/MIA pool as read on 2026-12-10 (about 10,653 STX / 9.906M MIA, 8 decimals)
const pool: Pool = {
  x: 10653n * 100000000n,
  y: 9906000n * 100000000n,
  feeRateX: 500000n,
  threshold: 0n,
  maxIn: 60000000n,
  maxOut: 60000000n,
};

describe("units", () => {
  test("toMicro / fmt round-trip", () => {
    expect(toMicro("10000")).toBe(10000000000n);
    expect(toMicro("0.000001")).toBe(1n);
    expect(fmt(2042490000n)).toBe("2042.49");
    expect(() => toMicro("1.0000001")).toThrow();
    expect(() => toMicro("-1")).toThrow();
  });
  test("par check matches ccd015 at-or-below-par?", () => {
    const a = 1000000n * M; // 1M MIA
    expect(askFor(state([], 0n), a, 0n)).toBe(2042490000n);
    expect(atOrBelowPar(state([], 0n), a, 2042490000n)).toBe(true);
    expect(atOrBelowPar(state([], 0n), a, 2042490001n)).toBe(false);
  });
});

describe("insert-step replay", () => {
  const o = (owner: string, mia: bigint, stx: bigint): Offer => ({ owner, amount: mia * M, ustx: stx * M });
  test("strictly cheaper goes ahead; ties keep arrival order", () => {
    const book = [o("A", 100000n, 200n), o("B", 100000n, 204n)];
    expect(insertOffer(book, o("C", 100000n, 204n)).book.map((x) => x.owner)).toEqual(["A", "B", "C"]);
    expect(insertOffer(book, o("C", 100000n, 203n)).book.map((x) => x.owner)).toEqual(["A", "C", "B"]);
  });
  test("full book evicts the worst only for a strictly better price", () => {
    const book = Array.from({ length: 50 }, (_, i) => o(`S${i}`, 100000n, 150n + BigInt(i)));
    expect(insertOffer(book, o("N", 100000n, 199n)).rejected).toBe(true);
    const r = insertOffer(book, o("N", 100000n, 198n));
    expect(r.evicted?.owner).toBe("S49");
    expect(r.book.length).toBe(50);
  });
});

describe("settle-step replay", () => {
  test("cheapest first, one partial fill, floor rounding, above-par skipped", () => {
    const s = state([], 0n);
    const offers: Offer[] = [
      { owner: "A", amount: 100000n * M, ustx: 150n * M },
      { owner: "X", amount: 100000n * M, ustx: 300n * M }, // above par (par value 204.249)
      { owner: "B", amount: 100000n * M, ustx: 200n * M },
      { owner: "C", amount: 100000n * M, ustx: 204n * M },
    ];
    const r = simulateCross(s, offers, 250n * M);
    expect(r.fills.map((f) => f.owner)).toEqual(["A", "B"]);
    expect(r.fills[1].partial).toBe(true);
    expect(r.fills[1].paidUstx).toBe(100n * M);
    expect(r.fills[1].miaBurned).toBe((100000n * M * 100n * M) / (200n * M));
    expect(r.spentUstx).toBe(250n * M);
  });
});

describe("arb sizing", () => {
  test("never sizes past the room left by cheaper offers", () => {
    const ahead: Offer = { owner: "A", amount: 100000n * M, ustx: 190n * M };
    const s = state([ahead], 1000n * M, 500n * M);
    const z = sizeArb(s, pool, 5000n * M, 1n);
    expect(z.ahead).toBe(190n * M);
    expect(z.room).toBe(1310n * M);
    const mia = quoteLocal(pool, z.maxFillUstx)!;
    expect(askFor(s, mia, 1n)).toBeLessThanOrEqual(z.room);
    const more = quoteLocal(pool, z.maxFillUstx + 1000n);
    expect(more === null || askFor(s, more, 1n) > z.room).toBe(true);
    expect(z.bestUstx).toBeLessThanOrEqual(z.maxFillUstx);
    const best = quoteLocal(pool, z.bestUstx)!;
    expect(askFor(s, best, 1n)).toBeGreaterThan(z.bestUstx); // profitable at ~half of par
  });
  test("offers at exactly par do not count ahead of a 1 bp undercut", () => {
    const atPar: Offer = { owner: "P", amount: 100000n * M, ustx: (100000n * M * PAR) / 100000000n };
    const z = sizeArb(state([atPar], 1000n * M), pool, 5000n * M, 1n);
    expect(z.ahead).toBe(0n);
    expect(sizeArb(state([atPar], 1000n * M), pool, 5000n * M, 0n).ahead).toBe(atPar.ustx);
  });
  test("no room means no size", () => {
    const big: Offer = { owner: "A", amount: 1000000n * M, ustx: 1500n * M };
    expect(sizeArb(state([big], 1000n * M), pool, 5000n * M, 1n).bestUstx).toBe(0n);
  });
});
