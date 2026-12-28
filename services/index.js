const userService = require("./user.services");
const authService = require("./auth.services");
const categorieService = require("./category.services");
const commentService = require("./comment.services");
const likeService = require("./like.services");
const postService = require("./post.services");
const mediaService = require("./media.services");
const subService = require("./sub.services");
const seriesService = require("./series.services");
const tagService = require("./tag.services");
const notificationService = require("./notification.services");
const postReviewService = require("./postReview.services");
const courseService = require("./course.services");
const topicService = require("./topic.services");
const cartService = require("./cart.services");
const paymentService = require("./payment.services");
const enrollmentService = require("./enrollment.services");
const uploadService = require("./upload.services");
const mediaAssetService = require("./mediaAsset.services");
const mediaFolderService = require("./mediaFolder.services");
const aiQueueService = require("./aiQueue.services");
const aiAnalysisService = require("./aiAnalysis.services");
const aiWorker = require("./aiWorker");
const distributedLockService = require("./distributedLock.services");
const aiSuggestionService = require("./aiSuggestion.services");
const unifiedSearchService = require("./unifiedSearch.services");
const aiSemanticSearchService = require("./aiSemanticSearch.services");
const externalMediaCacheService = require("./externalMediaCache.services");
const ocrService = require("./ocr.services");
const duplicateDetectionService = require("./duplicateDetection.services");
const courseCategoryService = require("./courseCategory.services");
const enhancementPipeline = require("./aiContentEnhancement/pipeline/ImageEnhancementPipeline");
const courseIntelligenceService = require("./courseIntelligence.services");
const aiJobService = require("./aiJob.services");
const knowledgeCheckService = require("./knowledgeCheck.services");
const tutorService = require("./tutor.services");
const masteryService = require("./mastery.services");

const { articleVersionService } = require("./articleVersion.services");
const bunnyStreamService = require("./bunnyStream.services");
const shopCategoryService = require("./shopCategory.services");
const shopProductService = require("./shopProduct.services");
const shopOrderService = require("./shopOrder.services");
const shopAnalyticsService = require("./shopAnalytics.services");
const globalSearchService = require("./globalSearch.services");
const connectorKeyService = require("./connectorKey.services");
const connectorArticleService = require("./connectorArticle.services");
const writingStyleService = require("./writingStyle.services");

module.exports = {
  userService,
  authService,
  categorieService,
  commentService,
  likeService,
  postService,
  mediaService,
  subService,
  seriesService,
  tagService,
  notificationService,
  postReviewService,
  courseService,
  topicService,
  cartService,
  paymentService,
  enrollmentService,
  uploadService,
  mediaAssetService,
  mediaFolderService,
  aiQueueService,
  aiAnalysisService,
  aiWorker,
  distributedLockService,
  aiSuggestionService,
  unifiedSearchService,
  aiSemanticSearchService,
  externalMediaCacheService,
  ocrService,
  duplicateDetectionService,
  courseCategoryService,
  enhancementPipeline,
  courseIntelligenceService,
  aiJobService,
  knowledgeCheckService,
  tutorService,
  masteryService,
  articleVersionService,
  bunnyStreamService,
  shopCategoryService,
  shopProductService,
  shopOrderService,
  shopAnalyticsService,
  globalSearchService,
  connectorKeyService,
  connectorArticleService,
  writingStyleService,
};
