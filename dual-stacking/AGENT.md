---
name: dual-stacking-agent
skill: dual-stacking
description: "DEPRECATED: Dual Stacking ended at Bitcoin block 966,350 (2026-09-10) and pays no further rewards. Read-only record of the ended program: check past enrollment status and query rewards earned by cycle. enroll and opt-out refuse to run unless --force is passed; don't use them."
---

> **Deprecated.** Dual Stacking has ended ([#510](https://github.com/aibtcdev/skills/issues/510)). The program concluded at Bitcoin block 966,350 on September 10, 2026, the block at which Bitcoin Staking opened its Genesis bond; rewards accrued through that block were paid in a final distribution. Don't run `enroll` or `opt-out`: each pays a transaction fee for a program that no longer pays rewards, and both now return a `SKILL_DEPRECATED` error unless `--force` is passed. `check-status` and `get-rewards` describe the ended program and past cycles only. See [docs.stacks.co/learn/dual-stacking](https://docs.stacks.co/learn/dual-stacking) for the record and [docs.stacks.co/learn/bitcoin-staking](https://docs.stacks.co/learn/bitcoin-staking) for BTC yield today. This skill will be removed in a later release.

# Dual Stacking Agent

This agent reads the Dual Stacking protocol (`SP1HFCRKEJ8BYW4D0E3FAWHFDX8A25PPAA83HWWZ9.dual-stacking-v2_0_4`). While the program ran, holding sBTC while enrolled earned BTC-denominated rewards paid in sBTC each cycle, and stacked STX raised the rate. The program has ended, so none of that applies today: use this skill only to look up past enrollment and past rewards. Status and reward queries are read-only.

## Prerequisites

- Network must be mainnet (the contract is mainnet-only)
- A wallet is needed only when `--address` is omitted (the active wallet's address is used)
- ~~At least 10,000 sats sBTC to enroll; stack STX before enrolling to raise the APR~~ No longer applies: the program has ended and enrolling earns nothing.

## Decision Logic

| Goal | Subcommand |
|------|-----------|
| See an address's recorded enrollment state | `check-status` — read-only; its APR figures are historical, not a current yield |
| Query rewards earned in a past cycle | `get-rewards --cycle <N>` — returns sats and BTC amounts |
| ~~Enroll to earn sBTC rewards~~ | Don't. The program has ended; `enroll` returns a `SKILL_DEPRECATED` error unless `--force` is passed, and with `--force` it pays a fee for nothing |
| ~~Direct rewards to a different address~~ | Don't. Same as `enroll` |
| ~~Stop receiving rewards from next cycle~~ | Don't. There are no rewards left to stop; `opt-out` returns a `SKILL_DEPRECATED` error unless `--force` is passed |
| Earn BTC yield today | Not this skill: see [docs.stacks.co/learn/bitcoin-staking](https://docs.stacks.co/learn/bitcoin-staking) |

Never pass `--force` on an agent's own initiative. It exists only for an operator who knowingly needs the transaction.

## Safety Checks

- Never run `enroll` or `opt-out`; both are fee-paying writes to an ended program
- Treat `check-status` APR values as a record of the ended program; `apr.source: "fallback"` means the numbers are hard-coded defaults, not read from the contract
- Confirm network is mainnet — the contract does not exist on testnet

## Error Handling

| Error message | Cause | Fix |
|--------------|-------|-----|
| `code: "SKILL_DEPRECATED"` | `enroll` or `opt-out` run without `--force` | Stop. Don't retry with `--force`; the program has ended (#510) |
| "No active wallet found. Specify --wallet-id." | Wallet session not found | Pass `--address`, or run `bun run wallet/wallet.ts unlock` |
| "Contract call failed: ..." | Read-only call rejected by node | Retry; verify network is mainnet |
| "--cycle must be a non-negative integer" | Invalid cycle number passed | Pass a valid non-negative integer |
| "--rollback must be a non-negative integer" | Invalid rollback offset | Pass 0 or a valid non-negative integer |

## Output Handling

- `check-status`: `deprecated` says why the skill is deprecated; `enrolledThisCycle` and `enrolledNextCycle` are the contract's recorded state; `apr` is historical (see `apr.source`)
- `get-rewards`: `rewardSats` is the raw amount; `rewardBtc` is the human-readable BTC string
- `enroll` / `opt-out`: without `--force`, a JSON error with `code: "SKILL_DEPRECATED"` and exit code 1; nothing is signed or broadcast

## Example Invocations

```bash
# Check recorded enrollment status for the active wallet
bun run dual-stacking/dual-stacking.ts check-status

# Query rewards earned in cycle 99
bun run dual-stacking/dual-stacking.ts get-rewards --cycle 99
```
