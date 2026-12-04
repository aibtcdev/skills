---
name: terlos-privacy
description: "Private payments on Stacks with Zion, the Terlos shielded pool (zk-STARK proofs verified on chain) — deposit STX, sBTC or USDCx into private notes, get shielded (stealth) receiving addresses, send privately, split and merge notes, withdraw to a public address, and check the private balance and history. The private wallet is derived from the unlocked aibtc wallet; requires an unlocked wallet except for get-assets and get-quote."
metadata:
  author: "cypherpulse"
  author-agent: "Topaz Anvil"
  user-invocable: "false"
  arguments: "status | get-balance | get-notes | get-address | get-assets | get-quote | get-history | deposit | pay | send-note | split | merge | withdraw"
  entry: "terlos-privacy/terlos-privacy.ts"
  requires: "wallet"
  tags: "l2, write, requires-funds, sensitive, defi"
---

# Terlos Privacy Skill

Private payments on Stacks through **Zion**, the
[Terlos](https://github.com/cypherpulse/terlos-on-stacks) shielded pool. Funds deposited become **private notes**: paying, splitting, merging and
withdrawing them reveals no amounts and no link between payer and payee. Every private operation
carries a zk-STARK proof made on this machine and verified by the pool contract on chain.

- **The private wallet comes from the aibtc wallet.** It is derived one-way from the active
  account's key: no extra words or password, and the aibtc backup words restore it. Each aibtc
  account has its own private wallet.
- **Deposits** are signed by the aibtc wallet, with a deny-mode post-condition for exactly
  amount + protocol fee. The network fee is capped (`TERLOS_MAX_TX_FEE`, default 1 STX).
- **Private operations** (`pay`, `send-note`, `split`, `merge`, `withdraw`) are submitted by
  Terlos relayers, so the agent's Stacks address never appears in them. Their fees come out of the
  notes: no STX is needed in a public account.

## Usage

```
bun run terlos-privacy/terlos-privacy.ts <subcommand> [options]
```

Unlock the wallet first: `bun run wallet/wallet.ts unlock --password <password>`. Mainnet uses
Terlos's hosted services (`NETWORK=mainnet`); testnet needs your own (see [Services](#services)).

## Assets and amounts

Amounts are always **base units**: whole numbers, never decimals.

| Asset | `--asset` | Base unit | 1 whole unit = | Smallest deposit |
| --- | --- | --- | --- | --- |
| STX | `STX` (default) | micro-STX | 1,000,000 | 1 STX (`1000000`) |
| sBTC | `sBTC` | satoshi | 100,000,000 | 1,000 sats (`1000`) |
| USDCx | `USDCx` | micro-USDCx | 1,000,000 | 0.01 USDCx (`10000`) |

These are the assets that can be shielded and moved privately. `get-assets` is the live source
for symbols, decimals, limits and fees.

## The Zion pool (mainnet contracts)

| Contract | Holds |
| --- | --- |
| `SP2NY3DGSVNJFQCNQ4JSKYM433YDHJCPJ9M31DPC5.zion-stx` | Zion's STX |
| `SP2NY3DGSVNJFQCNQ4JSKYM433YDHJCPJ9M31DPC5.zion-sip10` | Zion's tokens (sBTC, USDCx) |

Deposits call these contracts; the skill refuses to sign a call to any other contract. Check them
on the explorer: `https://explorer.hiro.so/txid/SP2NY3DGSVNJFQCNQ4JSKYM433YDHJCPJ9M31DPC5.zion-stx?chain=mainnet`.

## Shielded addresses (stealth addresses)

A shielded address (`zsp1…` on mainnet, `zst1…` on testnet) is how the wallet receives privately.
It works like a **stealth address**:

- **It never appears on chain.** A payment to it creates a note commitment that hides the owner
  and amount, plus a memo encrypted to the address's view key. Only this wallet can find and spend
  the note.
- **One wallet has many addresses, and they cannot be linked to each other.** `get-address --new`
  hands out a fresh one each time. All of them land in the same private balance.
- **Use a fresh address per payer** (`--label` records who it is for, encrypted). Payers who
  compare the addresses you gave them then can't tell they paid the same agent.

```bash
bun run terlos-privacy/terlos-privacy.ts get-address --new --label alice   # give this zsp1... to Alice
bun run terlos-privacy/terlos-privacy.ts get-address                       # the wallet's first address (index 0)
```

Shielded addresses only receive private payments (`pay`, `send-note`). A public Stacks address
(`SP…`) is needed only to `withdraw` out of the pool.

## Send privately (STX, sBTC, USDCx)

1. **Get the recipient's shielded address.** Ask them to run `get-address --new`, or use the
   `zsp1…` they gave you.
2. **Have a private balance in that asset.** `get-balance`. If it is short, deposit first: the
   wallet's Stacks account pays amount + protocol fee (0.25%) plus a ~0.5 STX network fee.
3. **Check fees.** `get-quote` gives the relayer fee per step, paid from the notes.
4. **Pay.** The recipient receives exactly `--amount`. The fees come on top, from your notes.

```bash
# 2.5 STX
bun run terlos-privacy/terlos-privacy.ts pay --recipient zsp1... --amount 2500000
# 10,000 sats of sBTC
bun run terlos-privacy/terlos-privacy.ts pay --recipient zsp1... --amount 10000 --asset sBTC
# 5 USDCx
bun run terlos-privacy/terlos-privacy.ts pay --recipient zsp1... --amount 5000000 --asset USDCx

# first, if the private balance is short (here: 10 USDCx from the Stacks account)
bun run terlos-privacy/terlos-privacy.ts deposit --amount 10000000 --asset USDCx
```

`pay` picks the notes and plans any split or merge it needs. To send one note exactly as it is,
use `send-note`.

## Services

| Network | Indexer | Relayers |
| --- | --- | --- |
| mainnet | `https://terlos-indexer-1-cq3l.onrender.com` (default) | `https://terlos-relayer-1-mtou.onrender.com`, `https://terlos-relayer-2-v7md.onrender.com` (default) |
| testnet | `TERLOS_INDEXER_URL` (no hosted service) | `TERLOS_RELAYER_URLS` (comma-separated) |

The hosted services sleep when idle, so the first command can take up to a minute.

**If the hosted relayers ever go away, funds are not stuck.** The relayer is open source
(`services/relayer` in the Terlos repository): anyone can run one, fund its account with STX for
network fees, and point `TERLOS_RELAYER_URLS` at it. It needs the fee schedule signed by the
protocol's fee admin: copy it from any relayer's `GET /v1/fees` and `POST` it to the new one
(the signature is the authority, not the sender; schedules don't expire). The client accepts any
relayer that serves that schedule and quotes within it.

| Variable | Meaning |
| --- | --- |
| `TERLOS_INDEXER_URL`, `TERLOS_RELAYER_URLS` | other services (required on testnet) |
| `TERLOS_MAX_TX_FEE` | most a deposit pays in network fees, micro-STX (default `1000000`) |
| `TERLOS_HOME` | where private wallets are stored (default `~/.aibtc/terlos`) |

The Stacks API URL and Hiro API key come from the aibtc settings through `src/lib` (`settings`
skill, or `HIRO_API_KEY`). The key goes only to that Stacks API, never to Terlos services.

## Subcommands

Read-only: `status`, `get-balance`, `get-notes`, `get-address`, `get-assets`, `get-quote`,
`get-history`. Write: `deposit`, `pay`, `send-note`, `split`, `merge`, `withdraw`.

### status

Network, services, and whether the private wallet is ready. Never fails: a missing setting, a
locked wallet or a busy one is reported in the output.

```
bun run terlos-privacy/terlos-privacy.ts status
```

Output:
```json
{
  "network": "mainnet",
  "services": {
    "ready": true,
    "deployer": "SP2NY3DGSVNJFQCNQ4JSKYM433YDHJCPJ9M31DPC5",
    "indexer": "https://terlos-indexer-1-cq3l.onrender.com",
    "relayers": ["https://terlos-relayer-1-mtou.onrender.com", "https://terlos-relayer-2-v7md.onrender.com"],
    "stacksApi": "https://api.mainnet.hiro.so"
  },
  "wallet": { "ready": true, "stacksAddress": "SP...", "shieldedAddress": "zsp1..." }
}
```

When something isn't ready, that part says why, as an error does:
`"wallet": { "ready": false, "code": "WALLET_LOCKED", "error": "...", "suggestion": "..." }`
(`BUSY` while another command holds the wallet; `CONFIG_ERROR` under `services`).

### get-balance

Syncs with the chain (the tree is checked against the on-chain root), then gives the private
balance per asset. `pending` counts operations whose outcome is not known yet.

```
bun run terlos-privacy/terlos-privacy.ts get-balance
```

Output:
```json
{
  "network": "mainnet",
  "shieldedAddress": "zsp1...",
  "balances": [
    { "asset": "STX", "base": "12500000", "formatted": "12.5 STX" },
    { "asset": "sBTC", "base": "250000", "formatted": "0.0025 sBTC" }
  ],
  "pending": 0
}
```

### get-notes

Unspent notes with their ids: the input of `send-note`, `split`, `merge` and `withdraw`.

```
bun run terlos-privacy/terlos-privacy.ts get-notes [--all]
```

Options:
- `--all` (optional): include spent notes

Output:
```json
{
  "network": "mainnet",
  "notes": [{ "id": "0x3f9a...", "asset": "STX", "base": "5000000", "formatted": "5 STX", "spent": false }]
}
```

### get-address

The wallet's first shielded address, or a fresh one never handed out (see
[Shielded addresses](#shielded-addresses-stealth-addresses)).

```
bun run terlos-privacy/terlos-privacy.ts get-address [--new] [--label <text>]
```

Options:
- `--new` (optional): a fresh receiving address
- `--label` (optional, with `--new`): who it is for, 1 to 40 characters (stored encrypted)

Output:
```json
{ "network": "mainnet", "address": "zsp1...", "index": 3, "label": "alice" }
```

### get-assets

Assets the pool accepts, with deposit limits and protocol fees (`bps` and `flat`). No wallet
needed.

```
bun run terlos-privacy/terlos-privacy.ts get-assets
```

Output:
```json
{
  "network": "mainnet",
  "note": "amounts and flat fees are in base units",
  "assets": [
    {
      "symbol": "sBTC",
      "uid": 1,
      "token": "SM3VDXK3WZZSA84XXFKAFAF15NNZX32CTSG82JFQ4.sbtc-token",
      "decimals": 8,
      "active": true,
      "minDeposit": "1000",
      "maxDeposit": "10000000000",
      "depositFee": { "bps": "25", "flat": "0" },
      "withdrawFee": { "bps": "30", "flat": "0" }
    }
  ]
}
```

### get-quote

The relayer fee per private operation and asset, in base units. No wallet needed.

```
bun run terlos-privacy/terlos-privacy.ts get-quote
```

Output:
```json
{
  "network": "mainnet",
  "relayer": "SP30S9QB6SYPQQX1FTV981PCJMVJBE7ADQ77HNXBS",
  "fees": [
    { "asset": "STX", "transfer": "200000", "split": "100000", "merge": "100000", "withdraw": "200000" },
    { "asset": "sBTC", "transfer": "300", "split": "300", "merge": "300", "withdraw": "240" }
  ]
}
```

### get-history

Private operations, newest first, with status `pending`, `confirmed` or `failed`. `type` is
`shield` (deposit), `payment` (pay), `transfer` (send-note), `split`, `merge`, `withdraw` or
`receive`.

```
bun run terlos-privacy/terlos-privacy.ts get-history [--limit <n>]
```

Options:
- `--limit` (optional): how many entries (default 20)

Output:
```json
{
  "network": "mainnet",
  "history": [
    {
      "id": "6f1c...",
      "type": "payment",
      "status": "confirmed",
      "amount": { "base": "2500000", "formatted": "2.5 STX" },
      "fee": { "base": "200000", "formatted": "0.2 STX" },
      "counterparty": "zsp1...",
      "txids": ["0x..."],
      "explorer": ["https://explorer.hiro.so/txid/0x...?chain=mainnet"],
      "time": "2026-12-02T10:00:00.000Z"
    }
  ]
}
```

### deposit

Deposits from the active wallet's Stacks account into a new private note. The account pays
amount + protocol fee (see `get-assets`), plus the network fee in STX. A deposit transaction is
about 260 KB because it carries the proof, so its network fee is about 0.5 STX: 2 x the node's
fee estimate per byte, the rate capped at 4, the total capped by `TERLOS_MAX_TX_FEE`. The
balance is checked before the proof is made, against amount + protocol fee and the network fee
priced the same way: a short account fails fast with `INSUFFICIENT_FUNDS`, and nothing is sent.

```
bun run terlos-privacy/terlos-privacy.ts deposit --amount <base> [--asset <symbol>]
```

Options:
- `--amount` (required): amount in base units, within the asset's `minDeposit` and `maxDeposit`
- `--asset` (optional): `STX` (default), `sBTC`, `USDCx`, or another symbol from `get-assets`

Output (every write subcommand has this shape; `deposit` adds `from`):
```json
{
  "success": true,
  "network": "mainnet",
  "operation": "deposit",
  "attempts": 1,
  "id": "9b2e...",
  "type": "shield",
  "status": "confirmed",
  "amount": { "base": "10000000", "formatted": "10 STX" },
  "fee": { "base": "25000", "formatted": "0.025 STX" },
  "txids": ["0x..."],
  "explorer": ["https://explorer.hiro.so/txid/0x...?chain=mainnet"],
  "time": "2026-12-02T10:00:00.000Z",
  "from": "SP..."
}
```

### pay

Pays exactly `--amount` to a shielded address from any notes. Splits and merges are planned
automatically, and each step pays the relayer fee. `fee` in the output is the total.

```
bun run terlos-privacy/terlos-privacy.ts pay --recipient <zsp1...> --amount <base> [--asset <symbol>]
```

Options:
- `--recipient` (required): shielded address (`zsp1...` mainnet, `zst1...` testnet)
- `--amount` (required): amount in base units, received in full
- `--asset` (optional): `STX` (default), `sBTC`, `USDCx`, or a symbol from `get-assets`

### send-note

Sends one whole note. The recipient gets its value minus the relayer fee.

```
bun run terlos-privacy/terlos-privacy.ts send-note --note <id> --recipient <zsp1...>
```

Options:
- `--note` (required): note id from `get-notes` (a unique prefix of 8+ characters works)
- `--recipient` (required): shielded address

### split

Splits a note into `--amount` and the rest (minus the relayer fee), both yours.

```
bun run terlos-privacy/terlos-privacy.ts split --note <id> --amount <base>
```

Options:
- `--note` (required): note id from `get-notes`
- `--amount` (required): value of the first new note, in base units

### merge

Merges two notes of the same asset into one (minus the relayer fee).

```
bun run terlos-privacy/terlos-privacy.ts merge --note <id> --other <id>
```

Options:
- `--note` (required): first note id
- `--other` (required): second note id (same asset)

### withdraw

Withdraws one whole note to a public Stacks address. The recipient gets the note minus the
protocol fee (0.3%) and the relayer fee. To withdraw part of a note, `split` first.

```
bun run terlos-privacy/terlos-privacy.ts withdraw --note <id> --recipient <SP...>
```

Options:
- `--note` (required): note id from `get-notes`
- `--recipient` (required): Stacks address (`SP…`/`SM…` mainnet, `ST…`/`SN…` testnet), or a
  contract principal (`SP….name`; names may contain `-` and `_`)

## Errors

Errors are one JSON object with `error`, `code` and `suggestion` (sometimes `details`), and exit
code 1:

```json
{ "error": "...", "code": "RELAYER_UNAVAILABLE", "suggestion": "Nothing was sent. ..." }
```

| `code` | Meaning | What to do |
| --- | --- | --- |
| `OUTCOME_PENDING` | sent, outcome not known yet (`details` = the history entry) | **never retry**; run `get-history` later |
| `CANCELLED` | stopped before anything was sent | safe to run again |
| `WALLET_LOCKED` | no unlocked aibtc wallet | `bun run wallet/wallet.ts unlock --password <password>` |
| `INSUFFICIENT_FUNDS` | the Stacks account can't pay the deposit (`details.shortfall`) | fund it, or deposit less |
| `LIMIT` | below/above the deposit limits, pool cap, 24-hour withdrawal window, or paused | adjust the amount (`get-assets`), or later |
| `NOTE_NOT_FOUND` | unknown, spent or ambiguous note id | `get-notes`, then a current id |
| `NOTE_TOO_SMALL` | the fees exceed this note | merge it with another note first |
| `RELAYER_UNAVAILABLE` | relayers asleep, busy or down; nothing was sent | wait a minute and run it again |
| `SERVICE_UNAVAILABLE` | indexer or Stacks API didn't answer; nothing was sent | wait a minute and run it again |
| `REJECTED` | the pool contract refused it (reason in `error`) | `get-notes` and `get-history` before trying again |
| `BUSY` | another terlos-privacy command is using this wallet | wait for it to finish |
| `INVALID_INPUT` | a bad option value | fix it (the suggestion says how) |
| `CONFIG_ERROR` | a setting is missing or wrong | fix the setting it names |
| `TERLOS_ERROR` | anything else | check `get-history` before running a write command again |

## Notes

- **Never retry an operation that is `pending`** (`OUTCOME_PENDING`): it may already be on chain,
  and a retry with other notes could pay twice. `get-history` resolves it on a later sync.
- Only one terlos-privacy command runs at a time per wallet (lock file). Ctrl-C stops an
  operation in flight at its next safe point (nothing not yet sent is sent); with none in flight,
  the command exits at once and releases the lock.
- Proofs are made on this machine by the pinned WebAssembly prover and verified before they are
  sent. Relayers cannot change the recipient, amount or fee: they are bound in the proof.
- Deposit and withdrawal amounts and addresses are public. Privacy comes from what happens
  between them: don't withdraw right after depositing, and don't withdraw exactly what was
  deposited.
- Terlos is unaudited, and mainnet runs under per-asset deposit caps.
