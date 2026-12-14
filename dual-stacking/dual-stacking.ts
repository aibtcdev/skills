#!/usr/bin/env bun
/**
 * Dual Stacking skill CLI
 *
 * DEPRECATED (#510): the Dual Stacking program ended at Bitcoin block 966,350
 * (2026-09-10) and pays no further rewards. `check-status` and `get-rewards`
 * still read the contract; `enroll` and `opt-out` refuse to sign a transaction
 * unless --force is passed.
 *
 * Contract: SP1HFCRKEJ8BYW4D0E3FAWHFDX8A25PPAA83HWWZ9.dual-stacking-v2_0_4
 *
 * Usage: bun run dual-stacking/dual-stacking.ts <subcommand> [options]
 */

import { Command } from "commander";
import {
  noneCV,
  someCV,
  principalCV,
  uintCV,
  cvToJSON,
  hexToCV,
  type ClarityValue,
} from "@stacks/transactions";
import { NETWORK, getExplorerTxUrl } from "@aibtc/skills/src/lib/config/networks.js";
import { getHiroApi } from "@aibtc/skills/src/lib/services/hiro-api.js";
import { getAccount, getWalletAddress } from "@aibtc/skills/src/lib/services/x402.service.js";
import { callContract } from "@aibtc/skills/src/lib/transactions/builder.js";
import { printJson, handleError } from "@aibtc/skills/src/lib/utils/cli.js";
import { AibtcError } from "@aibtc/skills/src/lib/utils/errors.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DUAL_STACKING_CONTRACT =
  "SP1HFCRKEJ8BYW4D0E3FAWHFDX8A25PPAA83HWWZ9.dual-stacking-v2_0_4";

const DUAL_STACKING_ADDRESS = "SP1HFCRKEJ8BYW4D0E3FAWHFDX8A25PPAA83HWWZ9";
const DUAL_STACKING_NAME = "dual-stacking-v2_0_4";

/** Divisor for APR values returned by the contract (divide by 1e6 for %) */
const APR_DIVISOR = 1_000_000;

/** Divisor for sBTC amounts (1 sBTC = 1e8 sats) */
const SBTC_DECIMALS = 1e8;

/** Why this skill is deprecated (#510); also returned by check-status */
const DEPRECATION_NOTICE =
  "Dual Stacking ended at Bitcoin block 966,350 on 2026-09-10 and pays no further rewards (https://github.com/aibtcdev/skills/issues/510).";

// ---------------------------------------------------------------------------
// Deprecation guard
// ---------------------------------------------------------------------------

/**
 * Refuse a fee-paying write to the ended program unless --force was passed.
 * Runs before the wallet is touched, so nothing is signed or broadcast.
 */
function refuseUnlessForced(subcommand: "enroll" | "opt-out", force?: boolean): void {
  if (force) return;
  handleError(
    new AibtcError(
      `Dual Stacking has ended: ${subcommand} would pay a transaction fee for a program that no longer pays rewards. ${DEPRECATION_NOTICE}`,
      "SKILL_DEPRECATED",
      { subcommand, endedAtBitcoinBlock: 966350, endedOn: "2026-09-10", issue: 510 },
      "Don't run this. For BTC yield today see https://docs.stacks.co/learn/bitcoin-staking. " +
        `Re-run with --force only if you need this ${subcommand} transaction anyway.`,
      "https://docs.stacks.co/learn/dual-stacking"
    )
  );
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Call a read-only function on the dual-stacking contract
 * and return the decoded Clarity value as JSON.
 */
async function readOnly(
  functionName: string,
  args: ClarityValue[],
  sender: string
): Promise<unknown> {
  const hiro = getHiroApi(NETWORK);
  const result = await hiro.callReadOnlyFunction(
    DUAL_STACKING_CONTRACT,
    functionName,
    args,
    sender
  );

  if (!result.okay || !result.result) {
    throw new Error(
      `Contract call failed: ${result.cause ?? "unknown error"}`
    );
  }

  return cvToJSON(hexToCV(result.result));
}

/**
 * Resolve address: use provided value or fall back to active wallet
 */
async function resolveAddress(address?: string): Promise<string> {
  if (address) return address;
  return getWalletAddress();
}

// ---------------------------------------------------------------------------
// Program
// ---------------------------------------------------------------------------

const program = new Command();

program
  .name("dual-stacking")
  .description(
    "DEPRECATED: Dual Stacking ended at Bitcoin block 966,350 (2026-09-10) and pays no further rewards (#510). " +
      "Read-only: check enrollment status and query rewards earned in past cycles. " +
      "enroll and opt-out refuse to run unless --force is passed."
  )
  .version("0.1.0");

// ---------------------------------------------------------------------------
// check-status
// ---------------------------------------------------------------------------

program
  .command("check-status")
  .description(
    "Check enrollment status, APR data, minimum enrollment amount, and current cycle overview for an address. " +
      "Read-only — no wallet required unless --address is omitted."
  )
  .option(
    "--address <address>",
    "Stacks address to check (uses active wallet if omitted)"
  )
  .action(async (opts: { address?: string }) => {
    try {
      const address = await resolveAddress(opts.address);

      const [enrolledThisCycle, enrolledNextCycle, minAmount, aprData, cycleOverview] =
        await Promise.all([
          readOnly("is-enrolled-this-cycle", [principalCV(address)], address),
          readOnly("is-enrolled-in-next-cycle", [principalCV(address)], address),
          readOnly("get-minimum-enrollment-amount", [], address),
          readOnly("get-apr-data", [], address),
          readOnly("current-overview-data", [], address),
        ]);

      // Parse APR data — contract returns {min-apr: uint, max-apr: uint}
      // (falls back to the 0.5%-5% the program advertised when the contract gives nothing)
      const aprJson = aprData as { value: { "min-apr": { value: string }; "max-apr": { value: string } } };
      const minAprFromContract = aprJson?.value?.["min-apr"]?.value;
      const maxAprFromContract = aprJson?.value?.["max-apr"]?.value;
      const minAprRaw = parseInt(minAprFromContract ?? "500000", 10);
      const maxAprRaw = parseInt(maxAprFromContract ?? "5000000", 10);

      // Parse minimum enrollment — contract returns uint (sats * 1e8)
      const minAmountJson = minAmount as { value: string };
      const minEnrollmentRaw = parseInt(minAmountJson?.value ?? "10000", 10);

      // Parse cycleOverview — contract returns a tuple, cvToJSON gives {type, value: {field: {type, value}}}
      const overviewVal = (cycleOverview as { value: Record<string, { value: string }> })?.value ?? {};
      const parsedOverview = {
        currentCycleId: parseInt(overviewVal["cycle-id"]?.value ?? "0", 10),
        snapshotIndex: parseInt(overviewVal["snapshot-index"]?.value ?? "0", 10),
        snapshotsPerCycle: parseInt(overviewVal["snapshots-per-cycle"]?.value ?? "0", 10),
      };

      printJson({
        deprecated: DEPRECATION_NOTICE,
        address,
        network: NETWORK,
        enrolledThisCycle: (enrolledThisCycle as { value: boolean })?.value ?? false,
        enrolledNextCycle: (enrolledNextCycle as { value: boolean })?.value ?? false,
        minimumEnrollmentSats: minEnrollmentRaw,
        apr: {
          minApr: minAprRaw / APR_DIVISOR,
          maxApr: maxAprRaw / APR_DIVISOR,
          unit: "%",
          source: minAprFromContract && maxAprFromContract ? "contract" : "fallback",
          note:
            "Historical rates of the ended program, not a current yield: enrolling now earns nothing. " +
            "Values marked source=fallback are hard-coded defaults, not read from the contract.",
        },
        cycleOverview: parsedOverview,
      });
    } catch (error) {
      handleError(error);
    }
  });

// ---------------------------------------------------------------------------
// enroll
// ---------------------------------------------------------------------------

program
  .command("enroll")
  .description(
    "DEPRECATED: refuses to run unless --force is passed. The program has ended, so enrolling pays a fee and earns nothing. " +
      "With --force, sends the enroll contract call (optionally directing rewards to another address). " +
      "Requires an unlocked wallet."
  )
  .option(
    "--reward-address <address>",
    "Stacks address to receive rewards (defaults to caller's address)"
  )
  .option("--force", "Send the transaction even though the program has ended (#510)")
  .action(async (opts: { rewardAddress?: string; force?: boolean }) => {
    refuseUnlessForced("enroll", opts.force);
    try {
      const account = await getAccount();

      // Build the rewarded-address argument:
      // pass (some <principal>) to direct rewards to a different address, else (none)
      const rewardedAddressArg = opts.rewardAddress
        ? someCV(principalCV(opts.rewardAddress))
        : noneCV();

      const result = await callContract(account, {
        contractAddress: DUAL_STACKING_ADDRESS,
        contractName: DUAL_STACKING_NAME,
        functionName: "enroll",
        functionArgs: [rewardedAddressArg],
      });

      printJson({
        success: true,
        txid: result.txid,
        enrolledAddress: account.address,
        rewardAddress: opts.rewardAddress ?? account.address,
        network: NETWORK,
        explorerUrl: getExplorerTxUrl(result.txid, NETWORK),
      });
    } catch (error) {
      handleError(error);
    }
  });

// ---------------------------------------------------------------------------
// opt-out
// ---------------------------------------------------------------------------

program
  .command("opt-out")
  .description(
    "DEPRECATED: refuses to run unless --force is passed. The program has ended, so opting out pays a fee and there are no rewards left to stop. " +
      "With --force, sends the opt-out contract call. Requires an unlocked wallet."
  )
  .option("--force", "Send the transaction even though the program has ended (#510)")
  .action(async (opts: { force?: boolean }) => {
    refuseUnlessForced("opt-out", opts.force);
    try {
      const account = await getAccount();

      const result = await callContract(account, {
        contractAddress: DUAL_STACKING_ADDRESS,
        contractName: DUAL_STACKING_NAME,
        functionName: "opt-out",
        functionArgs: [],
      });

      printJson({
        success: true,
        txid: result.txid,
        address: account.address,
        network: NETWORK,
        explorerUrl: getExplorerTxUrl(result.txid, NETWORK),
      });
    } catch (error) {
      handleError(error);
    }
  });

// ---------------------------------------------------------------------------
// get-rewards
// ---------------------------------------------------------------------------

program
  .command("get-rewards")
  .description(
    "Get earned rewards for a specific cycle and address. Read-only — no wallet required unless --address is omitted."
  )
  .requiredOption("--cycle <n>", "Cycle number to query")
  .option(
    "--address <address>",
    "Stacks address to check (uses active wallet if omitted)"
  )
  .option("--rollback <n>", "Rollback offset (default: 0)", "0")
  .action(async (opts: { cycle: string; address?: string; rollback: string }) => {
    try {
      const cycle = parseInt(opts.cycle, 10);
      if (isNaN(cycle) || cycle < 0) {
        throw new Error("--cycle must be a non-negative integer");
      }

      const rollback = parseInt(opts.rollback, 10);
      if (isNaN(rollback) || rollback < 0) {
        throw new Error("--rollback must be a non-negative integer");
      }

      const address = await resolveAddress(opts.address);

      const rewardData = await readOnly(
        "reward-amount-for-cycle-and-address",
        [uintCV(cycle), uintCV(rollback), principalCV(address)],
        address
      );

      // The contract returns a uint (sats)
      const rewardJson = rewardData as { value: string };
      const rewardSats = parseInt(rewardJson?.value ?? "0", 10);

      printJson({
        address,
        cycle,
        rollback,
        rewardSats,
        rewardBtc: (rewardSats / SBTC_DECIMALS).toFixed(8),
        network: NETWORK,
      });
    } catch (error) {
      handleError(error);
    }
  });

// ---------------------------------------------------------------------------
// Parse
// ---------------------------------------------------------------------------

program.parse(process.argv);
