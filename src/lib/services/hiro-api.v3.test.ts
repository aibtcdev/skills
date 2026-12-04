/**
 * The Hiro client reads principal data from the /extended/v3/principals routes
 * (the v1 address routes are being retired:
 * https://docs.hiro.so/en/apis/stacks-blockchain-api/v1-to-v3-migration) and
 * hands callers the same values the v1 routes gave.
 *
 * The v3 answers in __fixtures__/hiro-v3 were recorded from api.hiro.so on
 * 2026-12-04 for a mainnet stacker with locked STX and two fungible tokens
 * (the FT list recorded with limit=1, so it spans two cursor pages), and an
 * unlocked principal. expected-v1.json holds the v1 answers recorded at the
 * same time, trimmed to the fields the client returns.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { _testing as storageTesting } from "../utils/storage.js";
import { HiroApiService } from "./hiro-api.js";

const FIXTURES = join(import.meta.dir, "__fixtures__", "hiro-v3");
const fixture = (name: string) => JSON.parse(readFileSync(join(FIXTURES, name), "utf8"));

const STACKER = "SP3V37N4ZV9JSE4J7KY58Z3S65HV7K5RKE829JS25";
const UNLOCKED = "SP3FBR2AGK5H9QBDH3EEN6DF8EK8JY7RX8QJ5SVTE";
const SBTC_CONTRACT = "SM3VDXK3WZZSA84XXFKAFAF15NNZX32CTSG82JFQ4.sbtc-token";

const expected = fixture("expected-v1.json");
const ftPage1 = fixture("ft-page1.json");
const ftPage2 = fixture("ft-page2.json");
const txPage1 = fixture("transactions.json");
const txPage2 = fixture("transactions-page2.json");

let server: Server;
let hits: string[] = [];

function route(url: URL): unknown {
  const p = url.pathname;
  const cursor = url.searchParams.get("cursor");
  if (p === `/extended/v3/principals/${STACKER}/balances/stx`) return fixture("stx.json");
  if (p === `/extended/v3/principals/${UNLOCKED}/balances/stx`) return fixture("stx-unlocked.json");
  if (p === `/extended/v3/principals/${STACKER}/balances/ft`) {
    if (cursor === null) return ftPage1;
    if (cursor === ftPage1.cursor.next) return ftPage2;
    return undefined;
  }
  if (p === `/extended/v3/principals/${STACKER}/nonces`) return fixture("nonces.json");
  if (p === `/extended/v3/principals/${STACKER}/transactions`) {
    if (cursor === null) return txPage1;
    if (cursor === txPage1.cursor.next) return txPage2;
    return undefined;
  }
  return undefined;
}

beforeAll(async () => {
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    hits.push(`${url.pathname}${url.search}`);
    const body = route(url);
    res.setHeader("content-type", "application/json");
    if (body === undefined) {
      res.statusCode = 404;
      res.end(JSON.stringify({ error: `no fixture for ${url.pathname}${url.search}` }));
      return;
    }
    res.end(JSON.stringify(body));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  storageTesting.overrideStacksApiUrl(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
});

afterAll(async () => {
  storageTesting.overrideStacksApiUrl(null);
  server.close();
  await once(server, "close");
});

beforeEach(() => {
  hits = [];
});

const api = () => new HiroApiService("mainnet");

describe("HiroApiService on the v3 principal routes", () => {
  test("getStxBalance maps balances/stx to the v1 fields, locked STX included", async () => {
    expect(await api().getStxBalance(STACKER)).toEqual(expected.stx);
    expect(await api().getStxBalance(UNLOCKED)).toEqual(expected.stx_unlocked);
    expect(hits).toEqual([
      `/extended/v3/principals/${STACKER}/balances/stx`,
      `/extended/v3/principals/${UNLOCKED}/balances/stx`,
    ]);
  });

  test("getAccountBalances follows the FT cursor to the last page", async () => {
    const balances = await api().getAccountBalances(STACKER);
    expect(balances.stx).toEqual(expected.stx);
    expect(balances.fungible_tokens).toEqual(expected.fungible_tokens);

    const ftHits = hits.filter((h) => h.includes("/balances/ft"));
    expect(ftHits).toHaveLength(2);
    expect(ftHits[0]).toBe(`/extended/v3/principals/${STACKER}/balances/ft?limit=50`);
    // The second page is asked for with the first page's cursor.next, unchanged.
    expect(new URL(ftHits[1], "http://x").searchParams.get("cursor")).toBe(ftPage1.cursor.next);
  });

  test("token lookups see a token that is only on the second FT page", async () => {
    // sBTC is on page 2 of the recording.
    expect(ftPage1.results.map((r: { asset_identifier: string }) => r.asset_identifier)).not.toContain(
      `${SBTC_CONTRACT}::sbtc-token`
    );
    expect(await api().getTokenBalance(STACKER, SBTC_CONTRACT)).toBe("1966945924");
    expect(await api().getTokenBalance(STACKER, "SP000000000000000000002Q6VF78.not-held")).toBe("0");
    const tokens = await api().getUserTokens(STACKER);
    expect(Object.fromEntries(tokens.map((t) => [t.asset_identifier, { balance: t.balance }]))).toEqual(
      expected.fungible_tokens
    );
  });

  test("getNonceInfo maps v3 nonces to the v1 field names", async () => {
    expect(await api().getNonceInfo(STACKER)).toEqual(expected.nonces);
    expect(hits).toEqual([`/extended/v3/principals/${STACKER}/nonces`]);
  });

  test("getAccountTransactions returns the v1 summary fields, newest first", async () => {
    const page = await api().getAccountTransactions(STACKER, { limit: 3 });
    expect(page.total).toBe(44);
    expect(page.limit).toBe(3);
    expect(page.offset).toBe(0);
    expect(page.results).toEqual(expected.transactions);
  });

  test("getAccountTransactions keeps offset paging by walking the cursor", async () => {
    const page = await api().getAccountTransactions(STACKER, { limit: 3, offset: 3 });
    expect(page.offset).toBe(3);
    expect(page.results).toEqual(expected.transactions_offset3);
    expect(hits).toHaveLength(2);
    expect(new URL(hits[1], "http://x").searchParams.get("cursor")).toBe(txPage1.cursor.next);
  });

  test("getAccountTransactionsPage hands back the next cursor", async () => {
    const first = await api().getAccountTransactionsPage(STACKER, { limit: 3 });
    expect(first.next_cursor).toBe(txPage1.cursor.next);
    const second = await api().getAccountTransactionsPage(STACKER, { limit: 3, cursor: first.next_cursor });
    expect(second.results.map((tx) => tx.tx_id)).toEqual(
      expected.transactions_offset3.map((tx: { tx_id: string }) => tx.tx_id)
    );
  });

  test("every principal read goes to a v3 principal route", async () => {
    const client = api();
    await client.getStxBalance(STACKER);
    await client.getAccountBalances(STACKER);
    await client.getNonceInfo(STACKER);
    await client.getAccountTransactions(STACKER, { limit: 3, offset: 3 });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.filter((h) => !h.startsWith(`/extended/v3/principals/${STACKER}/`))).toEqual([]);
  });
});
