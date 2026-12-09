const http = require("node:http");
const https = require("node:https");
const crypto = require("node:crypto");
const os = require("node:os");
const net = require("node:net");
const path = require("node:path");
const fs = require("node:fs");
const util = require("node:util");
const parseEnv = util.parseEnv;
const { stdout, stderr } = require("process");

const pollStore = require("./pollStore");
const lidCache = require("./lidCache");
const { postToGASWithRetry, FatalGasError } = require("./gasClient"); // Adjust path to where you saved the file

let botConfig = null;
let signalConfig = null;
let secretApiKey = "";
let wahasession = {
  status: "proxy.startup",
  timestamp: 0,
};

class TimerQueue {
  constructor(options = {}) {
    this.timers = new Set();
    this.runningTasks = new Set(); // Tracks in-flight async callbacks
    this.flushOnExit = Boolean(options.flushOnExit);
  }

  /**
   * Schedules an enhanced timeout and adds it to the queue.
   * @param {Function} callback - The function to execute.
   * @param {number} delay - Delay in milliseconds.
   * @param {Object} metadata - Optional custom data (e.g., name, id).
   */
  add(callback, delay, metadata = {}) {
    const timerObj = {
      id: Symbol("timer"),
      createdAt: Date.now(),
      delay,
      metadata,
      callback,
      timeoutRef: null,
      cancel: () => this.remove(timerObj),
      fire: () => this._execute(timerObj),
    };

    timerObj.timeoutRef = setTimeout(() => {
      this._execute(timerObj);
    }, delay);

    this.timers.add(timerObj);
    return timerObj;
  }

  /**
   * Internal helper to remove a timer and safely run its callback.
   */
  _execute(timerObj) {
    if (!this.timers.has(timerObj)) {
      return Promise.resolve();
    }

    clearTimeout(timerObj.timeoutRef);
    this.timers.delete(timerObj);

    const taskPromise = (async () => {
      try {
        await timerObj.callback(timerObj);
      } catch (err) {
        dtcon.error("Error in timer callback:", err);
      }
    })();

    // Track in-flight execution so cleanup() can await it
    this.runningTasks.add(taskPromise);
    taskPromise.finally(() => {
      this.runningTasks.delete(taskPromise);
    });

    return taskPromise;
  }

  /**
   * Manually cancels a timer and removes it from the queue.
   */
  remove(timerObj) {
    if (this.timers.has(timerObj)) {
      clearTimeout(timerObj.timeoutRef);
      this.timers.delete(timerObj);
      return true;
    }
    return false;
  }

  /**
   * Immediately fires all pending timers in the queue and clears their timeouts.
   */
  async flushAll() {
    dtcon.log(`Flushing ${this.timers.size} active timer(s)...`);
    const pendingTimers = Array.from(this.timers);

    // Trigger all pending timers
    const flushPromises = pendingTimers.map((timerObj) =>
      this._execute(timerObj),
    );

    // Wait for both newly flushed timers and any callbacks that were already running
    await Promise.allSettled([
      ...flushPromises,
      ...Array.from(this.runningTasks),
    ]);
  }

  /**
   * Clears all active timers in the queue.
   */
  async clearAll() {
    dtcon.log(`Cleaning up ${this.timers.size} active timer(s)...`);
    for (const timerObj of this.timers) {
      clearTimeout(timerObj.timeoutRef);
    }
    this.timers.clear();

    // Still wait for any callbacks that triggered just before clearAll() was called
    if (this.runningTasks.size > 0) {
      dtcon.log(
        `Waiting for ${this.runningTasks.size} in-flight timer(s) to finish...`,
      );
      await Promise.allSettled(Array.from(this.runningTasks));
    }
  }

  /**
   * Runs the configured cleanup strategy (flushAll or clearAll).
   */
  async cleanup() {
    if (this.flushOnExit) {
      await this.flushAll();
    } else {
      await this.clearAll();
    }
  }
}

const deleteSignalQueue = new TimerQueue({ flushOnExit: true });
let qrTimers = new Set();

async function fire_authqrTimers() {
  const timersToFire = Array.from(qrTimers);
  qrTimers = new Set();

  return Promise.allSettled(timersToFire.map((timer) => timer.fire()));
}

function sleep(millis) {
  return new Promise((resolve) => setTimeout(resolve, millis));
}

function gentsdate(epochTime, override_opts = {}) {
  const options = {
    ...{
      day: "2-digit",
      year: "numeric",
      month: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
      fractionalSecondDigits: 3,
      timeZoneName: "long",
      timeZone: "Asia/Singapore",
    },
    ...override_opts,
  };
  const dtf = new Intl.DateTimeFormat("en-us", options);
  const pt = dtf.formatToParts(epochTime);
  const p = pt.reduce((acc, part) => {
    acc[part.type] = part.value;
    return acc;
  }, {});
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}.${p.fractionalSecond} ${p.timeZoneName}`;
}

class TConsole extends console.Console {
  constructor(...args) {
    super(...args);
    this.tslog_tz = "Asia/Singapore";
  }
  set_tz(tz) {
    this.tslog_tz = tz;
  }
  tsdate() {
    return gentsdate(Date.now(), { timeZoneName: "short" });
  }
  log(data, ...args) {
    super.log(`${this.tsdate()} --- `, util.format(data, ...args));
  }
  warn(data, ...args) {
    super.warn(`${this.tsdate()} :::WARN::: `, util.format(data, ...args));
  }
  error(data, ...args) {
    super.error(`${this.tsdate()} ###ERROR### `, util.format(data, ...args));
  }
}
const dtcon = new TConsole({ stdout, stderr });

// ========= Clean up code ==========
const cleanupTasks = [];
function onExit(cleanupFn) {
  cleanupTasks.push(cleanupFn);
}

let isCleaningUp = false;
let cleanupReboot = false;
let cleanupExitCode = 0;

async function executeCleanup(exitCode = 0, doReboot = false) {
  cleanupReboot = cleanupReboot || doReboot;
  cleanupExitCode = Math.max(exitCode, cleanupExitCode);
  if (isCleaningUp) {
    dtcon.log("Cleanup already in progress - forcing exit.");
    process.exit(cleanupExitCode);
  }

  isCleaningUp = true;

  dtcon.log("\nStarting cleanup tasks...");

  // Run cleanup tasks sequentially
  for (const fn of cleanupTasks) {
    try {
      await fn();
    } catch (err) {
      dtcon.error("Cleanup task failed:", err);
    }
  }
  dtcon.log("All cleanup tasks attempted.");

  if (cleanupReboot) {
    bare_reboot();
  }
  process.exit(cleanupExitCode);
}

// ========= End clean up code ==========

function loadConfig() {
  const demoEnvPath = path.resolve(__dirname, ".env.example");
  const demoConfig = parseEnv(fs.readFileSync(demoEnvPath, "utf8"));
  const envConfig = {};

  const mustChangeKeys = [
    "GASURL",
    "WAHA_API_KEY",
    "WAHA_PASSWORD",
    "WAHA_HMAC_SECRET",
    "TECHLEAD",
    "ADMINGRP",
    "DOMAIN",
    "CFLARE_API_TOKEN",
    "CFLARE_ACCT_ID",
    "SIGNAL",
  ];
  const numberKeys = ["WAHA_PUBLIC_PORT", "PROXY_PORT", "BOT_PUBLIC_PORT"];

  let botconfig_ok = true;
  for (const [key, demoValue] of Object.entries(demoConfig)) {
    const currentValue = process.env[key];

    // Check 1: is the variable defined in the current environment
    if (currentValue === undefined || currentValue.trim() === "") {
      dtcon.error(`Missing required environment variable: ${key}`);
      botconfig_ok = false;
      continue;
    }

    // Check 2. Check sensitive variables have been changed from demo version
    if (mustChangeKeys.includes(key) && currentValue === demoValue) {
      dtcon.error(
        `Security risk: ${key} is still using the default demo value from .env.demo`,
      );
      botconfig_ok = false;
      continue;
    }

    envConfig[key] = currentValue;

    // Check 3. Number items are numeric
    if (numberKeys.includes(key)) {
      const port = Number(currentValue);
      if (!Number.isFinite(port)) {
        botconfig_ok = false;
        dtcon.error(`Invalid ${key} in .env : "${currentValue}"`);
        continue;
      }

      envConfig[key] = port;
    }
  }

  if (!botconfig_ok) {
    process.exit(1);
  }

  const { SIGNAL: signalRaw, ...botConfig } = envConfig;
  const signalConfig = JSON.parse(signalRaw);
  botConfig.HOSTNAME = process.env.WAHA_CLIENT_DEVICE_NAME;
  botConfig.WAHAURL = `https://${botConfig.HOSTNAME}.${botConfig.DOMAIN}:${botConfig.WAHA_PUBLIC_PORT}`;
  botConfig.BOTURL = `https://${botConfig.HOSTNAME}.${botConfig.DOMAIN}:${botConfig.BOT_PUBLIC_PORT}`;
  botConfig.PROXY_WEBHOOK_URL = `http://waha-proxy:${botConfig.PROXY_PORT}/webhook`;
  botConfig.SSLEXPIRE = x509cert.validToDate;

  return { botConfig, signalConfig };
}

function sendJson(res, statusCode, data) {
  res.writeHead(statusCode, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data));
}

async function sendToWaha(path, method, payloadObj, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const body = payloadObj ? JSON.stringify(payloadObj) : "";

    const req = https.request(
      {
        hostname: "waha",
        port: 3000,
        path: path,
        method: method,
        servername: `${botConfig.HOSTNAME}.${botConfig.DOMAIN}`,
        headers: Object.assign(
          {
            "Content-Type": "application/json",
            "X-Api-Key": secretApiKey,
            "Content-Length": Buffer.byteLength(body),
          },
          extraHeaders,
        ),
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => resolve({ status: res.statusCode, body: data }));
      },
    );

    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

async function convertLID(lid) {
  let lidpn = await lidCache.get(lid);
  if (lidpn) {
    // return if cache contains value
    dtcon.log(
      `convertLID successfully retrieved from cache ${lid}: ${JSON.stringify(lidpn)}`,
    );
    return lidpn;
  }
  let result = await sendToWaha(
    `/api/${botConfig.NAME}/lids/${encodeURIComponent(lid)}`,
    "get",
  );
  if (result.status === 200) {
    lidpn = JSON.parse(result.body);
    lidCache.set(lid, lidpn);
    dtcon.log(
      `convertLID successfully retrieved from WAHA ${lid}: ${JSON.stringify(lidpn)}`,
    );
    return lidpn;
  } else {
    dtcon.log(`Failed LID conversion ${result.status}`);
    dtcon.log(JSON.stringify(result, null, 2));
  }
  return { id: lid, pn: "" };
}

async function announceStartup() {
  ({ botConfig, signalConfig } = loadConfig());
  let timestamp = Date.now();

  wahasession.timestamp = timestamp;

  const rawBody = JSON.stringify({
    event: "proxy.startup",
    timestamp: timestamp,
    config: botConfig,
  });

  const signature = crypto
    .createHmac("sha512", botConfig.WAHA_HMAC_SECRET)
    .update(rawBody)
    .digest("hex");

  const startupEnvelope = {
    type: "proxy_event",
    headers: {
      hostname: botConfig.HOSTNAME,
      hmac: signature,
      algorithm: "sha512",
    },
    rawBody: rawBody,
  };

  try {
    /*

async function init() {
  try {
    const replyJson = await postToGASWithRetry(botConfig.GASURL, startupEnvelope, {
      maxRetries: 4,
      baseDelayMs: 2000,
    });

    console.log("GAS accepted config:", replyJson);
  } catch (err) {
    console.error("Startup handshake failed permanently:", err.message);
    process.exit(1);
  }
}

init();

      */

    // const res = await fetch(botConfig.GASURL, {
    //   method: "POST",
    //   headers: { "Content-Type": "application/json" },
    //   body: JSON.stringify(startupEnvelope),
    //   signal: AbortSignal.timeout(10000), // Abort if GAS takes longer than 10 seconds
    // });
    // const replyText = await res.text();
    //
    // if (!res.ok) {
    //   throw new Error(`GAS returned HTTP ${res.status}: ${replyText}`);
    // }
    //
    // // Verify GAS accepted the HMAC signature and saved the config
    // const replyJson = JSON.parse(replyText);

    const replyJson = await postToGASWithRetry(
      botConfig.GASURL,
      startupEnvelope,
      {
        maxRetries: 4,
        baseDelayMs: 2000,
      },
    );
    if (replyJson.status !== "ok") {
      throw new Error(`GAS rejected startup payload: ${replyText}`);
    }
    if (!replyJson?.apiKey) {
      throw new Error(`GAS did not return WAHA API key to use: ${replyText}`);
    }
    secretApiKey = replyJson.apiKey.trim();

    dtcon.log(`Startup handshake succeeded`);
    await sendSignalMessage(
      signalConfig.GROUPID,
      "Startup handshake succeeded",
      null,
      1000 * 10,
    );
  } catch (err) {
    if (err instanceof FatalGasError) {
      dtcon.error(
        "[SHUTDOWN] Fatal GAS error or IP block detected. Exiting cleanly (code 0) so Docker does not restart:",
        err.message,
      );
      executeCleanup(0); // Docker 'on-failure' will NOT restart this container
    }

    dtcon.error(
      "[CRASH] Transient network error after retries. Exiting with code 1:",
      err.message,
    );
    executeCleanup(1); // Docker 'on-failure:5' will back off and retry up to 5 times
  }
}

// =========================================================================
// function to ping Signal server regularly
async function signalHeartbeat() {
  // Send a heartbeat ping every 3 hours and auto-delete the message 10 minutes after sending
  let retObj = null;
  let attempts = 0;
  const maxRetries = 5;
  while (attempts < maxRetries && retObj == null) {
    try {
      retObj =
        (await sendSignalMessage(
          signalConfig.GROUPID,
          `Heartbeat ping from ${botConfig.HOSTNAME}`,
          null,
          1000 * 60 * 10,
        )) || {};
    } catch (err) {
      attempts++;
      dtcon.warn(`Daemon connection failed: ${err.message}`);

      if (!["ECONNREFUSED", "ETIMEDOUT"].includes(err.code)) {
        dtcon.error(
          "Unexpected connection failure - will not send SIGNAL heartbeat",
        );
        break;
      }

      if (attempts >= maxRetries) {
        dtcon.error(`Failed to connect to daemon after ${attempts} attempts`);
      }

      // Exponential backoff delay (1s, 2s, 4s, 8s...)
      const delay = 1000 * Math.pow(2, attempts - 1);
      console.log(`Daemon not ready. Retrying in ${delay / 1000}s...`);
      await sleep(delay);
    }
  }
  if (!retObj) {
    return;
  }
}

// =========================================================================
// Create the GAS HTTPS server
const certPath = "/app/certs/fullchain.pem";
const keyPath = "/app/certs/privkey.pem";
const serverOptions = {
  key: fs.readFileSync(keyPath),
  cert: fs.readFileSync(certPath),
};
const x509cert = new crypto.X509Certificate(serverOptions.cert);
const gasServer = https.createServer(serverOptions, async (req, res) => {
  const url = new URL(req.url, `https://${req.headers.host || "localhost"}`);
  const pathname = url.pathname;

  let resTimeout = gasServer.timeout;
  let connectStartTime = Date.now();
  let changeTimeout = connectStartTime + resTimeout - 10000;
  let method = req.method.toUpperCase();
  let goodResult = {
    success: true,
  };
  let failResult = {
    success: false,
  };

  if (method === "GET") {
    // Check header has API key
    const XapiKey = req.headers?.["x-api-key"];
    if (XapiKey !== secretApiKey) {
      let errmsg = "Error: Unauthorized or missing API key";
      return sendJson(res, 401, { ...failResult, error: errmsg });
    }

    if (pathname === "/polls") {
      return sendJson(res, 200, {
        ...goodResult,
        polls: pollStore.getWatchedPolls(),
      });
    }

    // Fetch stored values for a specific poll
    const voteMatch = pathname.match(/^\/polls\/([^/]+)\/votes$/);
    if (voteMatch) {
      const pollMsgId = decodeURIComponent(voteMatch[1]);
      const votes = pollStore.getPollVotes(pollMsgId);
      return sendJson(res, 200, {
        ...goodResult,
        pollMsgId: pollMsgId,
        count: votes.length,
        votes,
      });
    }

    return sendJson(res, 404, {
      ...failResult,
      error: `GET ${pathname} resource not found`,
    });
  } else if (method === "POST" || method === "PUT") {
    let body = "";

    req.on("data", function (chunk) {
      body += chunk;
      if (Date.now() > changeTimeout) {
        resTimeout = resTimeout + 10000;
        res.setTimeout(resTimeout);
        changeTimeout = changeTimeout + 10000;
        dtcon.log(`HTTP Server data: Set new socket timeout: ${resTimeout}`);
      }
    });

    req.on("end", async function () {
      try {
        dtcon.log("Processing end of gasServer packet");
        res.statusCode = 200;

        // Check header has API key
        const XapiKey = req.headers?.["x-api-key"];
        if (XapiKey !== secretApiKey) {
          let errmsg = "Error: Unauthorized or missing API key";
          sendJson(res, 401, { ...failResult, error: errmsg });
          throw new Error(errmsg);
        }

        let jsonObj = JSON.parse(body);
        if (method === "POST" && pathname === "/signal/sendmessage") {
          dtcon.log(`Received sendSignalMessage: ${jsonObj.message}`);
          if ((jsonObj?.qrDataUri ?? null) && qrTimers.size > 0) {
            await fire_authqrTimers();
          }
          let { responseData, timerObj = null } =
            (await sendSignalMessage(
              signalConfig.GROUPID,
              jsonObj.message,
              jsonObj?.qrDataUri ?? null,
              jsonObj?.autoDeletems ?? 0,
            )) || {};
          if (timerObj) {
            qrTimers.add(timerObj);
          }
          return sendJson(res, 200, responseData);
        } else if (method === "POST" && pathname === "/signal/removemessage") {
          dtcon.log(`Received removeSignalMessage: ${jsonObj.timestamp}`);
          let retObj = await removeSignalMessage(
            signalConfig.GROUPID,
            jsonObj.timestamp,
          );
          return sendJson(res, 200, retObj);
        } else if (method === "POST" && pathname === "/polls/watch") {
          // Register a poll to watch
          if (!jsonObj.pollMsgId) {
            return sendJson(res, 400, {
              ...failResult,
              error: "pollMsgId field is missing from payload",
            });
          }

          const result = pollStore.watchPoll(
            jsonObj.pollMsgId,
            jsonObj.ttlHours || 72,
          );
          return sendJson(res, 200, { ...goodResult, ...result });
        } else if (method === "PUT" && pathname === "/polls/recordVote") {
          // Update vote in database
          const recordResult = pollStore.recordVoteEvent(jsonObj);
          const pollMsgId = jsonObj.payload.poll.id;
          const voterId = jsonObj.payload.vote.fromMe
            ? jsonObj.me.id
            : pollMsgId.includes("@g.us")
              ? jsonObj.payload.vote.participant
              : jsonObj.payload.vote.from;
          dtcon.log(
            recordResult.changes > 0
              ? `[Vote Recorded] Poll: ${pollMsgId} | Voter: ${voterId}`
              : `[Vote Ignored] Poll: ${pollMsgId} | Reason: ${recordResult.reason}`,
          );
          return sendJson(res, 200, { ...goodResult, ...recordResult });
        }

        return sendJson(res, 404, {
          ...failResult,
          error: `${method} ${pathname} resource not found`,
        });
      } catch (e) {
        let errmsg =
          "ERROR CAUGHT: " +
          `${e?.stack ?? "no stack"}\n${e?.cause ?? "no cause"}\n${e?.message ?? "no message"}`;
        dtcon.error(errmsg);

        if (!res.headersSent) {
          if (res.statusCode === 200) {
            // Assign 500 error code if it is now yet assigned - internal server error
            res.statusCode = 500;
          }
          sendJson(res, res.statusCode, { ...failResult, error: errmsg });
        }
      } finally {
        if (!res.headersSent) {
          sendJson(res, res.statusCode, goodResult);
        }
      }
    });
  } else if (method === "DELETE") {
    // Delete a specific poll and all its votes immediately
    const deleteMatch = pathname.match(/^\/polls\/([^/]+)$/);
    if (deleteMatch) {
      const pollMsgId = decodeURIComponent(deleteMatch[1]);
      const result = pollStore.deletePoll(pollMsgId);
      return sendJson(res, 200, result);
    }

    return sendJson(res, 404, {
      ...failResult,
      error: `DELETE ${pathname} resource not found`,
    });
  } else {
    let errmsg = `HTTP Server warning: Unhandled method ${method}`;
    dtcon.error(errmsg);
    sendJson(res, 501, { ...failResult, error: errmsg });
  }
});

//server = https.createServer(serverOptions, async (req, res) => {
const server = http.createServer((req, res) => {
  if (req.method !== "POST" || req.url !== "/webhook") {
    res.writeHead(404);
    return res.end("Not Found");
  }

  const incomingHmac = req.headers["x-webhook-hmac"];
  const hmacAlgorithm = req.headers["x-webhook-hmac-algorithm"];

  if (!incomingHmac || !hmacAlgorithm) {
    dtcon.warn(
      "Dropped request: Missing x-webhook-hmac or x-webhook-hmac-algorithm header",
    );
    res.writeHead(401, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: "Missing required HMAC headers" }));
  }

  let rawBody = "";
  req.on("data", (chunk) => {
    rawBody += chunk;
  });

  req.on("end", async () => {
    try {
      const envelope = {
        type: "waha_event",
        headers: {
          hostname: botConfig.HOSTNAME,
          hmac: incomingHmac,
          algorithm: hmacAlgorithm,
        },
        rawBody: rawBody,
      };

      // Validate signature
      const signature = crypto
        .createHmac("sha512", botConfig.WAHA_HMAC_SECRET)
        .update(rawBody)
        .digest("hex");
      if (signature !== incomingHmac) {
        res.statusCode = 401; // Unauthorized or unauthenticated access
        throw new Error(
          `Invalid HMAC signature:\nReceived signature ${incomingHmac}\nComputed signature ${signature}`,
        );
      }

      let wahaObj = JSON.parse(rawBody) || {};
      let session = null;
      const promises = [];

      if (wahaObj?.event === "session.status") {
        session = wahaObj.payload.statuses.at(-1);
        dtcon.log(
          `Received ${session.status} session.status event at timestamp ${session.timestamp}`,
        );

        if (session.timestamp >= wahasession.timestamp) {
          dtcon.log(
            `Saving newer session.status for timestamp ${session.timestamp} and processing it`,
          );
          wahasession.status = session.status;
          wahasession.timestamp = session.timestamp;

          if (session.status === "WORKING") {
            // WORKING event - means authenticated fire all the QR timers
            promises.push(
              (async () => {
                await fire_authqrTimers();
                dtcon.log(`Completed removing earlier QR messages`);
              })(),
            );
          } else if (session.status === "STOPPED") {
            // session is stopped
            //  Can be caused by the following:
            //  - stopped by user via POST /api/sessions/{session}/stop
            //  - logout by user via POST /api/sessions/{session}/logout
            //  - QR scan timeout
            //  - Container restart without auto-start.  The WAHA Docker container restarted
            //    and WHATSAPP_RESTART_ALL_SESSIONS is disabled
          } else if (session.status === "FAILED") {
            // session failed due to authorization require or device has been disconnected
            dtcon.log(
              `session.status FAILED reason: ${JSON.stringify(wahaObj.payload.data?.reason)}`,
            );
            /**
             * Check object in wahaObj.payload.data.reason
             * Reference: https://waha.devlike.pro/docs/engines/gows/#sessionstatus
             * - pay attention to "TemporaryBan" reason.
             * - note also "LoggedOut" reason
             * Other reasons:
             *   ClientOutdated
             *   StreamReplaced
             *   ConnectionFailure
             *   CATRefreshError
             * Should call POST /api/sessions/{session}/logout to clean up when reason is "LoggedOut"
             *   If desire to restart auth process:
             *     call POST /api/sessions/{session}/start - to start the session
             */
          } else if (session.status === "SCAN_QR_CODE") {
            // session required to scan QR code.  Should fetch base64-encode image via
            // GET /api/{session}/auth/qr?format=image
            //   Accept: application/json
          }
        } else {
          dtcon.error(
            `=== Old session.status packet ignored.  Current timestamp: ${wahasession.timestamp}`,
          );
        }
      } else if (wahaObj?.event === "poll.vote") {
        // Convert the poll.id from LID if required so that it can be looked up correctly
        promises.push(
          (async () => {
            // Only records if pollId is currently watched & not expired
            // Update vote in database
            const recordResult = pollStore.recordVoteEvent(wahaObj);
            const pollId = wahaObj.payload.poll.id;
            const voterId = wahaObj.payload.vote.fromMe
              ? (wahaObj?.me?.id ?? "Missing me")
              : pollId.includes("@g.us")
                ? wahaObj.payload?.vote?.participant
                : wahaObj.payload?.vote?.from;
            dtcon.log(
              recordResult.changes > 0
                ? `[Vote Recorded] Poll: ${pollId} | Voter: ${voterId}`
                : `[Vote Ignored] Poll: ${pollId} | Reason: ${recordResult.reason}`,
            );
          })(),
        );
      }

      const gasResponse = await fetch(botConfig.GASURL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(envelope),
      });

      if (!gasResponse.ok) {
        throw new Error(
          `GAS HTTPS infrastructure error: ${gasResponse.status}`,
        );
      }

      // Quickly return to WAHA server with ok response
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({ forwarded: true, gasStatus: gasResponse.status }),
      );

      const gasJson = await gasResponse.json();

      dtcon.log(
        `GAS response to ${wahaObj?.event ?? "NULL"}: ${gasResponse.status} ${JSON.stringify(gasJson, null, 2)}`,
      );

      if (gasJson.status === "ok" && session?.status === "SCAN_QR_CODE") {
        // Await out all the pending promises first
        await Promise.allSettled(promises);
        promises.length = 0;

        promises.push(
          (async () => {
            // session required to scan QR code.  Should fetch base64-encode image via
            // GET /api/{session}/auth/qr?format=image
            //   Accept: application/json
            let result = await sendToWaha(
              `/api/${botConfig.NAME}/auth/qr?format=image`,
              "GET",
              null,
              { Accept: "application/json" },
            );
            dtcon.log(`QR result: ${JSON.stringify(result, null, 2)}`);
            if (result.status === 200) {
              const next_promises = [];
              envelope.type = "proxy_event";
              let qrBody = JSON.stringify({
                event: "proxy.qr",
                timestamp: Date.now(),
                qr: result.body,
              });
              envelope.headers.hmac = crypto
                .createHmac("sha512", botConfig.WAHA_HMAC_SECRET)
                .update(qrBody)
                .digest("hex");
              envelope.rawBody = qrBody;

              try {
                next_promises.push(
                  (async () => {
                    // Fire all Auth QR timers before sending Signal message of QR auth image
                    await fire_authqrTimers();

                    let qrData = JSON.parse(result.body);
                    const { timerObj } =
                      (await sendSignalMessage(
                        signalConfig.GROUPID,
                        `Please open the WhatsApp app on the ZBPA phone and scan this QR code to link ${botConfig.HOSTNAME} to the ZBPA WhatsApp account`,
                        `data:${qrData.mimetype};base64,${qrData.data}`,
                        1000 * 60 * 5,
                      )) || {};
                    if (timerObj) {
                      qrTimers.add(timerObj);
                    }
                  })(),
                );

                // Send the QR image to GAS
                next_promises.push(
                  fetch(botConfig.GASURL, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(envelope),
                  }),
                );

                // await all pending promises at this level
                await Promise.allSettled(next_promises);
              } catch (e) {
                dtcon.error(
                  `Failed to send QR image to signal ${e?.message || JSON.stringify(e)}`,
                );
                dtcon.error(`QR text: ${result.body}`);
              }
            }
          })(),
        );
      }

      // await all pending promises
      await Promise.allSettled(promises);
    } catch (err) {
      dtcon.error("Proxy error:", err.message);
      if (!res.headersSent) {
        if (res.statusCode === 200) {
          // No error code assigned, so just say this is internal server error
          res.writeHead(500);
        }
        res.end("Internal Server Error");
      }
    }
  });
});

async function registerWahaWebhook() {
  const webhookConfig = {
    config: {
      webhooks: [
        {
          url: botConfig.PROXY_WEBHOOK_URL,
          events: [
            "poll.vote",
            "poll.vote.failed",
            "message",
            "session.status",
            "group.v2.participants",
          ],
          hmac: {
            key: botConfig.WAHA_HMAC_SECRET,
          },
        },
      ],
    },
  };

  let result = await sendToWaha(
    `/api/sessions/${botConfig.NAME}`,
    "PUT",
    webhookConfig,
  );

  // If session does not exist, create and start it
  if (result.status === 404) {
    dtcon.log(
      `Session '${botConfig.NAME}' not found. Creating and starting it now...`,
    );
    result = await sendToWaha("/api/sessions", "POST", {
      name: botConfig.NAME,
      start: true,
      config: webhookConfig,
    });
  }
  // For security - will blank out the waha hmac secret
  let resultObj = JSON.parse(result.body);
  if (resultObj?.config?.webhooks) {
    resultObj.config.webhooks.forEach((o) => {
      if (o?.hmac?.key) {
        o.hmac.key = "*".repeat(o.hmac.key.length);
      }
    });
  }

  dtcon.log(
    `Webhook registration response (HTTP ${result.status}):\n${JSON.stringify(resultObj, null, 2)}`,
  );
}

async function removeSignalMessage(groupId, timestamp) {
  dtcon.log(
    `removeSignalMessage: groupId: ${groupId}, ts: ${timestamp}; ${typeof timestamp}`,
  );
  return new Promise((resolve, reject) => {
    const chunks = [];

    const signalClient = net.createConnection(signalConfig.SOCKET, () => {
      const payload = {
        jsonrpc: "2.0",
        id: Date.now(), // Unique ID for tracking responses
        method: "remoteDelete",
        params: {
          groupIds: [groupId],
          targetTimestamp: timestamp,
        },
      };

      dtcon.log("Connected to signal-cli daemon.");

      // Every JSON-RPC request must end with a newline character
      signalClient.write(JSON.stringify(payload) + "\n");

      dtcon.log("Remote delete message sent to Signal daemon");
      dtcon.log(JSON.stringify(payload, null, 2));
    });

    // Accumulate incoming data chunks
    signalClient.on("data", (data) => {
      chunks.push(data);
      if (data.toString().endsWith("\n")) {
        signalClient.end();
      }
    });

    // 3. Resolve response on 'end'
    signalClient.on("end", () => {
      try {
        const responseData = JSON.parse(Buffer.concat(chunks).toString());
        dtcon.log("Daemon Response:", JSON.stringify(responseData, null, 2));
        resolve(responseData);
      } catch (parseErr) {
        dtcon.error(
          `Failed to parse JSON response from daemon: ${parseErr.message}`,
        );
        reject(parseErr);
      }
    });

    // 4. Handle connection errors
    signalClient.on("error", (err) => {
      dtcon.error("Failed to connect to Signal daemon:", err.message);
      reject(err);
    });
  });
}

/**
 * Sends message to signal-cli daemon
 * @param {string} groupId - ID of recipient
 * @param {string} text - message to send to recipient
 * @param {string} [qrDataUri=null] - optional image to send to recipient.  The format is:
 *       "data:<MIME-TYPE>;filename=<FILENAME>;base64,<BASE64-ENCODED DATA>".
 *       The ;filename=<FILENAME> can be omitted if this is not required.
 * @param {number} [autoDeletems=0] - optional parameter to indicate whether message should be
 *       auto-deleted after specified milliseconds.  If 0, the message is never deleted.
 */
async function sendSignalMessage(
  groupId,
  text,
  qrDataUri = null,
  autoDeletems = 0,
) {
  // 1. Wrap network communication in a Promise
  return new Promise((resolve, reject) => {
    const chunks = [];

    const signalClient = net.createConnection(signalConfig.SOCKET, () => {
      const payload = {
        jsonrpc: "2.0",
        id: Date.now(), // Unique ID for tracking responses
        method: "send",
        params: {
          groupId: groupId,
          message: text,
          ...(qrDataUri && {
            attachments: [qrDataUri],
          }),
        },
      };

      dtcon.log("Connected to signal-cli daemon.");

      // Every JSON-RPC request must end with a newline character
      signalClient.write(JSON.stringify(payload) + "\n");

      dtcon.log(`Message sent to Signal daemon: "${text}"`);
    });

    // Accumulate incoming data chunks
    signalClient.on("data", (data) => {
      chunks.push(data);
      if (data.toString().endsWith("\n")) {
        signalClient.end();
      }
    });

    // 2. Resolve response on 'end'
    signalClient.on("end", () => {
      try {
        const rawData = Buffer.concat(chunks).toString();
        dtcon.log(`Daemon raw response: ${rawData}`);

        // Split by newline
        const lines = rawData.split("\n");

        let responseData = null;

        for (const line of lines) {
          if (!line.trim()) {
            continue; // skip empty lines
          }

          try {
            const parsedObj = JSON.parse(line);

            if (parsedObj.id !== undefined) {
              responseData = parsedObj;
              break; // Found the correct response
            }
          } catch (e) {
            dtcon.error(`Failed to parse line: ${line}\nERROR: ${e.message}`);
          }
        }
        if (!responseData) {
          throw new Error("Failed to get proper signal-cli daemon response");
        }
        dtcon.log("Daemon Response:", JSON.stringify(responseData, null, 2));

        let retObj = {
          responseData: responseData,
          timerObj: null,
        };

        if (autoDeletems) {
          // Set a timeout to remove the message
          retObj.timerObj = deleteSignalQueue.add(
            async (timerObj) => {
              await removeSignalMessage(
                timerObj.metadata.groupId,
                timerObj.metadata.timestamp,
              );
            },
            autoDeletems,
            {
              groupId: groupId,
              timestamp: responseData.result.timestamp,
              hasQR: qrDataUri != null,
            },
          );
        }
        resolve(retObj);
      } catch (parseErr) {
        dtcon.error(
          `Failed to parse JSON response from daemon: ${parseErr.message}`,
        );
        reject(parseErr);
      }
    });

    // 3. Handle connection errors
    signalClient.on("error", (err) => {
      dtcon.error("Failed to connect to Signal daemon:", err.message);
      reject(err);
    });
  });
}

// Run announceStartup() FIRST; only open the port if GAS confirms receipt
announceStartup().then(() => {
  server.listen(botConfig.PROXY_PORT, "0.0.0.0", () => {
    dtcon.log(
      `WAHA Proxy verified and listening on port ${botConfig.PROXY_PORT}`,
    );
  });

  gasServer.listen(botConfig.BOT_PUBLIC_PORT, "0.0.0.0", () => {
    dtcon.log(`GAS server listening on port ${botConfig.BOT_PUBLIC_PORT}`);
  });

  // Set Signal heartbeat every 3 hours
  setImmediate(signalHeartbeat);
  setInterval(signalHeartbeat, 1000 * 60 * 60 * 3);

  // Register process exit functions that should not be registered via onExit
  process.on("uncaughtException", (err) => {
    dtcon.error("Caught Exception at Line:", err.stack.split("\n")[1]);
    executeCleanup(1);
  });

  process.on("unhandledRejection", (reason, promise) => {
    // Print out stack for an Error object
    if (reason instanceof Error) {
      dtcon.error(`Unhandled Rejection Stack: ${reason.stack}`);
    } else {
      dtcon.error(`Unhandled Rejection (no stack): ${reason}`);
    }
    executeCleanup(1);
  });

  process.on("SIGTERM", () => {
    // Only triggers if the event loop is empty and no process.exit() was called
    executeCleanup(0);
  });

  process.on("SIGINT", () => {
    // Only triggers if the event loop is empty and no process.exit() was called
    executeCleanup(0);
  });

  onExit(async () => {
    // cleanup the timer queues
    await deleteSignalQueue.cleanup();

    // Stop accepting new TCP connections from GAS
    gasServer.close(() => {
      dtcon.log("GAS Server closed.");
    });
    // Stop accepting new TCP connections from WAHA server
    server.close(() => {
      dtcon.log("WAHA Server closed.");
    });
  });

  registerWahaWebhook();
});
