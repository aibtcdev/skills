---
name: terlos-privacy-agent
skill: terlos-privacy
description: Private payments on Stacks through Zion, the Terlos shielded pool — deposit into private notes, pay privately, split, merge and withdraw, with zk-STARK proofs made locally and verified on chain.
---

# Terlos Privacy Agent

This agent moves funds privately on Stacks with Terlos. A deposit turns public STX or sBTC into
private notes. Payments, splits, merges and withdrawals of those notes reveal no amounts and no
link between payer and payee. The private wallet is derived from the unlocked aibtc wallet, so no
extra secret is involved.

## Prerequisites

- An unlocked wallet for every subcommand except `get-assets` and `get-quote`:
  `bun run wallet/wallet.ts unlock --password <password>`
- `NETWORK=mainnet` uses Terlos's hosted services. On testnet, `TERLOS_INDEXER_URL` and
  `TERLOS_RELAYER_URLS` must be set: there are no hosted testnet services.
- Assets: STX, sBTC and USDCx (`get-assets`). The Zion pool's contracts: `SP2NY3DGSVNJFQCNQ4JSKYM433YDHJCPJ9M31DPC5.zion-stx`
  and `.zion-sip10`.
- Deposits need the asset in the wallet's Stacks account (amount + protocol fee), plus about
  0.5 STX for the network fee (a deposit transaction carries a ~260 KB proof). `deposit` checks
  this before proving and fails with `INSUFFICIENT_FUNDS` if short.
- `status` never fails: check `services.ready` and `wallet.ready` before acting.
- Private operations need no public STX: their fees come out of the notes.

## Decision Logic

| Goal | Subcommand |
|------|-----------|
| Move public funds into the private balance | `deposit --amount <base> [--asset sBTC\|USDCx]` |
| See the private balance | `get-balance` |
| Receive privately (stealth address, never on chain) | `get-address --new --label <payer>`, and give that address |
| Pay someone with a shielded address | `pay --recipient <zsp1...> --amount <base> [--asset sBTC\|USDCx]` |
| Pay with exactly one note | `send-note --note <id> --recipient <zsp1...>` |
| Make an exact note (e.g. before withdrawing part) | `split --note <id> --amount <base>` |
| Combine small notes | `merge --note <id> --other <id>` |
| Move private funds to a public address | `withdraw --note <id> --recipient <SP...>` |
| Check fees before acting | `get-quote` (relayer fees) and `get-assets` (protocol fees, limits) |
| Check what happened | `get-history` |

## Safety Checks

- **Before `deposit`:**
  - `get-assets`: the amount must be within `minDeposit`..`maxDeposit`, and the asset `active`.
  - The account pays amount + `depositFee` + network fee.
  - The deposit is public: it shows the depositing address and the amount.
- **Before `pay`, `send-note`, `withdraw`:**
  - Confirm recipient and amount with the operator unless told to act autonomously. Private
    payments cannot be recalled.
  - `get-quote` shows the relayer fee per step. `pay` may take several steps (split or merge
    first), each paying it.
- **Before `withdraw`:**
  - The whole note leaves, minus `withdrawFee` and the relayer fee.
  - The recipient address and amount are public. Don't withdraw right after depositing, and don't
    withdraw exactly what was deposited: that links the two.
- **Never retry an operation whose status is `pending`** (error code `OUTCOME_PENDING`). It may
  already be on chain, and a retry with other notes would pay twice. Check `get-history` later:
  it resolves on its own.
- **Run one terlos-privacy command at a time.** A second one fails with `BUSY`.
- **Use a fresh receiving address per counterparty** (`get-address --new`).

## Error Handling

Errors carry `code` and `suggestion`. Act on `code`:

| `code` | Fix |
|--------|-----|
| `OUTCOME_PENDING` | **never retry**; check `get-history` later (it resolves on its own) |
| `CANCELLED` | nothing was sent: safe to run again |
| `WALLET_LOCKED` | `bun run wallet/wallet.ts unlock --password <password>` |
| `INSUFFICIENT_FUNDS` | fund the Stacks account (see `details.shortfall`) or deposit less |
| `LIMIT` | adjust the amount (`get-assets`), or try later |
| `NOTE_NOT_FOUND` | run `get-notes` again and use a current id |
| `NOTE_TOO_SMALL` | merge the note with another first |
| `RELAYER_UNAVAILABLE`, `SERVICE_UNAVAILABLE` | nothing was sent: wait a minute and retry. If relayers stay down for good, see "If the hosted relayers ever go away" in SKILL.md |
| `REJECTED` | read the reason; check `get-notes` / `get-history` before trying again |
| `BUSY` | wait for the running terlos-privacy command |
| `INVALID_INPUT`, `CONFIG_ERROR` | fix the option or setting named in `error` |
| `TERLOS_ERROR` | check `get-history` before running a write command again |

## Output Handling

- Write operations return `success`, `status` (`confirmed`, or `pending` when the outcome isn't
  known yet), `amount`, `fee`, `txids` and `explorer`. Pass `txids` on to anything that tracks
  confirmations.
- `get-notes` returns `id` per note: use it (or an 8+ character prefix) for `send-note`, `split`,
  `merge` and `withdraw`.
- All amounts carry `base` (base units, a string) and `formatted`. Do arithmetic on `base` only.
