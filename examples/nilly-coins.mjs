import { fetchJsonFrom } from "../src/resilient-fetch.mjs";

const result = await fetchJsonFrom([
  "https://testnet.nilly.fun/v1/coins?sort=active&limit=50",
  "https://testnet.nilly.fun/api/coins?sort=active&limit=50",
], {
  attemptsPerUrl: 3,
  timeoutMs: 15_000,
  validate(data) {
    return Array.isArray(data.coins) || Array.isArray(data.rows);
  },
  onAttempt({ attempt, url, ok, status, elapsedMs, error }) {
    console.error(`attempt ${attempt} ${ok ? "ok" : "failed"} ${url} ${elapsedMs}ms${status ? ` HTTP ${status}` : ""}${error ? ` ${error.message}` : ""}`);
  },
});

const coins = result.data.coins || result.data.rows;
console.log(JSON.stringify({
  endpoint: result.url,
  attempts: result.attempts,
  count: coins.length,
  first: coins[0]?.symbol,
}, null, 2));
