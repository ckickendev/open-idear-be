const path = require("path");
const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const { ConsoleLogger } = require("../core");
const { default: mongoose } = require("mongoose");
require("dotenv").config({ path: path.resolve(__dirname, "../.env") });

class AppServer {
  _app = express();
  _port = 5001;
  _server = null;
  _isShuttingDown = false;
  _shutdownPromise = null;
  _shutdownHooks = [];
  _dbReconnectTimer = null;
  _dbListenersRegistered = false;

  constructor(controllers = []) {
    this._app.locals.isShuttingDown = false;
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
    // CORS_ALLOW_ORIGINS=https://openidear.vercel.app,https://www.openidear.vercel.app,http://localhost:3000
    const allowed = cfg.split(",").map(s => s.trim()).filter(Boolean);

    return {
      origin(origin, cb) {
        // allow non-browser clients (no Origin header)
        if (!origin) return cb(null, true);
        if (allowed.includes(origin)) return cb(null, true);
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
      ConsoleLogger.error(`Error: ${err.message}`);
      const status = err.status || 500;
      res.status(status).json({
        error: err.message || "Internal Server Error",
        status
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
      });

      mongoose.connection.on("error", (err) => {
        ConsoleLogger.error(`MongoDB connection error: ${err.message}`);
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
          family: 4, // Prefer IPv4 to avoid DNS getaddrinfo ENOTFOUND IPv6 timeout issues
          maxPoolSize: 10,
        })
        .catch((err) => {
          if (this._isShuttingDown) return;
          ConsoleLogger.error(
            `MongoDB initial connection failed (${err.message}). Retrying in 5s...`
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

    const forceTimeoutMs = 15000;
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
      // 1. Stop background workers (e.g. AIWorker) before severing DB
      if (this._shutdownHooks.length > 0) {
        await Promise.allSettled(
          this._shutdownHooks.map((hook) => Promise.resolve().then(() => hook()))
        );
      }

      // 2. Stop accepting new HTTP requests and close idle keep-alive sockets (e.g. cloudflared)
      if (this._server && this._server.listening) {
        await new Promise((resolve) => {
          this._server.close((err) => {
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
        });
      }

      // 3. Close MongoDB connection cleanly
      try {
        if (mongoose.connection.readyState !== 0) {
          await mongoose.connection.close(false);
          ConsoleLogger.info("MongoDB connection closed.");
        }
      } catch (dbErr) {
        ConsoleLogger.error(`Error closing MongoDB connection: ${dbErr.message}`);
      } finally {
        clearTimeout(forceTimer);
      }

      process.exit(exitCode);
    })();

    return this._shutdownPromise;
  };

  startListening() {
    const PORT = process.env.PORT || this._port;
    const HOST = process.env.HOST ? process.env.HOST.trim() : undefined;

    const onListening = () => {
      ConsoleLogger.info(`Server start on ${HOST ? `${HOST}:${PORT}` : PORT}!`);
    };

    const server = HOST
      ? this._app.listen(PORT, HOST, onListening)
      : this._app.listen(PORT, onListening);

    this._server = server;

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

    process.on("SIGTERM", () => this.shutdown("SIGTERM", 0));
    process.on("SIGINT", () => this.shutdown("SIGINT", 0));
    process.on("SIGBREAK", () => this.shutdown("SIGBREAK", 0));

    // Nodemon restart handling (development)
    process.once("SIGUSR2", async () => {
      if (this._shutdownHooks.length > 0) {
        await Promise.allSettled(
          this._shutdownHooks.map((hook) => Promise.resolve().then(() => hook()))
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

    return server;
  }
}

module.exports = AppServer;