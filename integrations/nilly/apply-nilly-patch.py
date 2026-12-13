#!/usr/bin/env python3
"""Apply the Fresh-Socket JSON Fetch fix to the Nilly daily pilot.

Idempotent. Creates timestamped backups before changing daily.mjs.
Usage: apply-nilly-patch.py [pilot-dir]
"""
import shutil
import sys
from datetime import datetime, timezone
from pathlib import Path

pilot = Path(sys.argv[1] if len(sys.argv) > 1 else "/home/hatch/workspace/nilly-pilot")
daily = pilot / "daily.mjs"
module_src = Path(__file__).with_name("resilient-fetch.mjs")
module_dst = pilot / "resilient-fetch.mjs"

if not daily.exists():
    raise SystemExit(f"daily.mjs not found: {daily}")
if not module_src.exists():
    raise SystemExit(f"resilient-fetch.mjs not found beside patch script: {module_src}")

text = daily.read_text()
original = text

def replace_once(old, new, label):
    global text
    if new in text:
        print(f"SKIP {label}: already applied")
        return
    if old not in text:
        raise SystemExit(f"Patch anchor not found for {label}")
    text = text.replace(old, new, 1)
    print(f"PATCH {label}")

replace_once(
    'import { ethers } from "ethers";',
    'import { ethers } from "ethers";\nimport { fetchJson, fetchJsonFrom } from "./resilient-fetch.mjs";',
    "import resilient fetch",
)

replace_once(
    'const RPC = "https://sepolia.base.org";',
    '''const RPCS = [
  "https://sepolia.base.org",
  "https://base-sepolia-rpc.publicnode.com",
  "https://base-sepolia.gateway.tenderly.co",
];''',
    "RPC fallback list",
)

replace_once(
    '''async function points(addr) {
  try {
    const r = await fetch(`https://testnet.nilly.fun/api/points?a=${addr}`);
    return await r.json();
  } catch (e) { return { error: String(e) }; }
}
async function activeCoins() {
  const r = await fetch("https://testnet.nilly.fun/v1/coins?sort=active&limit=50");
  const j = await r.json();
  return (j.coins || j || []).filter((c) => c && c.token);
}''',
    '''function logFetchAttempt({ attempt, url, ok, status, elapsedMs, error }) {
  if (!ok) {
    log(`fetch attempt ${attempt} failed ${url} ${elapsedMs}ms${status ? ` HTTP ${status}` : ""}: ${error?.message || error}`);
  }
}
async function points(addr) {
  try {
    return await fetchJson(`https://testnet.nilly.fun/api/points?a=${addr}`, {
      attempts: 4,
      timeoutMs: 15000,
      onAttempt: logFetchAttempt,
      validate: (data) => typeof data?.total === "number",
    });
  } catch (e) { return { error: String(e) }; }
}
async function activeCoins() {
  const result = await fetchJsonFrom([
    "https://testnet.nilly.fun/v1/coins?sort=active&limit=50",
    "https://testnet.nilly.fun/api/coins?sort=active&limit=50",
  ], {
    attemptsPerUrl: 3,
    timeoutMs: 15000,
    onAttempt: logFetchAttempt,
    validate: (data) => Array.isArray(data?.coins) || Array.isArray(data?.rows),
  });
  const rows = result.data.coins || result.data.rows || [];
  log(`active coins fetched: ${rows.length} via ${result.url} attempt ${result.attempts}`);
  return rows
    .filter((c) => c && c.token)
    .map((c) => ({ ...c, trades24h: c.trades24h ?? c.trades ?? 0 }));
}
async function createProvider() {
  const errors = [];
  for (const rpc of RPCS) {
    const provider = new ethers.JsonRpcProvider(rpc, 84532, { staticNetwork: true });
    try {
      const block = await Promise.race([
        provider.getBlockNumber(),
        new Promise((_, reject) => setTimeout(() => reject(new Error("RPC timeout after 10000ms")), 10000)),
      ]);
      log(`RPC ready: ${rpc} block ${block}`);
      return provider;
    } catch (e) {
      errors.push(`${rpc}: ${e.message}`);
      log(`RPC failed: ${rpc}: ${e.message}`);
      provider.destroy?.();
    }
  }
  throw new Error(`all Base Sepolia RPC endpoints failed: ${errors.join("; ")}`);
}''',
    "resilient points/coins/RPC helpers",
)

replace_once(
    '  const provider = new ethers.JsonRpcProvider(RPC);',
    '  const provider = await createProvider();',
    "use RPC fallback provider",
)

replace_once(
    '''  if (coinsDone < MAX_COINS) {
    const act = await activeCoins();
    pick = act.find((c) => !traded.has(c.token.toLowerCase()) && c.token.toLowerCase() !== SYATEST.toLowerCase());
    if (pick) log("pick new coin:", pick.symbol, pick.token, "trades24h:", pick.trades24h);
  }''',
    '''  if (coinsDone < MAX_COINS) {
    try {
      const act = await activeCoins();
      pick = act.find((c) => !traded.has(c.token.toLowerCase()) && c.token.toLowerCase() !== SYATEST.toLowerCase());
      if (pick) log("pick new coin:", pick.symbol, pick.token, "trades24h:", pick.trades24h);
    } catch (e) {
      // A coin-list outage must not erase the whole day: SYATEST is a
      // known-good fallback and still earns the different-day bonus.
      log("active coin list unavailable after retries/fallback; using SYATEST fallback:", e.message);
    }
  }''',
    "SYATEST fallback if coin list unavailable",
)

stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
if text != original:
    backup = daily.with_name(f"daily.mjs.bak-{stamp}-fresh-socket")
    shutil.copy2(daily, backup)
    daily.write_text(text)
    print(f"BACKUP {backup}")
else:
    print("daily.mjs already patched; no backup needed")

shutil.copy2(module_src, module_dst)
print(f"MODULE {module_dst}")
print("DONE")
