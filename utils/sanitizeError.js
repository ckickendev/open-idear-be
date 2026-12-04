/**
 * Redacts credentials, tokens, MongoDB URI passwords, and API key headers/query params
 * from error messages, stack traces, and log output without inspecting raw Axios config/request objects.
 */

function redactSensitiveText(input) {
  if (typeof input !== "string" || input.length === 0) return input;
  return input
    .replace(/(mongodb(?:\+srv)?:\/\/)([^@\s/]+)@/gi, "$1[REDACTED]@")
    .replace(/([?&](?:key|api_key|apikey|token|access_token|secret|password)=)[^&\s"']+/gi, "$1[REDACTED]")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]")
<<<<<<< HEAD
    .replace(/((?:x-goog-api-key|AccessKey|Authorization|GEMINI_API_KEY|OPENAI_API_KEY|SECRET_KEY)["']?\s*[:=]\s*["']?)[^"',\s}\]]+/gi, "$1[REDACTED]")
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[REDACTED_API_KEY]")
    .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_API_KEY]");
=======
    .replace(/((?:x-goog-api-key|AccessKey|Authorization)["']?\s*[:=]\s*["']?)[^"',\s}\]]+/gi, "$1[REDACTED]");
>>>>>>> c1b57c2 (feat: implement dual-backend primary/backup architecture and production hardening)
}

function sanitizeError(err) {
  if (!err) {
    return { message: "Unknown error" };
  }
  if (typeof err === "string") {
    return { message: redactSensitiveText(err) };
  }

  const message = redactSensitiveText(
    String(err.message || err.response?.data?.error?.message || err || "Unknown error")
  );
  const code = err.code !== undefined ? String(err.code) : undefined;
  const status =
    typeof err.response?.status === "number"
      ? err.response.status
      : typeof err.status === "number"
        ? err.status
        : undefined;
  const stack =
    typeof err.stack === "string" ? redactSensitiveText(err.stack) : undefined;

  return {
    message,
    ...(code !== undefined ? { code } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(stack !== undefined ? { stack } : {}),
  };
}

function formatSafeError(err, includeStack = false) {
  const safe = sanitizeError(err);
  const meta = [safe.code, safe.status ? `HTTP ${safe.status}` : null]
    .filter(Boolean)
    .join(", ");
  const header = meta ? `[${meta}] ${safe.message}` : safe.message;
  if (includeStack && safe.stack) {
    return `${header}\n${safe.stack}`;
  }
  return header;
}

module.exports = {
  redactSensitiveText,
  sanitizeError,
  formatSafeError,
};
