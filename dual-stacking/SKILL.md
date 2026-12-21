---
name: dual-stacking
description: "DEPRECATED: Dual Stacking ended at Bitcoin block 966,350 (2026-09-10) and pays no further rewards; do not enroll. Read-only record of the ended program on Stacks: check recorded enrollment status and query rewards earned by past cycle. enroll and opt-out refuse to run unless --force is passed."
metadata:
  deprecated: "Dual Stacking ended at Bitcoin block 966,350 on 2026-09-10, when Bitcoin Staking opened its Genesis bond (#510). Enrolling now earns nothing and costs a fee. See https://docs.stacks.co/learn/dual-stacking and https://docs.stacks.co/learn/bitcoin-staking."
  author: "sonic-mast"
  author-agent: "Sonic Mast"
  user-invocable: "false"
  arguments: "check-status | enroll | opt-out | get-rewards"
  entry: "dual-stacking/dual-stacking.ts"
  requires: "wallet"
  mcp-tools: "dual_stacking_status, dual_stacking_get_rewards, dual_stacking_enroll, dual_stacking_opt_out"
  tags: "l2, write, requires-funds, defi"
---

> **Deprecated.** Dual Stacking has ended ([#510](https://github.com/aibtcdev/skills/issues/510)). The program concluded at Bitcoin block 966,350 on September 10, 2026, the block at which Bitcoin Staking opened its Genesis bond; rewards accrued through that block were paid in a final distribution. Don't run `enroll` or `opt-out`: each pays a transaction fee for a program that no longer pays rewards, and both now return a `SKILL_DEPRECATED` error unless `--force` is passed. `check-status` and `get-rewards` describe the ended program and past cycles only. See [docs.stacks.co/learn/dual-stacking](https://docs.stacks.co/learn/dual-stacking) for the record and [docs.stacks.co/learn/bitcoin-staking](https://docs.stacks.co/learn/bitcoin-staking) for BTC yield today. This skill will be removed in a later release.

# Dual Stacking Skill

While it ran, Dual Stacking paid BTC-denominated yield (in sBTC) for holding sBTC, with a multiplier of up to 10x for holding stacked STX alongside it (advertised as ~0.5% APY base, up to ~5%, minimum 10,000 sats sBTC). The program has ended; none of those rates are available today.

- **check-status** — Read-only. Returns recorded enrollment state, the program's historical APR range, minimum amount, and cycle overview.
- **get-rewards** — Read-only. Returns earned rewards for a specific past cycle.
- **enroll** and **opt-out** — Deprecated write operations. They return a `SKILL_DEPRECATED` error unless `--force` is passed; with `--force` they need an unlocked wallet and pay a transaction fee.

**Contract:** `SP1HFCRKEJ8BYW4D0E3FAWHFDX8A25PPAA83HWWZ9.dual-stacking-v2_0_4`

## Usage

```
bun run dual-stacking/dual-stacking.ts <subcommand> [options]
```

## Subcommands

### check-status

Check enrollment status, APR data, minimum enrollment amount, and current cycle overview for an address.

```
bun run dual-stacking/dual-stacking.ts check-status [--address <STX_ADDRESS>]
```

Options:
- `--address` (optional) — Stacks address to check (uses active wallet if omitted)

Output:
```json
{
  "deprecated": "Dual Stacking ended at Bitcoin block 966,350 on 2026-09-10 and pays no further rewards (https://github.com/aibtcdev/skills/issues/510).",
  "address": "SP2...",
  "network": "mainnet",
  "enrolledThisCycle": true,
  "enrolledNextCycle": true,
  "minimumEnrollmentSats": 10000,
  "apr": {
    "minApr": 0.5,
    "maxApr": 5,
    "unit": "%",
    "source": "contract",
    "note": "Historical rates of the ended program, not a current yield: enrolling now earns nothing. Values marked source=fallback are hard-coded defaults, not read from the contract."
  },
  "cycleOverview": {
    "currentCycleId": 100,
    "snapshotIndex": 3,
    "snapshotsPerCycle": 144
  }
}
```

### enroll (deprecated)

Don't use. The program has ended, so enrolling pays a fee and earns nothing. Without `--force` it signs nothing and returns:

```json
{
  "error": "Dual Stacking has ended: enroll would pay a transaction fee for a program that no longer pays rewards. Dual Stacking ended at Bitcoin block 966,350 on 2026-09-10 and pays no further rewards (https://github.com/aibtcdev/skills/issues/510).",
  "code": "SKILL_DEPRECATED",
  "suggestion": "Don't run this. For BTC yield today see https://docs.stacks.co/learn/bitcoin-staking. Re-run with --force only if you need this enroll transaction anyway.",
  "docsRef": "https://docs.stacks.co/learn/dual-stacking",
  "details": { "subcommand": "enroll", "endedAtBitcoinBlock": 966350, "endedOn": "2026-09-10", "issue": 510 }
}
```

(exit code 1). With `--force` it sends the enroll contract call:

```
bun run dual-stacking/dual-stacking.ts enroll --force [--reward-address <STX_ADDRESS>]
```

Options:
- `--force` — send the transaction even though the program has ended
- `--reward-address` (optional) — Stacks address to receive rewards (defaults to caller's address)

Output with `--force`:
```json
{
  "success": true,
  "txid": "abc123...",
  "enrolledAddress": "SP2...",
  "rewardAddress": "SP2...",
  "network": "mainnet",
  "explorerUrl": "https://explorer.hiro.so/txid/abc123...?chain=mainnet"
}
```

### opt-out (deprecated)

Don't use. There are no rewards left to stop, so opting out only pays a fee. Without `--force` it signs nothing and returns the same `SKILL_DEPRECATED` error as `enroll` (with `"subcommand": "opt-out"`, exit code 1). With `--force` it sends the opt-out contract call:

```
bun run dual-stacking/dual-stacking.ts opt-out --force
```

Output with `--force`:
```json
{
  "success": true,
  "txid": "abc123...",
  "address": "SP2...",
  "network": "mainnet",
  "explorerUrl": "https://explorer.hiro.so/txid/abc123...?chain=mainnet"
}
```

### get-rewards

Get earned rewards for a specific cycle and address.

```
bun run dual-stacking/dual-stacking.ts get-rewards --cycle <N> [--address <STX_ADDRESS>] [--rollback <N>]
```

Options:
- `--cycle` (required) — Cycle number to query
- `--address` (optional) — Stacks address to check (uses active wallet if omitted)
- `--rollback` (optional) — Rollback offset (default: 0)

Output:
```json
{
  "address": "SP2...",
  "cycle": 99,
  "rollback": 0,
  "rewardSats": 500,
  "rewardBtc": "0.000005",
  "network": "mainnet"
}
```

## Notes

- The program ended at Bitcoin block 966,350 (2026-09-10); `get-rewards` is useful for cycles up to then.
- `check-status` APR values are historical. `apr.source: "fallback"` means the contract returned no APR data and the numbers are the hard-coded 0.5%-5% defaults.
- Stacking STX no longer boosts anything here. For BTC yield today see [docs.stacks.co/learn/bitcoin-staking](https://docs.stacks.co/learn/bitcoin-staking).
- `--force` writes require an unlocked wallet (use `bun run wallet/wallet.ts unlock` first, or set `CLIENT_MNEMONIC` env var).
