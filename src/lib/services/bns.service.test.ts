import { afterEach, describe, expect, test } from "bun:test";
import { BnsService } from "./bns.service.js";

const ACTIVE = {
  current_burn_block: 979085,
  status: "active",
  is_managed: false,
  data: {
    name_string: "satoshi",
    namespace_string: "btc",
    full_name: "satoshi.btc",
    owner: "SP3BB8XZ049ECNX2VRAFPD67SQRXGVZX0TM9MS2S0",
    registered_at: "158691",
    renewal_height: "1126084",
    stx_burn: "2000000",
    revoked: false,
    imported_at: "none",
    preordered_by: "none",
    is_valid: true,
  },
};

const realFetch = globalThis.fetch;
let calls: string[] = [];

function mockFetch(status: number, body: unknown) {
  calls = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    calls.push(String(input));
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  }) as typeof fetch;
}

describe("BnsService name checks use only the BNS V2 API", () => {
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test("reports a registered name as unavailable", async () => {
    mockFetch(200, ACTIVE);
    expect(await new BnsService("mainnet").checkAvailability("satoshi")).toBe(false);
    expect(calls).toEqual(["https://api.bnsv2.com/names/satoshi.btc"]);
  });

  test("reports an unregistered name as available without calling Hiro", async () => {
    mockFetch(404, { error: "Name not found" });
    expect(await new BnsService("mainnet").checkAvailability("zzqqxx991337")).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("api.bnsv2.com");
  });

  test("surfaces a BNS V2 outage instead of guessing", async () => {
    mockFetch(500, "boom");
    await expect(new BnsService("mainnet").checkAvailability("satoshi")).rejects.toThrow(/500/);
  });

  test("lookupName, getNameInfo and reverseLookup do not throw for unknown names", async () => {
    mockFetch(404, { error: "Name not found" });
    const svc = new BnsService("mainnet");
    expect(await svc.lookupName("zzqqxx991337.btc")).toBeNull();
    expect(await svc.getNameInfo("zzqqxx991337")).toBeNull();
    expect(await svc.reverseLookup("SP3BB8XZ049ECNX2VRAFPD67SQRXGVZX0TM9MS2S0")).toEqual([]);
  });
  test("a name in its grace period is not available (claim would abort u118)", async () => {
    mockFetch(200, { ...ACTIVE, status: "grace-period", data: { ...ACTIVE.data, is_valid: false } });
    expect(await new BnsService("mainnet").checkAvailability("satoshi")).toBe(false);
  });

  test("testnet reads the testnet BNS V2 API", async () => {
    mockFetch(404, { error: "Name not found" });
    const svc = new BnsService("testnet");
    await svc.checkAvailability("satoshi");
    await svc.reverseLookup("ST1X472B4KW3ZT6Y070S1CCWGAPTS4805SCT6P4WG");
    expect(calls).toEqual([
      "https://api.bnsv2.com/testnet/names/satoshi.btc",
      "https://api.bnsv2.com/testnet/names/address/ST1X472B4KW3ZT6Y070S1CCWGAPTS4805SCT6P4WG/valid",
    ]);
  });
});
