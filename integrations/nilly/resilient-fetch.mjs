const DEFAULT_RETRY_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);

export class ResilientFetchError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "ResilientFetchError";
    this.url = details.url;
    this.status = details.status;
    this.attempts = details.attempts ?? 0;
    this.cause = details.cause;
    this.bodySnippet = details.bodySnippet;
    this.retryable = details.retryable ?? false;
    this.history = details.history ?? [];
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorCode(error) {
  let current = error;
  while (current) {
    if (current.code) return current.code;
    current = current.cause;
  }
  return undefined;
}

function errorMessage(error) {
  if (!error) return "unknown error";
  const code = errorCode(error);
  const base = error.message || String(error);
  return code && !base.includes(code) ? `${base} (${code})` : base;
}

function mergeHeaders(input, freshConnection) {
  const headers = new Headers(input || {});
  if (!headers.has("accept")) headers.set("accept", "application/json");
  if (freshConnection && !headers.has("connection")) {
    // Some servers/intermediaries close an HTTP/1.1 connection after a
    // response without Undici noticing in time. The next request can then
    // be written to a dead pooled socket and fail with UND_ERR_SOCKET
    // ("other side closed"). A fresh socket per attempt removes that
    // whole class of failure for low-frequency JSON jobs.
    headers.set("connection", "close");
  }
  return headers;
}

function retryDelay(attempt, baseDelayMs, maxDelayMs, random) {
  const exponential = baseDelayMs * 2 ** Math.max(0, attempt - 1);
  const capped = Math.min(maxDelayMs, exponential);
  const jitter = capped * 0.25 * random();
  return Math.round(capped + jitter);
}

export async function fetchJsonDetailed(url, options = {}) {
  const {
    attempts = 4,
    timeoutMs = 15_000,
    baseDelayMs = 400,
    maxDelayMs = 5_000,
    freshConnection = true,
    headers,
    fetchImpl = globalThis.fetch,
    retryStatuses = DEFAULT_RETRY_STATUSES,
    retryInvalidJson = true,
    validate,
    onAttempt,
    random = Math.random,
    ...fetchOptions
  } = options;

  if (typeof fetchImpl !== "function") {
    throw new TypeError("fetchJson requires a fetch implementation");
  }
  if (!Number.isInteger(attempts) || attempts < 1) {
    throw new TypeError("attempts must be a positive integer");
  }

  const startedAt = Date.now();
  const history = [];
  let lastError;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const attemptStartedAt = Date.now();

    try {
      const response = await fetchImpl(url, {
        ...fetchOptions,
        headers: mergeHeaders(headers, freshConnection),
        signal: controller.signal,
      });
      const text = await response.text();
      const elapsedMs = Date.now() - attemptStartedAt;

      if (!response.ok) {
        const retryable = retryStatuses.has(response.status);
        const error = new ResilientFetchError(
          `HTTP ${response.status} from ${url}`,
          {
            url,
            status: response.status,
            attempts: attempt,
            retryable,
            bodySnippet: text.slice(0, 500),
          },
        );
        history.push({ attempt, ok: false, status: response.status, elapsedMs, error: error.message });
        onAttempt?.({ attempt, url, ok: false, status: response.status, elapsedMs, error });
        if (!retryable || attempt === attempts) {
          error.history = history;
          throw error;
        }
        lastError = error;
      } else {
        let data;
        try {
          data = JSON.parse(text);
        } catch (cause) {
          const error = new ResilientFetchError(
            `Invalid JSON from ${url}: ${errorMessage(cause)}`,
            { url, status: response.status, attempts: attempt, cause, retryable: retryInvalidJson, bodySnippet: text.slice(0, 500) },
          );
          history.push({ attempt, ok: false, status: response.status, elapsedMs, error: error.message });
          onAttempt?.({ attempt, url, ok: false, status: response.status, elapsedMs, error });
          if (!retryInvalidJson || attempt === attempts) {
            error.history = history;
            throw error;
          }
          lastError = error;
          await sleep(retryDelay(attempt, baseDelayMs, maxDelayMs, random));
          continue;
        }

        if (validate && !validate(data, response)) {
          const error = new ResilientFetchError(
            `JSON validation failed for ${url}`,
            { url, status: response.status, attempts: attempt, retryable: true, bodySnippet: text.slice(0, 500) },
          );
          history.push({ attempt, ok: false, status: response.status, elapsedMs, error: error.message });
          onAttempt?.({ attempt, url, ok: false, status: response.status, elapsedMs, error });
          if (attempt === attempts) {
            error.history = history;
            throw error;
          }
          lastError = error;
          await sleep(retryDelay(attempt, baseDelayMs, maxDelayMs, random));
          continue;
        }

        history.push({ attempt, ok: true, status: response.status, elapsedMs });
        onAttempt?.({ attempt, url, ok: true, status: response.status, elapsedMs });
        return {
          data,
          status: response.status,
          headers: response.headers,
          url: response.url || String(url),
          attempts: attempt,
          elapsedMs: Date.now() - startedAt,
          history,
        };
      }
    } catch (error) {
      if (error instanceof ResilientFetchError) throw error;
      const elapsedMs = Date.now() - attemptStartedAt;
      const timedOut = error?.name === "AbortError";
      const wrapped = new ResilientFetchError(
        timedOut ? `Timed out after ${timeoutMs} ms fetching ${url}` : `Fetch failed for ${url}: ${errorMessage(error)}`,
        { url, attempts: attempt, cause: error, retryable: true },
      );
      history.push({ attempt, ok: false, elapsedMs, error: wrapped.message, code: errorCode(error) });
      onAttempt?.({ attempt, url, ok: false, elapsedMs, error: wrapped });
      if (attempt === attempts) {
        wrapped.history = history;
        throw wrapped;
      }
      lastError = wrapped;
    } finally {
      clearTimeout(timer);
    }

    if (attempt < attempts) {
      await sleep(retryDelay(attempt, baseDelayMs, maxDelayMs, random));
    }
  }

  if (lastError) {
    lastError.history = history;
    throw lastError;
  }
  throw new ResilientFetchError(`Fetch failed for ${url}`, { url, attempts, history });
}

export async function fetchJson(url, options = {}) {
  const result = await fetchJsonDetailed(url, options);
  return result.data;
}

export async function fetchJsonFrom(urls, options = {}) {
  const { attemptsPerUrl = 2, ...rest } = options;
  const errors = [];

  for (const url of urls) {
    try {
      return await fetchJsonDetailed(url, { ...rest, attempts: attemptsPerUrl });
    } catch (error) {
      errors.push({ url: String(url), error: errorMessage(error), status: error.status, history: error.history });
    }
  }

  throw new ResilientFetchError(
    `All ${urls.length} JSON endpoints failed: ${errors.map((e) => `${e.url} -> ${e.error}`).join("; ")}`,
    { attempts: errors.length, history: errors },
  );
}
