import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { fetchJson, fetchJsonDetailed, fetchJsonFrom } from "../src/resilient-fetch.mjs";

async function withServer(handler, run) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await run(base);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("uses a fresh connection when requested", async () => {
  const seen = [];
  await withServer((req, res) => {
    seen.push(req.headers.connection);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  }, async (base) => {
    assert.deepEqual(await fetchJson(`${base}/coins`), { ok: true });
    assert.deepEqual(await fetchJson(`${base}/coins`), { ok: true });
  });
  assert.deepEqual(seen, ["close", "close"]);
});

test("retries stale-socket style network failures", async () => {
  let calls = 0;
  const data = await fetchJson("https://example.invalid/data", {
    attempts: 3,
    baseDelayMs: 1,
    maxDelayMs: 2,
    random: () => 0,
    fetchImpl: async () => {
      calls++;
      if (calls < 3) {
        const cause = new Error("other side closed");
        cause.code = "UND_ERR_SOCKET";
        throw new TypeError("fetch failed", { cause });
      }
      return new Response(JSON.stringify({ recovered: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  assert.deepEqual(data, { recovered: true });
  assert.equal(calls, 3);
});

test("retries 503 and invalid JSON, then succeeds", async () => {
  let calls = 0;
  await withServer((req, res) => {
    calls++;
    if (calls === 1) {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "warming up" }));
    } else if (calls === 2) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{not-json");
    } else {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ coins: [{ symbol: "TEST" }] }));
    }
  }, async (base) => {
    const result = await fetchJsonDetailed(`${base}/coins`, {
      attempts: 3,
      baseDelayMs: 1,
      maxDelayMs: 2,
      random: () => 0,
      validate: (data) => Array.isArray(data.coins),
    });
    assert.equal(result.data.coins[0].symbol, "TEST");
    assert.equal(result.attempts, 3);
  });
});

test("does not retry a definitive 404", async () => {
  let calls = 0;
  await withServer((req, res) => {
    calls++;
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "missing" }));
  }, async (base) => {
    await assert.rejects(
      fetchJson(`${base}/missing`, { attempts: 4, baseDelayMs: 1 }),
      /HTTP 404/,
    );
  });
  assert.equal(calls, 1);
});

test("times out per attempt and reports history", async () => {
  await withServer((req, res) => {
    setTimeout(() => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    }, 100);
  }, async (base) => {
    await assert.rejects(
      fetchJson(`${base}/slow`, { attempts: 2, timeoutMs: 10, baseDelayMs: 1, random: () => 0 }),
      (error) => {
        assert.match(error.message, /Timed out/);
        assert.equal(error.history.length, 2);
        return true;
      },
    );
  });
});

test("falls back to the next endpoint", async () => {
  await withServer((req, res) => {
    if (req.url === "/primary") {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "down" }));
    } else {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ rows: [{ token: "0x123" }] }));
    }
  }, async (base) => {
    const result = await fetchJsonFrom(
      [`${base}/primary`, `${base}/fallback`],
      { attemptsPerUrl: 1, baseDelayMs: 1 },
    );
    assert.equal(result.data.rows[0].token, "0x123");
    assert.match(result.url, /fallback/);
  });
});
