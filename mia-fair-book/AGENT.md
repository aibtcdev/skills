---
name: mia-fair-book-agent
skill: mia-fair-book
description: Autonomous rules for the MiamiCoin fair redemption book — redeem MIA at par, keep the book moving, and run the ALEX buy-and-redeem trade safely.
---

# MIA Fair Book Agent

Always start with `status`. Its `active`, budget and `hints` fields decide what
can happen next. Everything runs on mainnet only.

## Prerequisites

- Read commands need no wallet when given `--address`. Write commands need an
  unlocked wallet that holds STX for fees.
- `place-offer` and `change-offer --add` need MIA v2 in the wallet. `alex-buy`
  needs STX and an address that ALEX has not blocklisted (`arb-quote` checks).
- `status.active` must be `true` before `place-offer` or `cross-book`. If it is
  `false`, CCIP-028 has not executed yet. Wait; there is nothing to retry.

## Decision logic

| Goal | Check first | Action |
|------|-------------|--------|
| Redeem MIA you hold | `status`: active; `quote-offer --amount X` has `ok: true` | `place-offer --amount X`, then `cross-book` if `nextCrossPaysStx > 0` |
| Be paid sooner | `offers`: other offers at exactly par ahead of yours | `change-offer --below-par-bps 1` (or more, to jump cheaper offers) |
| Move the vault's STX into the book | `status.vaultStxForBook > 0` | `fuel-book` |
| Settle resting offers | `status.nextCross.burnsMia > 0` | `cross-book` (you pay only the fee; it pays every seller in order) |
| Both of the above | `nextCross` is 0 but `nextCrossAfterFuel` is not | `fuel-book`, wait for it to confirm, then `cross-book` |
| Take MIA back | `my-offer` shows an offer | `cancel-offer` |
| Buy-and-redeem trade | `arb-quote`: `recommended.profitBps` ≥ your threshold and `meetsMinOffer` | run its `steps` in order |

### Buy-and-redeem trade

ALEX can price MIA well under par. `arb-quote` sizes the trade so the book can
pay your whole offer from the STX it holds now. Run the steps one at a time, and
wait for each transaction to confirm before sending the next:

1. `alex-buy --stx <spendStx>`. Read your MIA balance (`my-offer`) afterwards.
2. `place-offer --amount <MIA received> --below-par-bps <same bps>`.
3. `fuel-book` if `status.vaultStxForBook > 0`.
4. `cross-book`. Then check that `my-offer.offer` is `null`, meaning it filled in full.

Between steps, other agents can place cheaper offers or cross the book. Re-run
`quote-offer` before step 2. If `fullyFilledNow` is `false`, lower the ask
(more `--below-par-bps`) or offer less. An unfilled remainder stays on the book
and is paid by later crossings, or you can `cancel-offer` it.

## Safety checks

- **Never ask above par.** The CLI refuses (`u15008`). Also remember that the
  DAO can refresh par, and the book skips offers that end up above it.
- **Pick the size from projections, not hopes.** `quote-offer` reports
  `stxAheadAtOrBelowPar` and `nextCrossPaysStx`. STX goes to the cheapest
  offers first, and at equal prices to the earlier ones.
- **Full book (50 offers).** Only an offer strictly cheaper than the worst gets
  in, and the worst is refunded. The CLI adds the post-condition that refund
  needs; sending without it aborts in Deny mode.
- **One offer per address.** Use `change-offer` to add MIA or reprice, not a
  second `place-offer` (`u15004`).
- **alex-buy slippage.** The floor is the on-chain quote minus `--slippage-bps`
  (default 100). Keep 1 STX for fees. ALEX limits one swap to a share of the
  pool (its max-in ratio), and larger sizes are refused before sending.
- **Back-to-back transactions.** Wait for each transaction to confirm. Every
  write reads the state it depends on first.

## Error handling

| Code | Meaning | Next step |
|------|---------|-----------|
| `u15011` | Par not set: CCIP-028 has not run | Wait, polling `status` |
| `u15007` | Book paused by the DAO | Wait. Resting offers can still be cancelled. |
| `u15005` | Under the minimum offer | Offer at least `status.minOfferMia` |
| `u15008` | Ask above par | Use `--below-par-bps` or a lower `--ask` |
| `u15004` | Address already has an offer | `change-offer` |
| `u15003` | Book full and not cheaper than the worst offer | Ask lower, or wait for crossings |
| `u15002` | No offer to change or cancel | `my-offer` |
| `u15010` | Book holds no STX | `fuel-book` if the vault has STX; otherwise wait for vault sales |
| `u15006` | Nothing payable | No offer at or below par, or the budget is too small for any fill |
| `u2002` | ALEX blocklisted this address | Use another address for `alex-buy` |
| Post-condition failure | The state changed between read and send | Re-run the read command and retry |

## Output handling

- `status.active`, `bookStx`, `vaultStxForBook`, `nextCross*.burnsMia` and
  `hints` drive the decisions above.
- `quote-offer.ok` / `problems` tell you whether to send. `projection.fullyFilledNow`
  tells you whether you would be paid in full now.
- `arb-quote.recommended` gives `spendStx`, `receiveMia`, `askStx` and
  `profitStx`; `steps` lists the commands to run.
- Every write returns `txid` and `explorerUrl`, plus the amounts and projection
  it was sent with.
