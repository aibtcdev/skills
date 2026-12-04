import { ClarityValue, serializeCV } from "@stacks/transactions";
import { getApiBaseUrl, type Network } from "../config/networks.js";
import { parseContractId } from "../config/contracts.js";
import { getHiroApiKey, getStacksApiUrl } from "../utils/storage.js";

// ============================================================================
// Types
// ============================================================================

/**
 * Custom error for Hiro API rate limit responses (429)
 */
export class HiroApiRateLimitError extends Error {
  constructor(
    message: string,
    public readonly retryAfterSeconds: number
  ) {
    super(message);
    this.name = "HiroApiRateLimitError";
  }
}

/**
 * Non-2xx answer from the Hiro API. Carries the HTTP status so callers can
 * tell "not found" (404) apart from an outage without reading message text.
 * The message keeps the historical `Hiro API error (<status>): <body>` form.
 */
export class HiroApiError extends Error {
  constructor(
    message: string,
    public readonly status: number
  ) {
    super(message);
    this.name = "HiroApiError";
  }
}

export interface AccountInfo {
  balance: string;
  locked: string;
  nonce: number;
  balanceProof: string;
  nonceProof: string;
}

/**
 * Extended nonce info (mempool-aware, with gap detection). Read from
 * /extended/v3/principals/{principal}/nonces and kept in the field names
 * callers have always used.
 */
export interface NonceInfo {
  last_mempool_tx_nonce: number | null;
  last_executed_tx_nonce: number | null;
  possible_next_nonce: number;
  detected_missing_nonces: number[];
  detected_mempool_nonces: number[];
}

/**
 * STX balance in the field names callers have always used. Read from
 * /extended/v3/principals/{principal}/balances/stx: `balance` is the total
 * (locked included), `locked` is "0" when nothing is locked.
 */
export interface StxBalance {
  balance: string;
  locked: string;
  lock_height: number;
  lock_tx_id: string;
  burnchain_lock_height: number;
  burnchain_unlock_height: number;
}

export interface TokenBalance {
  balance: string;
}

export interface FungibleTokenHolding {
  asset_identifier: string;
  balance: string;
}

export interface NonFungibleTokenHolding {
  asset_identifier: string;
  value: {
    hex: string;
    repr: string;
  };
}

/** STX plus every fungible token the principal holds, keyed by asset identifier. */
export interface AccountBalances {
  stx: StxBalance;
  fungible_tokens: Record<string, TokenBalance>;
}

/**
 * A transaction from a principal's history, in the v1 field names. The v3
 * principal history returns a summary, so fields it does not carry (post
 * conditions, function args, tx result) are absent: fetch the transaction
 * with getTransaction() when you need them.
 */
export interface AccountTransaction {
  tx_id: string;
  tx_type: string;
  tx_status: string;
  nonce: number;
  fee_rate: string;
  sender_address: string;
  sponsored: boolean;
  sponsor_address?: string;
  block_hash?: string;
  block_height?: number;
  burn_block_height?: number;
  burn_block_time?: number;
  token_transfer?: { recipient_address: string; amount: string; memo?: string };
  contract_call?: { contract_id: string; function_name: string };
}

/** One page of a principal's history plus the cursor for the next (older) page, or null at the end. */
export interface AccountTransactionsPage {
  total: number;
  results: AccountTransaction[];
  next_cursor: string | null;
}

// v3 response shapes (https://docs.hiro.so/en/apis/stacks-blockchain-api/v1-to-v3-migration)

interface V3Cursor {
  next: string | null;
  previous: string | null;
  current: string | null;
}

interface V3Page<T> {
  total: number;
  limit: number;
  cursor: V3Cursor | null;
  results: T[];
}

interface V3StxBalance {
  balance: string;
  available?: string;
  locked: {
    amount: string;
    lock_tx_id: string;
    stacks_lock_height: number;
    burn_lock_height: number;
    burn_unlock_height: number;
    pox_version?: number;
  } | null;
  mempool: { estimated_balance: string; inbound: string; outbound: string } | null;
}

interface V3FtBalance {
  asset_identifier: string;
  balance: string;
}

/** Response of GET /extended/v3/principals/{principal}/nonces. */
export interface V3Nonces {
  next_nonce: number;
  last_confirmed_nonce: number | null;
  mempool: { last_nonce: number | null; pending_nonces: number[]; missing_nonces: number[] } | null;
}

interface V3PrincipalTransaction {
  transaction: {
    tx_id: string;
    type: string;
    status: string;
    fee_rate: string;
    sender: { address: string; nonce: number };
    sponsor: { address: string; nonce?: number } | null;
    block?: { height: number; hash: string; time?: number } | null;
    bitcoin_block?: { height: number; time: number } | null;
    token_transfer?: { recipient: string; amount: string; memo?: { hex: string; repr: string } };
    contract_call?: { contract_id: string; function_name: string };
  };
}

/** v3 pages hold at most 50 items. */
const V3_MAX_PAGE = 50;
/** Stop a cursor walk after this many pages so a looping cursor can't spin forever. */
const V3_MAX_PAGES = 200;

function toStxBalance(v3: V3StxBalance): StxBalance {
  return {
    balance: v3.balance,
    locked: v3.locked?.amount ?? "0",
    lock_tx_id: v3.locked?.lock_tx_id ?? "",
    lock_height: v3.locked?.stacks_lock_height ?? 0,
    burnchain_lock_height: v3.locked?.burn_lock_height ?? 0,
    burnchain_unlock_height: v3.locked?.burn_unlock_height ?? 0,
  };
}

/** Map a v3 nonces answer to the v1 field names callers read. */
export function toNonceInfo(v3: V3Nonces): NonceInfo {
  return {
    possible_next_nonce: v3.next_nonce,
    last_executed_tx_nonce: v3.last_confirmed_nonce ?? null,
    last_mempool_tx_nonce: v3.mempool?.last_nonce ?? null,
    detected_mempool_nonces: v3.mempool?.pending_nonces ?? [],
    detected_missing_nonces: v3.mempool?.missing_nonces ?? [],
  };
}

function toAccountTransaction(item: V3PrincipalTransaction): AccountTransaction {
  const tx = item.transaction;
  const out: AccountTransaction = {
    tx_id: tx.tx_id,
    tx_type: tx.type,
    tx_status: tx.status,
    nonce: tx.sender.nonce,
    fee_rate: tx.fee_rate,
    sender_address: tx.sender.address,
    sponsored: tx.sponsor != null,
  };
  if (tx.sponsor) out.sponsor_address = tx.sponsor.address;
  if (tx.block) {
    out.block_hash = tx.block.hash;
    out.block_height = tx.block.height;
  }
  if (tx.bitcoin_block) {
    out.burn_block_height = tx.bitcoin_block.height;
    out.burn_block_time = tx.bitcoin_block.time;
  }
  if (tx.token_transfer) {
    out.token_transfer = {
      recipient_address: tx.token_transfer.recipient,
      amount: tx.token_transfer.amount,
      ...(tx.token_transfer.memo ? { memo: tx.token_transfer.memo.hex } : {}),
    };
  }
  if (tx.contract_call) {
    out.contract_call = { contract_id: tx.contract_call.contract_id, function_name: tx.contract_call.function_name };
  }
  return out;
}

export interface Transaction {
  tx_id: string;
  nonce: number;
  fee_rate: string;
  sender_address: string;
  sponsored: boolean;
  post_condition_mode: string;
  post_conditions: unknown[];
  anchor_mode: string;
  tx_status: string;
  receipt_time: number;
  receipt_time_iso: string;
  tx_type: string;
  block_hash?: string;
  block_height?: number;
  burn_block_time?: number;
  canonical?: boolean;
  tx_result?: {
    hex: string;
    repr: string;
  };
}

export interface ContractInfo {
  tx_id: string;
  contract_id: string;
  block_height: number;
  source_code: string;
  abi: string;
}

export interface ContractInterface {
  functions: Array<{
    name: string;
    access: string;
    args: Array<{ name: string; type: string }>;
    outputs: { type: string };
  }>;
  variables: Array<{
    name: string;
    access: string;
    type: string;
  }>;
  maps: Array<{
    name: string;
    key: string;
    value: string;
  }>;
  fungible_tokens: Array<{ name: string }>;
  non_fungible_tokens: Array<{ name: string; type: string }>;
}

export interface BlockInfo {
  hash: string;
  height: number;
  canonical: boolean;
  burn_block_hash: string;
  burn_block_height: number;
  burn_block_time: number;
  parent_block_hash: string;
  parent_microblock_hash: string;
  parent_microblock_sequence: number;
  txs: string[];
  microblocks_accepted: string[];
  microblocks_streamed: string[];
  execution_cost_read_count: number;
  execution_cost_read_length: number;
  execution_cost_runtime: number;
  execution_cost_write_count: number;
  execution_cost_write_length: number;
}

export interface MempoolTransaction {
  tx_id: string;
  tx_status: string;
  tx_type: string;
  receipt_time: number;
  receipt_time_iso: string;
  fee_rate: string;
  sender_address: string;
  nonce: number;
}

export interface PoxInfo {
  contract_id: string;
  /** sBTC token contract pox-5 pays rewards in (not always the network's default sBTC). */
  pox_5_sbtc_contract?: string;
  pox_activation_threshold_ustx: number;
  first_burnchain_block_height: number;
  current_burnchain_block_height: number;
  prepare_phase_block_length: number;
  reward_phase_block_length: number;
  reward_slots: number;
  rejection_fraction: number;
  total_liquid_supply_ustx: number;
  current_cycle: {
    id: number;
    min_threshold_ustx: number;
    stacked_ustx: number;
    is_pox_active: boolean;
  };
  next_cycle: {
    id: number;
    min_threshold_ustx: number;
    min_increment_ustx: number;
    stacked_ustx: number;
    prepare_phase_start_block_height: number;
    blocks_until_prepare_phase: number;
    reward_phase_start_block_height: number;
    blocks_until_reward_phase: number;
    ustx_until_pox_rejection: number;
  };
  min_amount_ustx: number;
  prepare_cycle_length: number;
  reward_cycle_id: number;
  reward_cycle_length: number;
  rejection_votes_left_required: number;
  next_reward_cycle_in: number;
}

export interface NftHolding {
  asset_identifier: string;
  value: {
    hex: string;
    repr: string;
  };
  block_height: number;
  tx_id: string;
}

export interface NftEvent {
  sender: string;
  recipient: string;
  asset_identifier: string;
  value: {
    hex: string;
    repr: string;
  };
  tx_id: string;
  block_height: number;
}

export interface BnsName {
  name: string;
  address: string;
  blockchain: string;
  expire_block: number;
  grace_period: number;
  last_txid: string;
  resolver: string;
  status: string;
  zonefile: string;
  zonefile_hash: string;
}

// BNS V2 API Types
export interface BnsV2NameData {
  name_string: string;
  namespace_string: string;
  full_name: string;
  owner: string;
  registered_at: string;
  renewal_height: string;
  stx_burn: string;
  revoked: boolean;
  imported_at: string;
  preordered_by: string;
  is_valid: boolean;
}

export interface BnsV2NameResponse {
  current_burn_block: number;
  status: string;
  is_managed: boolean;
  data: BnsV2NameData;
}

export interface BnsV2NamesOwnedResponse {
  total: number;
  current_burn_block: number;
  names: Array<{
    full_name: string;
    name_string: string;
    namespace_string: string;
    owner: string;
    registered_at: number;
    renewal_height: number;
    stx_burn: string;
  }>;
}

export interface FeeEstimation {
  estimated_cost: {
    read_count: number;
    read_length: number;
    runtime: number;
    write_count: number;
    write_length: number;
  };
  estimated_cost_scalar: number;
  estimations: Array<{
    fee: number;
    fee_rate: number;
  }>;
  cost_scalar_change_by_byte: number;
}

/**
 * Fee priorities from the mempool.
 * Values are in micro-STX.
 */
export interface MempoolFeePriorities {
  no_priority: number;
  low_priority: number;
  medium_priority: number;
  high_priority: number;
}

/**
 * Response from /extended/v2/mempool/fees endpoint.
 * Contains fee priorities for different transaction types.
 */
export interface MempoolFeeResponse {
  all: MempoolFeePriorities;
  token_transfer: MempoolFeePriorities;
  contract_call: MempoolFeePriorities;
  smart_contract: MempoolFeePriorities;
}

export interface TokenMetadata {
  name: string;
  symbol: string;
  decimals: number;
  total_supply: string;
  token_uri?: string;
  description?: string;
  image_uri?: string;
  image_thumbnail_uri?: string;
  image_canonical_uri?: string;
  tx_id: string;
  sender_address: string;
  contract_principal: string;
}

// ============================================================================
// Hiro API Service
// ============================================================================

export class HiroApiService {
  private defaultBaseUrl: string;
  private mempoolFeesCache: { data: MempoolFeeResponse; expires: number } | null = null;

  constructor(private network: Network) {
    this.defaultBaseUrl = getApiBaseUrl(network);
  }

  /**
   * Helper function to attempt a single fetch request.
   * Extracted to enable retry logic in the main fetch() method.
   */
  private async attemptFetch<T>(path: string, options?: RequestInit): Promise<T> {
    const apiKey = (await getHiroApiKey()) || process.env.HIRO_API_KEY || "";
    const baseUrl = (await getStacksApiUrl()) || this.defaultBaseUrl;
    const url = `${baseUrl}${path}`;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...(apiKey ? { "x-hiro-api-key": apiKey } : {}),
      ...(options?.headers as Record<string, string>),
    };
    const response = await fetch(url, {
      ...options,
      headers,
    });

    if (!response.ok) {
      if (response.status === 429) {
        const parsed = parseInt(response.headers.get("Retry-After") ?? "", 10);
        const retryAfterSeconds = isNaN(parsed) ? 60 : parsed;
        throw new HiroApiRateLimitError(
          `Hiro API rate limit exceeded. Retry after ${retryAfterSeconds}s`,
          retryAfterSeconds
        );
      }

      const errorText = await response.text();
      throw new HiroApiError(`Hiro API error (${response.status}): ${errorText}`, response.status);
    }

    return response.json();
  }

  /**
   * Fetch data from the Hiro API with automatic retry on rate limits.
   * Retries up to 3 times with exponential backoff (1s, 2s, 4s).
   * Respects Retry-After header if present.
   */
  private async fetch<T>(path: string, options?: RequestInit): Promise<T> {
    const backoffDelays = [1000, 2000, 4000];
    const maxAttempts = backoffDelays.length + 1;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        return await this.attemptFetch<T>(path, options);
      } catch (error) {
        if (!(error instanceof HiroApiRateLimitError) || attempt === maxAttempts - 1) {
          throw error;
        }

        const retryAfterMs = error.retryAfterSeconds * 1000;
        const delay = Math.max(retryAfterMs, backoffDelays[attempt]);
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }

    throw new Error("Unreachable: loop always returns or throws");
  }

  // ==========================================================================
  // Account Operations
  // ==========================================================================

  async getAccountInfo(address: string): Promise<AccountInfo> {
    return this.fetch<AccountInfo>(`/v2/accounts/${address}`);
  }

  async getStxBalance(address: string): Promise<StxBalance> {
    const v3 = await this.fetch<V3StxBalance>(`/extended/v3/principals/${address}/balances/stx`);
    return toStxBalance(v3);
  }

  /**
   * Every fungible token balance the principal holds, keyed by asset
   * identifier. v3 pages these (50 at most per page), so this follows
   * `cursor.next` until the last page.
   */
  async getFungibleTokenBalances(address: string): Promise<Record<string, TokenBalance>> {
    const tokens: Record<string, TokenBalance> = {};
    let cursor: string | null = null;
    for (let page = 0; page < V3_MAX_PAGES; page++) {
      const params = new URLSearchParams({ limit: String(V3_MAX_PAGE) });
      if (cursor) params.set("cursor", cursor);
      const data: V3Page<V3FtBalance> = await this.fetch<V3Page<V3FtBalance>>(
        `/extended/v3/principals/${address}/balances/ft?${params.toString()}`
      );
      for (const ft of data.results) {
        tokens[ft.asset_identifier] = { balance: ft.balance };
      }
      const next: string | null = data.cursor?.next ?? null;
      if (!next || next === cursor || data.results.length === 0) return tokens;
      cursor = next;
    }
    throw new Error(`Hiro API: fungible token balances for ${address} did not end after ${V3_MAX_PAGES} pages`);
  }

  async getAccountBalances(address: string): Promise<AccountBalances> {
    const [stx, fungible_tokens] = await Promise.all([
      this.getStxBalance(address),
      this.getFungibleTokenBalances(address),
    ]);
    return { stx, fungible_tokens };
  }

  /**
   * One page of the principal's transaction history, newest first. Pass the
   * returned `next_cursor` back as `cursor` for the next (older) page.
   */
  async getAccountTransactionsPage(
    address: string,
    options?: { limit?: number; cursor?: string | null }
  ): Promise<AccountTransactionsPage> {
    const params = new URLSearchParams({
      limit: String(Math.min(Math.max(options?.limit ?? 20, 1), V3_MAX_PAGE)),
    });
    if (options?.cursor) params.set("cursor", options.cursor);
    const data = await this.fetch<V3Page<V3PrincipalTransaction>>(
      `/extended/v3/principals/${address}/transactions?${params.toString()}`
    );
    return {
      total: data.total,
      results: data.results.map(toAccountTransaction),
      next_cursor: data.cursor?.next ?? null,
    };
  }

  /**
   * Transaction history with limit/offset paging, as before. v3 pages by
   * cursor only, so this walks pages from the newest until `offset + limit`
   * transactions are in hand (or the history ends) and slices.
   */
  async getAccountTransactions(
    address: string,
    options?: { limit?: number; offset?: number }
  ): Promise<{ limit: number; offset: number; total: number; results: AccountTransaction[] }> {
    const limit = options?.limit ?? 20;
    const offset = options?.offset ?? 0;
    const wanted = offset + limit;
    const collected: AccountTransaction[] = [];
    let total = 0;
    let cursor: string | null = null;
    for (let page = 0; page < V3_MAX_PAGES; page++) {
      const data: AccountTransactionsPage = await this.getAccountTransactionsPage(address, {
        limit: V3_MAX_PAGE,
        cursor,
      });
      total = data.total;
      collected.push(...data.results);
      if (collected.length >= wanted || !data.next_cursor || data.next_cursor === cursor || data.results.length === 0) {
        break;
      }
      cursor = data.next_cursor;
    }
    return { limit, offset, total, results: collected.slice(offset, wanted) };
  }

  async getAccountNonce(address: string): Promise<number> {
    const info = await this.getAccountInfo(address);
    return info.nonce;
  }

  /**
   * Get extended nonce info including mempool and missing nonce detection.
   * Uses /extended/v3/principals/{principal}/nonces, which accounts for
   * mempool transactions and detects nonce gaps.
   */
  async getNonceInfo(address: string): Promise<NonceInfo> {
    const v3 = await this.fetch<V3Nonces>(`/extended/v3/principals/${address}/nonces`);
    return toNonceInfo(v3);
  }

  // ==========================================================================
  // Token Operations
  // ==========================================================================

  async getTokenBalance(address: string, contractId: string): Promise<string> {
    const fungibleTokens = await this.getFungibleTokenBalances(address);
    const tokenKey = Object.keys(fungibleTokens).find(
      (key) => key.startsWith(contractId + "::") || key === contractId
    );
    if (!tokenKey) {
      return "0";
    }
    return fungibleTokens[tokenKey].balance;
  }

  async getTokenMetadata(contractId: string): Promise<TokenMetadata | null> {
    try {
      return await this.fetch<TokenMetadata>(`/metadata/v1/ft/${contractId}`);
    } catch (error) {
      if (error instanceof Error && error.message.includes("404")) {
        return null;
      }
      throw error;
    }
  }

  async getTokenHolders(
    contractId: string,
    options?: { limit?: number; offset?: number }
  ): Promise<{ limit: number; offset: number; total: number; results: Array<{ address: string; balance: string }> }> {
    const params = new URLSearchParams();
    if (options?.limit) params.set("limit", options.limit.toString());
    if (options?.offset) params.set("offset", options.offset.toString());

    const query = params.toString() ? `?${params.toString()}` : "";
    return this.fetch(`/extended/v1/tokens/ft/${contractId}/holders${query}`);
  }

  async getUserTokens(address: string): Promise<FungibleTokenHolding[]> {
    const fungibleTokens = await this.getFungibleTokenBalances(address);
    return Object.entries(fungibleTokens).map(([asset_identifier, data]) => ({
      asset_identifier,
      balance: data.balance,
    }));
  }

  // ==========================================================================
  // NFT Operations
  // ==========================================================================

  async getNftHoldings(
    address: string,
    options?: { limit?: number; offset?: number; asset_identifiers?: string[] }
  ): Promise<{ limit: number; offset: number; total: number; results: NftHolding[] }> {
    const params = new URLSearchParams();
    if (options?.limit) params.set("limit", options.limit.toString());
    if (options?.offset) params.set("offset", options.offset.toString());
    if (options?.asset_identifiers) {
      options.asset_identifiers.forEach((id) => params.append("asset_identifiers", id));
    }

    const query = params.toString() ? `?${params.toString()}` : "";
    return this.fetch(`/extended/v1/tokens/nft/holdings${query}&principal=${address}`);
  }

  async getNftEvents(
    contractId: string,
    options?: { limit?: number; offset?: number }
  ): Promise<{ limit: number; offset: number; total: number; results: NftEvent[] }> {
    const params = new URLSearchParams();
    if (options?.limit) params.set("limit", options.limit.toString());
    if (options?.offset) params.set("offset", options.offset.toString());

    const query = params.toString() ? `?${params.toString()}` : "";
    return this.fetch(`/extended/v1/tokens/nft/history${query}&asset_identifier=${contractId}`);
  }

  async getNftMetadata(contractId: string, tokenId: number): Promise<unknown> {
    return this.fetch(`/metadata/v1/nft/${contractId}/${tokenId}`);
  }

  // ==========================================================================
  // Contract Operations
  // ==========================================================================

  async getContractInfo(contractId: string): Promise<ContractInfo> {
    return this.fetch<ContractInfo>(`/extended/v1/contract/${contractId}`);
  }

  async getContractInterface(contractId: string): Promise<ContractInterface> {
    const { address, name } = parseContractId(contractId);
    return this.fetch<ContractInterface>(`/v2/contracts/interface/${address}/${name}`);
  }

  async getContractSource(contractId: string): Promise<{ source: string; publish_height: number }> {
    const { address, name } = parseContractId(contractId);
    return this.fetch(`/v2/contracts/source/${address}/${name}`);
  }

  async callReadOnlyFunction(
    contractId: string,
    functionName: string,
    functionArgs: ClarityValue[],
    senderAddress: string
  ): Promise<{ okay: boolean; result?: string; cause?: string }> {
    const { address, name } = parseContractId(contractId);

    const body = {
      sender: senderAddress,
      arguments: functionArgs.map((arg) => {
        const serialized = serializeCV(arg);
        // serializeCV returns hex string in newer versions, Uint8Array in older
        if (typeof serialized === "string") {
          return serialized;
        }
        return Buffer.from(serialized).toString("hex");
      }),
    };

    return this.fetch(`/v2/contracts/call-read/${address}/${name}/${functionName}`, {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  async getContractEvents(
    contractId: string,
    options?: { limit?: number; offset?: number }
  ): Promise<{ limit: number; offset: number; results: unknown[] }> {
    const params = new URLSearchParams();
    if (options?.limit) params.set("limit", options.limit.toString());
    if (options?.offset) params.set("offset", options.offset.toString());

    const query = params.toString() ? `?${params.toString()}` : "";
    return this.fetch(`/extended/v1/contract/${contractId}/events${query}`);
  }

  // ==========================================================================
  // Transaction Operations
  // ==========================================================================

  async getTransaction(txid: string): Promise<Transaction> {
    return this.fetch<Transaction>(`/extended/v1/tx/${txid}`);
  }

  async getTransactionStatus(txid: string): Promise<{
    status: string;
    block_height?: number;
    tx_result?: unknown;
  }> {
    try {
      const tx = await this.getTransaction(txid);
      return {
        status: tx.tx_status,
        block_height: tx.block_height,
        tx_result: tx.tx_result,
      };
    } catch (error) {
      if (error instanceof Error && error.message.includes("404")) {
        return { status: "pending" };
      }
      throw error;
    }
  }

  async searchTransactions(
    query: string,
    options?: { limit?: number; offset?: number }
  ): Promise<{ results: Transaction[] }> {
    const params = new URLSearchParams();
    params.set("query", query);
    if (options?.limit) params.set("limit", options.limit.toString());
    if (options?.offset) params.set("offset", options.offset.toString());

    return this.fetch(`/extended/v1/search?${params.toString()}`);
  }

  async getMempoolTransactions(
    options?: { sender_address?: string; recipient_address?: string; limit?: number; offset?: number }
  ): Promise<{ limit: number; offset: number; total: number; results: MempoolTransaction[] }> {
    const params = new URLSearchParams();
    if (options?.sender_address) params.set("sender_address", options.sender_address);
    if (options?.recipient_address) params.set("recipient_address", options.recipient_address);
    if (options?.limit) params.set("limit", options.limit.toString());
    if (options?.offset) params.set("offset", options.offset.toString());

    const query = params.toString() ? `?${params.toString()}` : "";
    return this.fetch(`/extended/v1/tx/mempool${query}`);
  }

  async estimateFee(txPayload: string): Promise<FeeEstimation> {
    return this.fetch("/v2/fees/transaction", {
      method: "POST",
      body: JSON.stringify({ transaction_payload: txPayload }),
    });
  }

  /**
   * Get fee priorities from the mempool.
   * Returns estimated fees (in micro-STX) for different priority levels
   * and transaction types.
   *
   * Cached for 60 seconds to reduce API load.
   */
  async getMempoolFees(): Promise<MempoolFeeResponse> {
    const now = Date.now();
    if (this.mempoolFeesCache && now < this.mempoolFeesCache.expires) {
      return this.mempoolFeesCache.data;
    }

    const data = await this.fetch<MempoolFeeResponse>("/extended/v2/mempool/fees");
    this.mempoolFeesCache = { data, expires: now + 60000 }; // 60s TTL
    return data;
  }

  // ==========================================================================
  // Block Operations
  // ==========================================================================

  async getBlockByHeight(height: number): Promise<BlockInfo> {
    return this.fetch<BlockInfo>(`/extended/v1/block/by_height/${height}`);
  }

  async getBlockByHash(hash: string): Promise<BlockInfo> {
    return this.fetch<BlockInfo>(`/extended/v1/block/${hash}`);
  }

  async getLatestBlock(): Promise<BlockInfo> {
    const response = await this.fetch<{ results: BlockInfo[] }>("/extended/v1/block?limit=1");
    if (!response.results.length) {
      throw new Error("No blocks found");
    }
    return response.results[0];
  }

  async getBlocks(
    options?: { limit?: number; offset?: number }
  ): Promise<{ limit: number; offset: number; total: number; results: BlockInfo[] }> {
    const params = new URLSearchParams();
    if (options?.limit) params.set("limit", options.limit.toString());
    if (options?.offset) params.set("offset", options.offset.toString());

    const query = params.toString() ? `?${params.toString()}` : "";
    return this.fetch(`/extended/v1/block${query}`);
  }

  // ==========================================================================
  // Stacking / PoX Operations
  // ==========================================================================

  async getPoxInfo(): Promise<PoxInfo> {
    return this.fetch<PoxInfo>("/v2/pox");
  }

  /** Inbound STX transfers to the principal (v3 cursor envelope, newest first). */
  async getStackerInfo(address: string): Promise<unknown> {
    return this.fetch(`/extended/v3/principals/${address}/transfers/stx/inbound`);
  }

  // ==========================================================================
  // BNS Operations
  // ==========================================================================

  async getBnsNameInfo(name: string): Promise<BnsName> {
    return this.fetch<BnsName>(`/v1/names/${name}`);
  }

  async getBnsNamesOwnedByAddress(
    address: string
  ): Promise<{ names: string[] }> {
    return this.fetch(`/v1/addresses/stacks/${address}`);
  }

  async getBnsNamePrice(name: string): Promise<{ units: string; amount: string }> {
    const [namespace] = name.split(".").reverse();
    return this.fetch(`/v2/prices/names/${namespace}/${name}`);
  }

  async resolveBnsName(name: string): Promise<string | null> {
    try {
      const info = await this.getBnsNameInfo(name);
      return info.address;
    } catch (error) {
      if (error instanceof Error && (error.message.includes("404") || error.message.includes("not found"))) {
        return null;
      }
      throw error;
    }
  }

  // ==========================================================================
  // Network Status
  // ==========================================================================

  async getNetworkStatus(): Promise<{
    server_version: string;
    status: string;
    chain_tip: {
      block_height: number;
      block_hash: string;
      index_block_hash: string;
      microblock_hash: string;
      microblock_sequence: number;
    };
  }> {
    return this.fetch("/extended/v1/status");
  }

  async getCoreApiInfo(): Promise<{
    peer_version: number;
    pox_consensus: string;
    burn_block_height: number;
    stable_pox_consensus: string;
    stable_burn_block_height: number;
    server_version: string;
    network_id: number;
    parent_network_id: number;
    stacks_tip_height: number;
    stacks_tip: string;
    stacks_tip_consensus_hash: string;
    genesis_chainstate_hash: string;
  }> {
    return this.fetch("/v2/info");
  }
}

// ============================================================================
// Helper Functions
// ============================================================================

let _hiroApiInstance: HiroApiService | null = null;

/**
 * A `client` for @stacks/transactions builders and fetch helpers that use
 * the same Stacks API as HiroApiService: the configured custom URL (falling
 * back to Hiro for `network`) and the Hiro API key. Without it, a builder
 * called without an explicit `nonce` looks the nonce up on the public Hiro
 * API, ignoring both settings.
 */
export async function getStacksClient(
  network: Network
): Promise<{ baseUrl: string; fetch: (url: string, init?: RequestInit) => Promise<Response> }> {
  const baseUrl = (await getStacksApiUrl()) || getApiBaseUrl(network);
  const apiKey = (await getHiroApiKey()) || process.env.HIRO_API_KEY || "";
  return {
    baseUrl,
    fetch: (url, init) => {
      if (!apiKey) return fetch(url, init);
      const headers = new Headers(init?.headers);
      headers.set("x-hiro-api-key", apiKey);
      return fetch(url, { ...init, headers });
    },
  };
}

export function getHiroApi(network: Network): HiroApiService {
  if (!_hiroApiInstance || _hiroApiInstance["network"] !== network) {
    _hiroApiInstance = new HiroApiService(network);
  }
  return _hiroApiInstance;
}

export async function getStxBalance(
  address: string,
  network: Network
): Promise<{ stx: string; stxLocked: string }> {
  const api = getHiroApi(network);
  const balance = await api.getStxBalance(address);
  return {
    stx: balance.balance,
    stxLocked: balance.locked,
  };
}

export async function getTransactionStatus(
  txid: string,
  network: Network
): Promise<{ status: string; block_height?: number; tx_result?: unknown }> {
  const api = getHiroApi(network);
  return api.getTransactionStatus(txid);
}

// ============================================================================
// BNS V2 API Service (for .btc names)
// ============================================================================

const BNSV2_API_URL = "https://api.bnsv2.com";

export class BnsV2ApiService {
  private baseUrl: string;

  constructor() {
    this.baseUrl = BNSV2_API_URL;
  }

  private async fetch<T>(path: string, options?: RequestInit): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const response = await fetch(url, {
      ...options,
      headers: {
        "Content-Type": "application/json",
        ...options?.headers,
      },
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`BNS V2 API error (${response.status}): ${errorText}`);
    }

    return response.json();
  }

  /**
   * Get BNS V2 name info
   */
  async getNameInfo(name: string): Promise<BnsV2NameResponse> {
    const fullName = name.endsWith(".btc") ? name : `${name}.btc`;
    return this.fetch<BnsV2NameResponse>(`/names/${fullName}`);
  }

  /**
   * Get names owned by an address
   */
  async getNamesOwnedByAddress(address: string): Promise<BnsV2NamesOwnedResponse> {
    return this.fetch<BnsV2NamesOwnedResponse>(`/names/address/${address}/valid`);
  }

  /**
   * Check if a name exists (is registered)
   */
  async nameExists(name: string): Promise<boolean> {
    try {
      const info = await this.getNameInfo(name);
      return info.status === "active" && info.data.is_valid && !info.data.revoked;
    } catch (error) {
      if (error instanceof Error && error.message.includes("404")) {
        return false;
      }
      if (error instanceof Error && error.message.includes("Name not found")) {
        return false;
      }
      throw error;
    }
  }

  /**
   * Resolve a name to an address
   */
  async resolveName(name: string): Promise<string | null> {
    try {
      const info = await this.getNameInfo(name);
      if (info.status === "active" && info.data.is_valid && !info.data.revoked) {
        return info.data.owner;
      }
      return null;
    } catch (error) {
      if (error instanceof Error && (error.message.includes("404") || error.message.includes("Name not found"))) {
        return null;
      }
      throw error;
    }
  }
}

// BNS V2 singleton
let _bnsV2ApiInstance: BnsV2ApiService | null = null;

export function getBnsV2Api(): BnsV2ApiService {
  if (!_bnsV2ApiInstance) {
    _bnsV2ApiInstance = new BnsV2ApiService();
  }
  return _bnsV2ApiInstance;
}
