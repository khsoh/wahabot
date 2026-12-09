const dns = require("node:dns");
const { setTimeout: sleep } = require("node:timers/promises");
const dtcon = require("./TConsole");

// Prefer IPv4 to avoid stricter Google IPv6 datacenter blocks
dns.setDefaultResultOrder("ipv4first");

class FatalGasError extends Error {
  constructor(message) {
    super(message);
    this.name = "FatalGasError";
  }
}

/**
 * Sends a single POST request to GAS and handles the 302 redirect + cookie forwarding.
 */
async function singlePostToGAS(url, payload) {
  const signal = AbortSignal.timeout(10000);
  const commonHeaders = {
    "User-Agent": "Mozilla/5.0 (compatible; NodeVPSClient/1.0)",
    Accept: "application/json, text/plain, */*",
    "Accept-Language": "en-US,en;q=0.9",
  };

  // 1. Initial POST
  let res = await fetch(url, {
    method: "POST",
    headers: {
      ...commonHeaders,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
    redirect: "manual",
    signal,
  });

  // 2. Follow 302 redirect manually while forwarding cookies
  if (res.status === 302) {
    const redirectUrl = res.headers.get("location");
    if (!redirectUrl) {
      throw new Error("GAS returned 302 without a Location header");
    }

    const cookies =
      res.headers.getSetCookie?.().join("; ") || res.headers.get("set-cookie");

    res = await fetch(redirectUrl, {
      method: "GET",
      headers: {
        ...commonHeaders,
        ...(cookies ? { Cookie: cookies } : {}),
      },
      signal,
    });
  }

  const replyText = await res.text();

  // Do not retry on 4xx client errors (e.g., 401/403 permissions issues)
  if (res.status >= 400 && res.status < 500) {
    throw new FatalGasError(
      `Client error HTTP ${res.status}: ${replyText.slice(0, 200)}`,
    );
  }

  if (!res.ok) {
    throw new Error(`Server error HTTP ${res.status}`);
  }

  // 3. Parse JSON; if HTML is returned, abort retries immediately to protect IP reputation
  try {
    const cleanText = replyText.replace(/^\)\]\}'\s*/, "");
    return JSON.parse(cleanText);
  } catch {
    throw new FatalGasError(
      `GAS returned HTML (likely script crash or IP block). Aborting retries. Snippet: ${replyText.slice(0, 150)}`,
    );
  }
}

/**
 * Wraps singlePostToGAS with exponential backoff, jitter, and a strict retry cap.
 */
async function postToGASWithRetry(url, payload, options = {}) {
  const {
    maxRetries = 4, // Total attempts = 1 initial + 4 retries
    baseDelayMs = 2000, // Start with 2 seconds
    maxDelayMs = 60000, // Cap wait time at 60 seconds
  } = options;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await singlePostToGAS(url, payload);
    } catch (err) {
      // Stop immediately if we hit an HTML block, script crash, or 4xx error
      if (err instanceof FatalGasError) {
        dtcon.error(`[GAS Fatal] ${err.message}`);
        throw err;
      }

      // Stop if we've exhausted all retries
      if (attempt === maxRetries) {
        dtcon.error(`[GAS Failed] Exhausted all ${maxRetries} retries.`);
        throw err;
      }

      // Exponential backoff: 2s -> 4s -> 8s -> 16s... + random jitter (0–1000ms)
      const exponentialDelay = Math.min(baseDelayMs * 2 ** attempt, maxDelayMs);
      const jitter = Math.floor(Math.random() * 1000);
      const waitTime = exponentialDelay + jitter;

      dtcon.warn(
        `[GAS Retry] Attempt ${attempt + 1} failed (${err.message}). Retrying in ${waitTime}ms...`,
      );
      await sleep(waitTime);
    }
  }
}

module.exports = {
  postToGASWithRetry,
  FatalGasError,
};
