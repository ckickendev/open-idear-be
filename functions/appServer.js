const path = require("path");
const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const { ConsoleLogger } = require("../core");
const { redactSensitiveText } = require("../utils/sanitizeError");
const { default: mongoose } = require("mongoose");
require("dotenv").config({ path: path.resolve(__dirname, "../.env") });

class AppServer {
  static isFatalMongoConfigError(err) {
    if (!err) return false;
    const name = String(err.name || "");
    const codeName = String(err.codeName || "");
    const code = err.code;
    const msg = String(err.message || "");
    if (name === "MongoParseError" || name === "MongoInvalidArgumentError") {
      return true;
    }
    if (
      code === 18 ||
      code === 8000 ||
      codeName === "AuthenticationFailed" ||
      codeName === "AtlasError" ||
      /authentication failed|bad auth|auth failed|invalid scheme|uri must/i.test(msg)
    ) {
      return true;
    }
    return false;
  }
  _app = express();
  _port = 5001;
  _server = null;
  _isShuttingDown = false;
  _shutdownPromise = null;
  _shutdownHooks = [];
  _dbReconnectTimer = null;
  _dbListenersRegistered = false;
  _signalsRegistered = false;

  constructor(controllers = [], instanceConfig = null) {
    this._instanceConfig = instanceConfig;
    this._app.locals.isShuttingDown = false;
    this._app.locals.instanceRole = instanceConfig?.role || process.env.INSTANCE_ROLE || "standalone";
    this._app.locals.workersEnabled =
      typeof instanceConfig?.enableBackgroundWorkers === "boolean"
        ? instanceConfig.enableBackgroundWorkers
        : process.env.ENABLE_BACKGROUND_WORKERS !== "false";
    this.loadDatabase();
    this.initMiddleWares();
    this.loadControllers(controllers);
    this.initErrorHandling();
  }

  registerShutdownHook = (hookFn) => {
    if (typeof hookFn === "function") {
      this._shutdownHooks.push(hookFn);
    }
  };

  isShuttingDown = () => this._isShuttingDown;

  // CORS
  loadCorsOption = () => {
    const cfg = process.env.CORS_ALLOW_ORIGINS;
    if (!cfg) throw new Error("ENV CORS not provider! (CORS_ALLOW_ORIGINS)");

    // comma-separated list in .env, e.g.:
    // CORS_ALLOW_ORIGINS=https://openidear.vercel.app,https://openidear-*-ckickendevs-projects.vercel.app,http://localhost:3000
    const allowed = cfg
      .split(",")
      .map((s) => s.trim().replace(/\/+$/, ""))
      .filter(Boolean);

    if (process.env.NODE_ENV === "production") {
      const insecureOrigins = allowed.filter(
        (o) =>
          o === "*" ||
          o.startsWith("http://") ||
          /\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(o)
      );
      if (insecureOrigins.length > 0) {
        ConsoleLogger.warn(
          `CORS_ALLOW_ORIGINS contains non-HTTPS or localhost origins in production: ${insecureOrigins.join(", ")}`
        );
      }
    }

    const exactOrigins = new Set();
    const wildcardMatchers = [];

    for (const entry of allowed) {
      if (entry === "*") continue; // Never allow bare "*" with credentials: true
      if (entry.includes("*")) {
        // Restrict wildcard "*" to valid hostname label chars so attackers cannot spoof domains
        const escaped = entry
          .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
          .replace(/\*/g, "[a-zA-Z0-9-]+");
        wildcardMatchers.push(new RegExp(`^${escaped}$`, "i"));
      } else {
        exactOrigins.add(entry);
      }
    }

    const isOriginAllowed = (origin) => {
      const normalized = String(origin || "").trim().replace(/\/+$/, "");
      if (exactOrigins.has(normalized)) return true;
      return wildcardMatchers.some((re) => re.test(normalized));
    };

    return {
      origin(origin, cb) {
        // allow non-browser clients (no Origin header)
        if (!origin) return cb(null, true);
        if (isOriginAllowed(origin)) return cb(null, true);
        return cb(new Error(`Not allowed by CORS: ${origin}`));
      },
      credentials: true, // keep true ONLY if you use cookies/session
      methods: ["OPTIONS", "GET", "HEAD", "PUT", "PATCH", "POST", "DELETE"],
      allowedHeaders: [
        "Content-Type",
        "Authorization",
        "Accept-Language",
        "x-locale",
        "x-cron-secret",
        "x-idempotency-key",
      ],
      exposedHeaders: ["Content-Type"],
      optionsSuccessStatus: 204,
    };
  };

  loadControllers = (controllers) => {
    controllers.forEach((controller) => {
      this._app.use("/", controller._router);
    });
  };

  initMiddleWares() {
    const corsOptions = this.loadCorsOption();
    this._app.set("trust proxy", 1);

    // CORS must be first to ensure it's applied even for early responses from other middlewares
    this._app.use(cors(corsOptions));
    this._app.options("*", cors(corsOptions)); // handle all preflights

    // Security headers
    this._app.use(helmet());

    // add Vary: Origin to prevent cache poisoning
    this._app.use((req, res, next) => { res.header("Vary", "Origin"); next(); });

    // Reject new non-health requests over keep-alive connections once graceful shutdown begins
    this._app.use((req, res, next) => {
      if (!this._isShuttingDown) return next();
      const p = req.path || "";
      if (
        p === "/" ||
        p === "/health" ||
        p === "/api/health" ||
        p === "/health/ready" ||
        p === "/ping" ||
        p === "/health/live"
      ) {
        return next();
      }
      res.setHeader("Connection", "close");
      res.setHeader("Retry-After", "5");
      return res.status(503).json({
        error: "Server is shutting down. Please retry shortly.",
        code: "SERVICE_SHUTTING_DOWN",
        status: 503,
      });
    });

    // Rate limiting – skip local development or use relaxed limit to avoid blocking HMR/Fast Refresh
    const isDev = process.env.NODE_ENV !== "production";
    const envRateLimit = parseInt(process.env.RATE_LIMIT_MAX, 10);
    const rateLimitMax = !isNaN(envRateLimit) ? envRateLimit : (isDev ? 10000 : 1000);

    const limiter = rateLimit({
      windowMs: 15 * 60 * 1000, // 15 minutes
      max: isDev ? Math.max(rateLimitMax, 10000) : rateLimitMax,
      standardHeaders: true,
      legacyHeaders: false,
      message: "Too many requests from this IP, please try again after 15 minutes",
      skip: (req) => {
        // Skip rate limiting in development for local machine requests
        if (isDev) {
          const ip = req.ip || req.connection?.remoteAddress || "";
          if (
            ip === "127.0.0.1" ||
            ip === "::1" ||
            ip === "::ffff:127.0.0.1" ||
            ip.includes("localhost")
          ) {
            return true;
          }
        }
        return false;
      },
    });
    this._app.use(limiter);

    this._app.use(
      express.json({
        limit: "10mb",
        verify: (req, res, buf) => {
          req.rawBody = buf;
        },
      })
    );
    this._app.use(express.urlencoded({ extended: true }));
  }

  initErrorHandling() {
    // 404 handler
    this._app.use((req, res, next) => {
      res.status(404).json({ error: "Not Found" });
    });

    // Global error handler

    this._app.use((err, req, res, next) => {
      const safeMessage = redactSensitiveText(err?.message || "Internal Server Error");
      ConsoleLogger.error(`Error: ${safeMessage}`);
      const status =
        typeof err?.status === "number" && err.status >= 400 && err.status < 600
          ? err.status
          : 500;
      const isProduction = process.env.NODE_ENV === "production";
      const clientMessage =
        status >= 500 && isProduction ? "Internal Server Error" : safeMessage;
      if (typeof err?.retryAfterSeconds === "number" && err.retryAfterSeconds > 0) {
        res.setHeader("Retry-After", String(err.retryAfterSeconds));
      }
      res.status(status).json({
        error: clientMessage,
        status,
        ...(err?.code ? { code: err.code } : {}),
        ...(typeof err?.retryAfterSeconds === "number" ? { retryAfterSeconds: err.retryAfterSeconds } : {}),
      });
    });
  }

  loadDatabase = () => {
    const mongoUrl = process.env.MONGO_URL;
    const isDev = process.env.NODE_ENV !== "production";

    mongoose.set("strictQuery", true);

    if (!this._dbListenersRegistered) {
      this._dbListenersRegistered = true;

      mongoose.connection.on("connected", () => {
        if (this._dbReconnectTimer) {
          clearTimeout(this._dbReconnectTimer);
          this._dbReconnectTimer = null;
        }
        ConsoleLogger.success("MongoDB connected successfully");
        // Hydrate encrypted Admin-managed AI & Media API keys from MongoDB (hot-reloads providerRegistry)
        try {
          const { aiCredentialsService } = require("../services/aiCredentials.service");
          aiCredentialsService.loadFromDatabase().catch((err) => {
            ConsoleLogger.warn(`AI credentials DB load skipped: ${err?.message || err}`);
          });
        } catch (err) {
          ConsoleLogger.warn(`AI credentials service unavailable: ${err?.message || err}`);
        }
      });

      mongoose.connection.on("error", (err) => {
        ConsoleLogger.error(`MongoDB connection error: ${redactSensitiveText(err.message)}`);
      });

      mongoose.connection.on("disconnected", () => {
        if (!this._isShuttingDown) {
          ConsoleLogger.warn("MongoDB disconnected");
        }
      });
    }

    const connectWithRetry = () => {
      if (this._isShuttingDown || !mongoUrl) return;
      if (mongoose.connection.readyState === 1 || mongoose.connection.readyState === 2) {
        return;
      }

      mongoose
        .connect(mongoUrl, {
          autoCreate: isDev,
          autoIndex: isDev,
          serverSelectionTimeoutMS: 10000,
          socketTimeoutMS: 45000,
          maxIdleTimeMS: 60000,
          family: 4, // Prefer IPv4 to avoid DNS getaddrinfo ENOTFOUND IPv6 timeout issues
          minPoolSize: isDev ? 0 : 1,
          maxPoolSize: 10,
        })
        .catch((err) => {
          if (this._isShuttingDown) return;
          const safeMsg = redactSensitiveText(err.message || String(err));

          if (AppServer.isFatalMongoConfigError(err)) {
            ConsoleLogger.error(
              `[FATAL] Non-transient MongoDB configuration/authentication error (${safeMsg}). Exiting.`
            );
            process.exit(1);
            return;
          }

          ConsoleLogger.error(
            `MongoDB initial connection failed (${safeMsg}). Retrying in 5s...`
          );
          if (this._dbReconnectTimer) clearTimeout(this._dbReconnectTimer);
          this._dbReconnectTimer = setTimeout(connectWithRetry, 5000);
          if (this._dbReconnectTimer.unref) this._dbReconnectTimer.unref();
        });
    };

    connectWithRetry();
  };

  shutdown = (signal = "SIGTERM", exitCode = 0) => {
    if (this._isShuttingDown) {
      return this._shutdownPromise;
    }
    this._isShuttingDown = true;
    this._app.locals.isShuttingDown = true;

    if (this._dbReconnectTimer) {
      clearTimeout(this._dbReconnectTimer);
      this._dbReconnectTimer = null;
    }

    ConsoleLogger.info(`Received ${signal}. Shutting down gracefully...`);

    // Budget: parallel 12s drain (workers + HTTP) + ~2s DB close < 20s forceTimeout < 25s WinSW stopTimeout
    const drainTimeoutMs = 12000;
    const forceTimeoutMs = 20000;
    const forceTimer = setTimeout(() => {
      ConsoleLogger.error(
        `Graceful shutdown timed out after ${forceTimeoutMs}ms. Forcing exit.`
      );
      if (this._server && typeof this._server.closeAllConnections === "function") {
        this._server.closeAllConnections();
      }
      process.exit(1);
    }, forceTimeoutMs);
    if (forceTimer.unref) forceTimer.unref();

    this._shutdownPromise = (async () => {
      // 1. Stop background workers AND drain HTTP server concurrently within drainTimeoutMs
      const workerStopPromise =
        this._shutdownHooks.length > 0
          ? Promise.allSettled(
              this._shutdownHooks.map((hook) => Promise.resolve().then(() => hook(drainTimeoutMs)))
            )
          : Promise.resolve();

      const httpDrainPromise =
        this._server && this._server.listening
          ? new Promise((resolve) => {
              let drainTimer = setTimeout(() => {
                ConsoleLogger.warn(
                  `HTTP request drain reached ${drainTimeoutMs}ms limit; closing remaining active connections.`
                );
                if (typeof this._server.closeAllConnections === "function") {
                  this._server.closeAllConnections();
                }
                resolve();
              }, drainTimeoutMs);
              if (drainTimer.unref) drainTimer.unref();

              this._server.close((err) => {
                clearTimeout(drainTimer);
                if (err) {
                  ConsoleLogger.error(`HTTP server close error: ${err.message}`);
                } else {
                  ConsoleLogger.info("HTTP server closed.");
                }
                resolve();
              });
              if (typeof this._server.closeIdleConnections === "function") {
                this._server.closeIdleConnections();
              }
            })
          : Promise.resolve();

      await Promise.allSettled([workerStopPromise, httpDrainPromise]);

      // 2. Close MongoDB connection cleanly after all workers & HTTP handlers have settled
      try {
        if (mongoose.connection.readyState !== 0) {
          await mongoose.connection.close(false);
          ConsoleLogger.info("MongoDB connection closed.");
        }
      } catch (dbErr) {
        ConsoleLogger.error(`Error closing MongoDB connection: ${redactSensitiveText(dbErr.message)}`);
      } finally {
        clearTimeout(forceTimer);
      }

      process.exit(exitCode);
    })();

    return this._shutdownPromise;
  };

  startListening() {
    const PORT = process.env.PORT || this._port;
    const isProd = process.env.NODE_ENV === "production";
    const isRenderManaged = String(process.env.RENDER || "").toLowerCase() === "true";
    const HOST = process.env.HOST
      ? process.env.HOST.trim()
      : isProd
        ? isRenderManaged
          ? "0.0.0.0"
          : "127.0.0.1"
        : undefined;

    const onListening = () => {
      ConsoleLogger.info(`Server start on ${HOST ? `${HOST}:${PORT}` : PORT}!`);
    };

    const server = HOST
      ? this._app.listen(PORT, HOST, onListening)
      : this._app.listen(PORT, onListening);

    this._server = server;
    // Align keep-alive and request timeouts for long-running multi-stage AI pipelines
    server.keepAliveTimeout = 65000;
    server.headersTimeout = 66000;
    server.requestTimeout = 360000;

    server.on("error", (err) => {
      if (err.code === "EADDRINUSE") {
        ConsoleLogger.error(
          `Port ${PORT} is already in use (EADDRINUSE). Exiting for supervisor recovery.`
        );
      } else {
        ConsoleLogger.error(`Server listen error (${err.code || "UNKNOWN"}): ${err.message}`);
      }
      process.exit(1);
    });

    if (!this._signalsRegistered) {
      this._signalsRegistered = true;
      process.on("SIGTERM", () => this.shutdown("SIGTERM", 0));
      process.on("SIGINT", () => this.shutdown("SIGINT", 0));
      process.on("SIGBREAK", () => this.shutdown("SIGBREAK", 0));
    }

    // Nodemon restart handling (POSIX development only)
    if (process.platform !== "win32") {
      process.once("SIGUSR2", async () => {
        if (this._shutdownHooks.length > 0) {
          await Promise.allSettled(
            this._shutdownHooks.map((hook) => Promise.resolve().then(() => hook(5000)))
          );
        }
        if (this._server && this._server.listening) {
          this._server.close(() => {
            process.kill(process.pid, "SIGUSR2");
          });
          if (typeof this._server.closeIdleConnections === "function") {
            this._server.closeIdleConnections();
          }
        } else {
          process.kill(process.pid, "SIGUSR2");
        }
      });
    }

    return server;
  }
}

module.exports = AppServer;