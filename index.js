require("ts-node/register");
const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, ".env") });
const { formatSafeError } = require("./utils/sanitizeError");
const { resolveInstanceConfig } = require("./config/instanceConfig");
const { ConsoleLogger } = require("./core");

let activeAppInstance = null;

// Process-level exception & rejection handlers safe for supervised production operation
process.on("unhandledRejection", (reason) => {
  const detail = formatSafeError(reason, true);
  console.error(`[${new Date().toISOString()}] [ERROR] Unhandled Promise Rejection: ${detail}`);
});

process.on("uncaughtException", (error) => {
  const detail = formatSafeError(error, true);
  console.error(`[${new Date().toISOString()}] [FATAL] Uncaught Exception: ${detail}`);

  const fatalTimer = setTimeout(() => {
    process.exit(1);
  }, 3000);
  if (fatalTimer.unref) fatalTimer.unref();

  if (activeAppInstance && typeof activeAppInstance.shutdown === "function") {
    activeAppInstance.shutdown("uncaughtException", 1).catch(() => process.exit(1));
  } else {
    process.exit(1);
  }
});

// Fail-fast environment variable validation BEFORE instantiating providers/controllers
const isProduction = process.env.NODE_ENV === "production";
const coreRequiredEnvVars = ["MONGO_URL", "CORS_ALLOW_ORIGINS", "SECRET_KEY"];
const prodAdditionalRequiredEnvVars = [
  "JWT_EXPIRED",
  "JWT_REFRESH_EXPIRED",
  "ROOT_FRONTEND",
  "BACKEND_URL",
];

const requiredEnvVars = isProduction
  ? [...coreRequiredEnvVars, ...prodAdditionalRequiredEnvVars]
  : coreRequiredEnvVars;

const missingEnv = requiredEnvVars.filter((v) => !process.env[v] || !String(process.env[v]).trim());
if (missingEnv.length > 0) {
  console.error(
    `[${new Date().toISOString()}] [CRITICAL] Missing required environment variables: ${missingEnv.join(", ")}`
  );
  if (isProduction) {
    process.exit(1);
  }
}

let instanceConfig;
try {
  instanceConfig = resolveInstanceConfig(process.env);
} catch (cfgErr) {
  console.error(
    `[${new Date().toISOString()}] [CRITICAL] Invalid dual-backend instance configuration: ${cfgErr.message}`
  );
  process.exit(1);
}

ConsoleLogger.info(
  `[Bootstrap] Instance role: ${instanceConfig.role} | Background workers: ${instanceConfig.enableBackgroundWorkers ? "ENABLED" : "DISABLED"} | NODE_ENV: ${instanceConfig.nodeEnv}`
);

if (isProduction) {
  const optionalFeatureGroups = [
    { name: "Google Gemini AI", vars: ["GEMINI_API_KEY"] },
    { name: "Cloudinary Media", vars: ["CLOUDINARY_CLOUD_NAME", "CLOUDINARY_API_KEY", "CLOUDINARY_API_SECRET"] },
    { name: "Bunny Stream", vars: ["BUNNY_STREAM_LIBRARY_ID", "BUNNY_STREAM_API_KEY", "BUNNY_STREAM_TOKEN_KEY", "BUNNY_STREAM_WEBHOOK_SECRET"] },
    { name: "PayOS Gateway", vars: ["PAYOS_CLIENT_ID", "PAYOS_API_KEY", "PAYOS_CHECKSUM_KEY"] },
    { name: "SMTP Mailer", vars: ["ADMIN_EMAIL_ADDRESS", "PASSWORD"] },
  ];
  for (const group of optionalFeatureGroups) {
    const missingFeatureVars = group.vars.filter((v) => !process.env[v] || !String(process.env[v]).trim());
    if (missingFeatureVars.length > 0) {
      console.warn(
        `[${new Date().toISOString()}] [WARN] ${group.name} partially/not configured (missing: ${missingFeatureVars.join(", ")})`
      );
    }
  }
}

<<<<<<< HEAD
// Single canonical AI provider bootstrap (idempotent, zero duplicate registration)
const { providerRegistry, registerDefaultProvidersFromEnv } = require("./ai");
try {
  const aiBootstrap = registerDefaultProvidersFromEnv(providerRegistry);
  if (aiBootstrap.registered.length > 0) {
    console.log(
      `[AI] Registered providers: [${aiBootstrap.registered.join(", ")}]` +
        (aiBootstrap.sourceKey ? ` (env: ${aiBootstrap.sourceKey})` : "")
    );
  } else {
    console.error(
      "[AI CRITICAL] No AI providers registered at startup: GEMINI_API_KEY is missing or empty. " +
        "AI features (planner, writer, etc.) will fail until GEMINI_API_KEY is configured."
    );
  }
} catch (aiInitErr) {
  console.error(
    `[AI CRITICAL] Provider initialization failed at startup: ${formatSafeError(aiInitErr)}`
  );
=======
const { providerRegistry, GeminiProvider } = require("./ai");
const geminiApiKey = (process.env.GEMINI_API_KEY || "").trim();
if (geminiApiKey) {
  providerRegistry.register(new GeminiProvider(geminiApiKey));
>>>>>>> c1b57c2 (feat: implement dual-backend primary/backup architecture and production hardening)
}

const {
  UserController,
  CategoryController,
  CommentController,
  LikeController,
  PostController,
  MediaController,
  NotificationController,
  SubController,
  TagController,
  AuthController,
  CourseController,
  SeriesController,
  TopicController,
  CartController,
  PaymentController,
  EnrollmentController,
  SupportTicketController,
  ContributionController,
  MediaAssetController,
  AIController,
  AssetController,
  EditorController,
  PublishingController,
  GrowthController,
  CourseCategoryController,
  SmartPublishController,
  CourseIntelligenceController,
  MasteryController,
  AIUsageController,
  ArticleController,
  ReadingProgressController,
  CollectionController,
  HealthController,
  ShopCategoryController,
  ShopProductController,
  ShopOrderController,
  ShopAnalyticsController,
  SearchController,
} = require("./controllers/index.js");

const AppServer = require("./functions/appServer");

<<<<<<< HEAD
const app = new AppServer(
  [
    new HealthController(),
    new UserController(),
    new CategoryController(),
    new CommentController(),
    new LikeController(),
    new PostController(),
    new MediaController(),
    new NotificationController(),
    new SeriesController(),
    new SubController(),
    new TagController(),
    new AuthController(),
    new CourseController(),
    new TopicController(),
    new CartController(),
    new PaymentController(),
    new EnrollmentController(),
    new SupportTicketController(),
    new ContributionController(),
    new MediaAssetController(),
    new AIController(),
    new AssetController(),
    new EditorController(),
    new PublishingController(),
    new GrowthController(),
    new CourseCategoryController(),
    new SmartPublishController(),
    new CourseIntelligenceController(),
    new MasteryController(),
    new AIUsageController(),
    new ArticleController(),
    new ReadingProgressController(),
    new CollectionController(),
    new ShopCategoryController(),
    new ShopProductController(),
    new ShopOrderController(),
    new ShopAnalyticsController(),
    new SearchController(),
  ],
  instanceConfig
);
=======
const app = new AppServer([
  new HealthController(),
  new UserController(),
  new CategoryController(),
  new CommentController(),
  new LikeController(),
  new PostController(),
  new MediaController(),
  new NotificationController(),
  new SeriesController(),
  new SubController(),
  new TagController(),
  new AuthController(),
  new CourseController(),
  new TopicController(),
  new CartController(),
  new PaymentController(),
  new EnrollmentController(),
  new SupportTicketController(),
  new ContributionController(),
  new MediaAssetController(),
  new AIController(),
  new AssetController(),
  new EditorController(),
  new PublishingController(),
  new GrowthController(),
  new CourseCategoryController(),
  new SmartPublishController(),
  new CourseIntelligenceController(),
  new MasteryController(),
  new AIUsageController(),
  new ArticleController(),
  new ReadingProgressController(),
  new CollectionController(),
  new ShopCategoryController(),
  new ShopProductController(),
  new ShopOrderController(),
  new ShopAnalyticsController(),
  new SearchController(),
], instanceConfig);
>>>>>>> c1b57c2 (feat: implement dual-backend primary/backup architecture and production hardening)

activeAppInstance = app;

// Start background AI metadata generation worker daemon ONLY when explicitly enabled
const { aiWorker } = require("./services");
if (instanceConfig.enableBackgroundWorkers) {
  app.registerShutdownHook((timeoutMs) => aiWorker.stop(timeoutMs));
}

app.startListening();
<<<<<<< HEAD
=======

if (instanceConfig.enableBackgroundWorkers) {
  aiWorker.start();
} else {
  ConsoleLogger.info(
    `[Bootstrap] Background workers disabled (INSTANCE_ROLE=${instanceConfig.role}); serving API traffic only.`
  );
}

>>>>>>> c1b57c2 (feat: implement dual-backend primary/backup architecture and production hardening)

if (instanceConfig.enableBackgroundWorkers) {
  aiWorker.start();
} else {
  ConsoleLogger.info(
    `[Bootstrap] Background workers disabled (INSTANCE_ROLE=${instanceConfig.role}); serving API traffic only.`
  );
}
