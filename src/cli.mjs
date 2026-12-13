#!/usr/bin/env node
import { fetchJsonFrom } from "./resilient-fetch.mjs";

function usage() {
  console.error(`Usage: fresh-json <url> [options]

Options:
  --fallback <url>       Add a fallback endpoint (repeatable)
  --attempts <n>         Attempts per endpoint (default: 3)
  --timeout-ms <n>       Per-attempt timeout (default: 15000)
  --path <a.b.0.c>       Print only this JSON path
  --compact              Print compact JSON
  --verbose              Print attempt diagnostics to stderr
  --help                 Show this help`);
}

const args = process.argv.slice(2);
if (args.includes("--help") || args.length === 0) {
  usage();
  process.exit(args.length === 0 ? 2 : 0);
}

const urls = [];
let attempts = 3;
let timeoutMs = 15_000;
let path;
let compact = false;
let verbose = false;

for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--fallback") urls.push(args[++i]);
  else if (arg === "--attempts") attempts = Number(args[++i]);
  else if (arg === "--timeout-ms") timeoutMs = Number(args[++i]);
  else if (arg === "--path") path = args[++i];
  else if (arg === "--compact") compact = true;
  else if (arg === "--verbose") verbose = true;
  else if (!arg.startsWith("--")) urls.unshift(arg);
  else {
    console.error(`Unknown option: ${arg}`);
    usage();
    process.exit(2);
  }
}

if (!urls[0]) {
  usage();
  process.exit(2);
}

function selectPath(data, dottedPath) {
  if (!dottedPath) return data;
  return dottedPath.split(".").reduce((value, key) => value?.[key], data);
}

try {
  const result = await fetchJsonFrom(urls, {
    attemptsPerUrl: attempts,
    timeoutMs,
    onAttempt(info) {
      if (verbose) {
        console.error(`attempt ${info.attempt} ${info.ok ? "ok" : "failed"} ${info.url} ${info.elapsedMs}ms${info.status ? ` HTTP ${info.status}` : ""}${info.error ? ` ${info.error.message}` : ""}`);
      }
    },
  });
  const selected = selectPath(result.data, path);
  console.log(JSON.stringify(selected, null, compact ? 0 : 2));
} catch (error) {
  console.error(error.message);
  if (error.history) console.error(JSON.stringify(error.history, null, 2));
  process.exit(1);
}
