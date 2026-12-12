import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";
import { _testing as storageTesting } from "../utils/storage.js";
import { _testing as hiroTesting, getStacksClient, isHiroHost } from "./hiro-api.js";

describe("getStacksClient", () => {
  const savedKey = process.env.HIRO_API_KEY;
  afterEach(() => {
    storageTesting.overrideStacksApiUrl(null);
    if (savedKey === undefined) delete process.env.HIRO_API_KEY;
    else process.env.HIRO_API_KEY = savedKey;
  });

  test("uses the configured Stacks API URL and keeps the Hiro API key off a non-Hiro host", async () => {
    const seen: Array<{ path: string; key: string | undefined; accept: string | undefined }> = [];
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      seen.push({
        path: req.url ?? "",
        key: req.headers["x-api-key"] as string | undefined,
        accept: req.headers["accept"] as string | undefined,
      });
      res.end("{}");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      storageTesting.overrideStacksApiUrl(origin);
      process.env.HIRO_API_KEY = "test-key";

      const client = await getStacksClient("testnet");
      expect(client.baseUrl).toBe(origin);
      await client.fetch(`${client.baseUrl}/v2/info`, { headers: { Accept: "application/text" } });
      // A custom URL that is not hiro.so never receives the key; the caller's headers pass through.
      expect(seen).toEqual([{ path: "/v2/info", key: undefined, accept: "application/text" }]);
    } finally {
      server.close();
      await once(server, "close");
    }
  });
});

describe("isHiroHost", () => {
  test("matches hiro.so and its subdomains only", () => {
    expect(isHiroHost("https://api.hiro.so/v2/info")).toBe(true);
    expect(isHiroHost("https://api.testnet.hiro.so/extended/v1/block")).toBe(true);
    expect(isHiroHost("https://hiro.so/")).toBe(true);
    expect(isHiroHost("https://api.hiro.so.evil.example/v2/info")).toBe(false);
    expect(isHiroHost("https://nothiro.so/v2/info")).toBe(false);
    expect(isHiroHost("http://127.0.0.1:3999/v2/info")).toBe(false);
    expect(isHiroHost("not a url")).toBe(false);
  });
});

describe("fetchWithHiroKey", () => {
  afterEach(() => hiroTesting.resetRejectedKeyWarning());

  // A fake Hiro: 403 to the given key, 200 otherwise. Records the key on each request.
  async function fakeHiro(rejectKey: string | null) {
    const keys: Array<string | undefined> = [];
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const key = req.headers["x-api-key"] as string | undefined;
      keys.push(key);
      if (rejectKey !== null && key === rejectKey) {
        res.statusCode = 403;
        res.end('{"message":"Forbidden"}');
      } else {
        res.end('{"ok":true}');
      }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v2/info`;
    return { server, url, keys };
  }

  test("a rejected key falls back to one keyless retry and warns once", async () => {
    const { server, url, keys } = await fakeHiro("bad-key");
    const warnings: string[] = [];
    const savedError = console.error;
    console.error = (msg: string) => warnings.push(msg);
    try {
      const first = await hiroTesting.fetchWithHiroKey(url, undefined, "bad-key", true);
      const second = await hiroTesting.fetchWithHiroKey(url, undefined, "bad-key", true);
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(keys).toEqual(["bad-key", undefined, "bad-key", undefined]);
      expect(warnings.length).toBe(1);
      expect(warnings[0]).toContain("delete-hiro-api-key");
    } finally {
      console.error = savedError;
      server.close();
      await once(server, "close");
    }
  });

  test("a valid key is sent once with no retry", async () => {
    const { server, url, keys } = await fakeHiro(null);
    try {
      const res = await hiroTesting.fetchWithHiroKey(url, undefined, "good-key", true);
      expect(res.status).toBe(200);
      expect(keys).toEqual(["good-key"]);
    } finally {
      server.close();
      await once(server, "close");
    }
  });

  test("returns the original 403 when the keyless retry fails too", async () => {
    const server = createServer((_req: IncomingMessage, res: ServerResponse) => {
      res.statusCode = 403;
      res.end('{"message":"Forbidden"}');
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v2/info`;
      const res = await hiroTesting.fetchWithHiroKey(url, undefined, "bad-key", true);
      expect(res.status).toBe(403);
      expect(await res.text()).toContain("Forbidden");
    } finally {
      server.close();
      await once(server, "close");
    }
  });
});
