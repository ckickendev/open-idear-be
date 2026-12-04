/**
 * Dual-Backend Instance Role & Background Worker Runtime Configuration
 *
 * Explicitly governs execution behavior across:
 *   - Home Server Primary: INSTANCE_ROLE=primary, ENABLE_BACKGROUND_WORKERS=true
 *   - Render Backup:       INSTANCE_ROLE=backup,  ENABLE_BACKGROUND_WORKERS=false
 *
 * Note: INSTANCE_ROLE is descriptive operational configuration, NOT a substitute
 * for database-backed distributed locking on exclusive background jobs.
 */

const VALID_PRODUCTION_ROLES = ["primary", "backup"];
const VALID_DEV_ROLES = ["primary", "backup", "standalone"];

function resolveInstanceConfig(env = process.env) {
  const nodeEnv = (env.NODE_ENV || "development").trim();
  const isProduction = nodeEnv === "production";

  const rawRole = env.INSTANCE_ROLE !== undefined ? String(env.INSTANCE_ROLE).trim().toLowerCase() : "";
  const rawWorkers =
    env.ENABLE_BACKGROUND_WORKERS !== undefined
      ? String(env.ENABLE_BACKGROUND_WORKERS).trim().toLowerCase()
      : "";

  const errors = [];

  // 1. Validate INSTANCE_ROLE
  let role;
  if (!rawRole) {
    if (isProduction) {
      errors.push(
        "Missing required environment variable INSTANCE_ROLE in production (expected 'primary' or 'backup')."
      );
    } else {
      role = "standalone";
    }
  } else {
    const allowedRoles = isProduction ? VALID_PRODUCTION_ROLES : VALID_DEV_ROLES;
    if (!allowedRoles.includes(rawRole)) {
      errors.push(
        `Invalid INSTANCE_ROLE '${env.INSTANCE_ROLE}'. Allowed values in ${nodeEnv}: ${allowedRoles.join(", ")}.`
      );
    } else {
      role = rawRole;
    }
  }

  // 2. Validate ENABLE_BACKGROUND_WORKERS (never inferred from NODE_ENV alone)
  let enableBackgroundWorkers;
  if (!rawWorkers) {
    if (isProduction) {
      errors.push(
        "Missing required environment variable ENABLE_BACKGROUND_WORKERS in production (expected 'true' or 'false')."
      );
    } else {
      // Safe non-production default: disabled on backup, enabled on local dev standalone/primary
      enableBackgroundWorkers = role !== "backup";
    }
  } else if (rawWorkers === "true") {
    enableBackgroundWorkers = true;
  } else if (rawWorkers === "false") {
    enableBackgroundWorkers = false;
  } else {
    errors.push(
      `Invalid ENABLE_BACKGROUND_WORKERS '${env.ENABLE_BACKGROUND_WORKERS}'. Expected strict boolean string 'true' or 'false'.`
    );
  }

  // 3. Guard against contradictory backup + active worker configuration
  if (role === "backup" && enableBackgroundWorkers === true) {
    errors.push(
      "Contradictory configuration: INSTANCE_ROLE='backup' cannot be combined with ENABLE_BACKGROUND_WORKERS='true'. Render backup instances must keep exclusive background workers disabled."
    );
  }

  if (errors.length > 0) {
    const err = new Error(errors.join(" "));
    err.code = "INVALID_INSTANCE_CONFIG";
    err.errors = errors;
    throw err;
  }

  return {
    nodeEnv,
    isProduction,
    role,
    enableBackgroundWorkers,
  };
}

module.exports = {
  VALID_PRODUCTION_ROLES,
  VALID_DEV_ROLES,
  resolveInstanceConfig,
};
