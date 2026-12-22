const axios = require("axios");
const crypto = require("crypto");
const { ConsoleLogger } = require("../core");
const { redactSensitiveText } = require("./sanitizeError");

/**
 * Tells the Next.js frontend to drop cached public pages after content changes
 * (POST {ROOT_FRONTEND}/api/revalidate, signed with WEBHOOK_SECRET).
 *
 * - Best effort: never delays or fails the request that changed the content.
 *   If it fails, pages still refresh when their cache expires.
 * - Bursts (e.g. editor autosave) are merged into one call per model per window.
 */
const COALESCE_WINDOW_MS = 3000;
const REQUEST_TIMEOUT_MS = 10000;

const pendingTimers = new Map();
let warnedMissingConfig = false;

async function sendRevalidation(model) {
  const secret = String(process.env.WEBHOOK_SECRET || "").trim();
  const frontendUrl = String(process.env.ROOT_FRONTEND || "").trim().replace(/\/+$/, "");
  if (!secret || !frontendUrl) {
    if (!warnedMissingConfig) {
      warnedMissingConfig = true;
      ConsoleLogger.warn(
        "[Revalidate] WEBHOOK_SECRET or ROOT_FRONTEND is not set; published changes will wait for the page cache to expire."
      );
    }
    return false;
  }

  const body = JSON.stringify({ model, action: "update" });
  const signature = crypto.createHmac("sha256", secret).update(body).digest("hex");

  try {
    await axios.post(`${frontendUrl}/api/revalidate`, body, {
      headers: {
        "Content-Type": "application/json",
        "x-webhook-signature": `sha256=${signature}`,
      },
      timeout: REQUEST_TIMEOUT_MS,
      // A redirect would turn the POST into a GET and look like success
      maxRedirects: 0,
    });
    return true;
  } catch (error) {
    ConsoleLogger.warn(
      `[Revalidate] Could not refresh "${model}" pages: ${redactSensitiveText(error?.message || "unknown error")}`
    );
    return false;
  }
}

function scheduleRevalidation(model, delayMs = COALESCE_WINDOW_MS) {
  if (pendingTimers.has(model)) return;
  const timer = setTimeout(() => {
    pendingTimers.delete(model);
    sendRevalidation(model);
  }, delayMs);
  if (timer.unref) timer.unref();
  pendingTimers.set(model, timer);
}

/**
 * Route middleware: refreshes `model` pages after a successful response.
 * A handler can set `res.locals.skipRevalidation = true` when nothing public changed.
 */
function revalidateOnSuccess(model) {
  return function revalidateFrontendPages(req, res, next) {
    res.on("finish", () => {
      if (res.statusCode >= 200 && res.statusCode < 300 && !res.locals.skipRevalidation) {
        scheduleRevalidation(model);
      }
    });
    next();
  };
}

module.exports = { revalidateOnSuccess, scheduleRevalidation, sendRevalidation };
