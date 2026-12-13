# Nilly integration

This integration applies Fresh-Socket JSON Fetch to the Nilly testnet daily routine.

It fixes the recurring `fetch failed` failure by:

- using fresh sockets for points and coin-list requests;
- retrying socket/timeout/5xx failures with bounded backoff;
- falling back from `/v1/coins` to `/api/coins`;
- normalizing both `coins` and `rows` response shapes;
- falling back to the known SYATEST token if every coin-list endpoint is unavailable, so the daily trade is not lost;
- trying three verified Base Sepolia RPC endpoints instead of depending on one RPC.

Apply:

```bash
python3 apply-nilly-patch.py /home/hatch/workspace/nilly-pilot
node /home/hatch/workspace/nilly-pilot/daily.mjs --dry-run
```

The patch script is idempotent and creates a timestamped backup of `daily.mjs` before changing it.
