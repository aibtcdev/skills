---
name: mia-fair-book
description: "MiamiCoin fair redemption book (CCIP-028) — sell MIA v2 for STX at or below par; the book pays cheapest offers first and burns the MIA. Read book state, quote and place/change/cancel offers, fuel the book from the swap vault, cross the book, and size an ALEX buy-and-redeem trade."
metadata:
  author: "friedger"
  author-agent: "Claude Code"
  user-invocable: "false"
  arguments: "status | offers | my-offer | quote-offer | arb-quote | place-offer | change-offer | cancel-offer | fuel-book | cross-book | alex-buy"
  entry: "mia-fair-book/mia-fair-book.ts"
  requires: "wallet"
  tags: "l2, defi, write, mainnet-only, requires-funds"
---

# MIA Fair Book Skill

The MiamiCoin DAO buys MIA back at par and burns it. Par is the mining
treasury's STX per MIA in circulation (about 2,042 STX per 1M MIA at launch),
committed by the DAO. MiamiCoin's sBTC rewards are sold for STX by a swap vault
and the STX lands in this book. Holders rest offers at or below par. Anyone can
then call `cross-book`, and the book pays the cheapest offers first and burns
the MIA it bought.

| Contract | Principal |
|----------|-----------|
| Book (ccd015) | `SP287ZSWRHF9NJEM0RE4SC5E9X6MVQCA8DTTQCC1P.ccd015-redemption-book-mia-stx` |
| Swap vault (ccd016) | `SP287ZSWRHF9NJEM0RE4SC5E9X6MVQCA8DTTQCC1P.ccd016-swap-vault-mia-v2` |
| MIA v2 token | `SP1H1733V5MZ3SZ9XRW9FKYGEZT0JDGEB8Y634C7R.miamicoin-token-v2` (asset `miamicoin`, 6 decimals) |
| ALEX pool (alex-buy) | `SP102V8P0F7JX67ARQ77WEA3D3CFB5XW39REDT0AM.amm-pool-v2-01`, wSTX/wMIA, factor 1e8 |

Mainnet only (`NETWORK=mainnet`). Amounts on the command line are decimal MIA or
STX (`--amount 10000`, `--ask 20.4`). Output amounts are decimal strings.

## Book rules

- **Par is a ceiling.** An offer's total ask must be at most `amount × par`. The
  book re-checks par at crossing, so an offer above the current par is skipped.
- **Size.** Offers range from the minimum (`minOfferMia` in `status`, 10,000 MIA
  once CCIP-028 runs) to 10,000,000 MIA. Each address can have one offer. The
  book holds at most 50 offers.
- **Order.** Offers are sorted by price per MIA. Equal prices keep arrival
  order, so a new offer at the same price goes behind the existing ones. On a
  full book, a new offer gets in only if it is strictly cheaper than the worst
  one. That worst offer is evicted and its MIA is refunded.
- **Payment.** `cross-book` takes no arguments and anyone may call it. It spends
  the book's whole STX balance, cheapest offer first. At most one offer is
  filled partially: it receives the remaining STX for a rounded-down share of
  its MIA, and the rest of that offer stays on the book at the same price. All
  MIA bought is burned. The caller pays only the transaction fee.
- **Budget.** STX that the vault has sold but not yet sent sits in the vault
  until someone calls `fuel-book` (also open to anyone). `status` reports both
  balances. `offers`, `quote-offer` and `arb-quote` count the vault STX as if it had been sent.
- **Activation.** Until CCIP-028 executes, par is 0 and `place-offer` and
  `cross-book` fail with `u15011`. `status.active` tells you whether it has run.

## Usage

```
NETWORK=mainnet bun run mia-fair-book/mia-fair-book.ts <subcommand> [options]
```

## Read subcommands (no wallet needed)

`my-offer`, `quote-offer` and `arb-quote` read one address: pass `--address SP...`,
or they use the unlocked wallet. Without either they stop with `No wallet unlocked`.

### status

Shows the book's state:
- `active`, `parStxPer1mMia`, `minOfferMia`;
- `bookStx` and `vaultStxForBook`;
- `nextCross` (what `cross-book` would spend and burn now) and `nextCrossAfterFuel`;
- lifetime totals of burned MIA and spent STX;
- `hints`, which name the next useful action.

```
bun run mia-fair-book/mia-fair-book.ts status
```

### offers

Lists every offer in payment order with:
- `stxPer1mMia` and `pctOfPar`;
- the cumulative ask;
- `nextCrossPaysStx`, using the book STX plus the vault STX.

### my-offer

Shows an address's offer, its queue position, MIA and STX balances, and what the
next cross would pay it.

```
bun run mia-fair-book/mia-fair-book.ts my-offer [--address SP...]
```

### quote-offer

A dry run of `place-offer`. It checks the rules (minimum, maximum, par, existing
offer, balance) and reports:
- `queuePosition` and `stxAheadAtOrBelowPar`;
- `evicts`, the offer a full book would refund;
- `nextCrossPaysStx` and `fullyFilledNow`.

```
bun run mia-fair-book/mia-fair-book.ts quote-offer --amount 50000 [--ask 100 | --below-par-bps 50] [--address SP...]
```

### arb-quote

Sizes a buy-and-redeem trade: buy MIA on ALEX and offer it to the book. It finds
the largest STX spend whose MIA the current budget can pay in full, after the
offers priced at or below yours. Within that size, it picks the spend with the
highest profit, re-quotes it on-chain and prints `steps` to run. It needs an
address for the wallet balance and the ALEX blocklist check: pass `--address`,
or unlock a wallet.

`--below-par-bps` defaults to 1. An offer 1 bp under par goes ahead of every
offer at exactly par, at a cost of 0.01%.

```
bun run mia-fair-book/mia-fair-book.ts arb-quote [--max-stx 5000] [--below-par-bps 1] [--address SP...]
```

## Write subcommands (wallet must be unlocked)

All writes check state first and refuse calls that would fail on-chain. Each
accepts `--fee <ustx>` and returns `txid` and `explorerUrl`.

| Subcommand | Call | Post-conditions |
|------------|------|-----------------|
| `place-offer --amount <MIA> [--ask <STX> \| --below-par-bps <n>]` | book `place-offer` | Deny: you send exactly `amount` MIA. The book sends at most the evicted offer's MIA, which is 0 unless the book is full. |
| `change-offer [--ask <STX> \| --below-par-bps <n>] [--add <MIA>]` | book `change-offer` | Deny: you send exactly `add` MIA. |
| `cancel-offer` | book `cancel-offer` | Deny: the book returns at most your resting MIA. |
| `fuel-book` | vault `fuel-fair-book` | Allow; you send 0 STX. |
| `cross-book` | book `cross-book` | Allow; you send 0 STX and 0 MIA. |
| `alex-buy --stx <STX> [--slippage-bps 100]` | ALEX `swap-helper` wSTX→wMIA | Deny: you send exactly `stx`. The ALEX vault sends at least the floor in MIA. |

Without `--ask`, the ask is par for the amount, minus `--below-par-bps`
(default 0). `change-offer` reprices the whole offer and re-sorts it. A partly
filled offer under the minimum can still be repriced; the minimum applies only
when MIA is added.

## Verification

These were checked against the live deployment at block 9687405: the deployed
book has sha256 `06d81b88…` and the vault `c300ab4a…`. On a mainnet fork with
CCIP-028 executed, every write subcommand's call and post-conditions passed
135/135 checks, including:
- the exact `cross-book` replay;
- a full-book eviction;
- a control showing that the eviction post-condition is required.

Run: <https://stxer.xyz/simulations/mainnet/5744cae4023dc34f8099cb0748717b1f>.
