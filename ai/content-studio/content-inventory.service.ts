// =============================================================================
//  AI CONTENT STUDIO — CONTENT INVENTORY SERVICE
//  ai/content-studio/content-inventory.service.ts
//
//  Design Decisions:
//  - Inspects OpenIdear's existing published content inventory.
//  - Detects duplicate risks and computes content intelligence.
//  - Synthesizes topic clusters, coverage metrics, and gap recommendations.
// =============================================================================

const { Post } = require("../../models");
import type {
  ContentIntelligence,
  ContentCluster,
  InternalLinkOpportunity,
  HierarchicalCluster,
  TopicCoverage,
  DuplicateRisk,
} from "./schemas";

export interface ArticleInventorySummary {
  id: string;
  title: string;
  slug: string;
  description?: string;
  category?: string;
  tags?: string[];
}

export interface InventoryInspectOptions {
  userId?: string;
  limit?: number;
  page?: number;
}

export interface InventoryInspectionResult {
  topic: string;
  matchedArticles: ArticleInventorySummary[];
  allInventoryCount: number;
  allCategories: string[];
  intelligence: ContentIntelligence;
}

export const DEFAULT_INVENTORY_LIMIT = 100;
export const MAX_INVENTORY_LIMIT = 200;

export class InventoryQueryError extends Error {
  readonly code = "INVENTORY_DB_ERROR";
  override readonly cause?: unknown;

  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = "InventoryQueryError";
    if (cause !== undefined) {
      this.cause = cause;
    }
  }
}

export class ContentInventoryService {
  /**
   * Inspects MongoDB for real published, non-deleted articles related to a given topic.
   * Never fabricates mock articles when zero rows match; throws InventoryQueryError on DB failures.
   */
  async inspectInventory(
    topic: string,
    options: InventoryInspectOptions = {}
  ): Promise<InventoryInspectionResult> {
    const cleanTopic = (topic || "").trim();
    const topicTokens = this.tokenize(cleanTopic);

    const rawLimit = options.limit ?? DEFAULT_INVENTORY_LIMIT;
    const safeLimit = Math.min(
      Math.max(Math.floor(Number.isFinite(rawLimit) ? rawLimit : DEFAULT_INVENTORY_LIMIT), 1),
      MAX_INVENTORY_LIMIT
    );
    const rawPage = options.page ?? 1;
    const safePage = Math.max(Math.floor(Number.isFinite(rawPage) ? rawPage : 1), 1);
    const skip = (safePage - 1) * safeLimit;

    let allPosts: any[];
    try {
      allPosts = await Post.find({
        published: true,
        del_flag: 0,
      })
        .select("_id title slug description category tags createdAt")
        .populate("category", "name slug")
        .populate("tags", "name slug")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(safeLimit)
        .lean()
        .exec();
    } catch (err: any) {
      throw new InventoryQueryError(
        `Failed to query published content inventory: ${err?.message || "Database error"}`,
        err
      );
    }

    let draftCount = 0;
    if (options.userId && typeof Post.countDocuments === "function") {
      try {
        draftCount = await Post.countDocuments({
          author: options.userId,
          published: false,
          del_flag: 0,
        });
      } catch (err: any) {
        throw new InventoryQueryError(
          `Failed to count author drafts: ${err?.message || "Database error"}`,
          err
        );
      }
    }

    const allSummaries: ArticleInventorySummary[] = (allPosts || []).map((p) => {
      const categoryName =
        p.category && typeof p.category === "object"
          ? p.category.name || p.category.title || ""
          : typeof p.category === "string"
          ? p.category
          : "";

      const tagNames = Array.isArray(p.tags)
        ? p.tags
            .map((t: any) =>
              typeof t === "string" ? t : t?.name || t?.slug || ""
            )
            .filter(Boolean)
        : [];

      return {
        id: p._id?.toString() || "",
        title: p.title || "",
        slug: p.slug || "",
        description: p.description || "",
        category: categoryName,
        tags: tagNames,
      };
    });

    const categorySet = new Set<string>();
    for (const art of allSummaries) {
      if (art.category) categorySet.add(art.category);
    }
    const allCategories = Array.from(categorySet);

    // Filter matching articles by token overlap across title, description, category, and populated tags
    const matchedArticles: ArticleInventorySummary[] =
      topicTokens.length === 0
        ? []
        : allSummaries.filter((art) => {
            const artTokens = this.tokenize(
              `${art.title} ${art.description || ""} ${art.category || ""} ${(art.tags || []).join(" ")}`
            );
            return topicTokens.some((t) => artTokens.includes(t));
          });

    const intelligence = this.synthesizeIntelligence(
      cleanTopic,
      matchedArticles,
      draftCount
    );

    return {
      topic: cleanTopic,
      matchedArticles,
      allInventoryCount: allSummaries.length,
      allCategories,
      intelligence,
    };
  }

  /**
   * Synthesizes ContentIntelligence strictly from real matched DB records.
   * Returns a valid empty intelligence payload when zero articles match.
   */
  private synthesizeIntelligence(
    topic: string,
    matchedArticles: ArticleInventorySummary[],
    draftCount: number = 0
  ): ContentIntelligence {
    const publishedCount = matchedArticles.length;
    const coveredTopics = matchedArticles.map((a) => a.title).slice(0, 10);

    const internalLinkOpportunities: InternalLinkOpportunity[] = matchedArticles
      .slice(0, 5)
      .map((a) => ({
        sourceTitle: a.title,
        sourceSlug: a.slug,
        recommendedAngle: `Contextual deep dive linking back to ${a.title}`,
      }));

    if (publishedCount === 0) {
      return {
        existingCount: 0,
        summary: topic
          ? `No published articles found matching "${topic}" in OpenIdear's content inventory.`
          : "No published articles found in OpenIdear's content inventory.",
        coveredTopics: [],
        recommendedGaps: [],
        clusters: [],
        hierarchicalClusters: [],
        topicCoverage: {
          overallScore: 0,
          publishedCount: 0,
          draftCount,
          gapCount: 0,
          clusterHealth: "Nascent",
        },
        nextLogicalRecommendation: undefined,
        internalLinkOpportunities: [],
        duplicateWarnings: [],
      };
    }

    // Group real published articles by category into factual clusters
    const byCategory = new Map<string, ArticleInventorySummary[]>();
    for (const art of matchedArticles) {
      const key = art.category || "General";
      const list = byCategory.get(key) || [];
      list.push(art);
      byCategory.set(key, list);
    }

    const clusters: ContentCluster[] = [];
    const subtopics = [];

    for (const [catName, articles] of byCategory.entries()) {
      clusters.push({
        name: catName,
        description: `Published articles categorized under ${catName} matching "${topic}"`,
        existingArticles: articles.map((a) => a.title),
        gapRecommendations: [],
      });

      subtopics.push({
        name: catName,
        articles: articles.map((a, idx) => ({
          id: a.id,
          title: a.title,
          slug: a.slug,
          role: (idx === 0 ? "pillar" : "supporting") as "pillar" | "supporting",
          status: "published" as const,
          recommendedNext: false,
        })),
        coverageScore: Math.min(100, articles.length * 25),
      });
    }

    const hierarchicalClusters: HierarchicalCluster[] = [
      {
        pillarDomain: topic || "Content Inventory",
        subtopics,
      },
    ];

    const overallScore = Math.min(100, publishedCount * 20);
    const topicCoverage: TopicCoverage = {
      overallScore,
      publishedCount,
      draftCount,
      gapCount: 0,
      clusterHealth:
        overallScore >= 70 ? "Thriving" : overallScore >= 40 ? "Growing" : "Nascent",
    };

    return {
      existingCount: publishedCount,
      summary: `Found ${publishedCount} published article(s) matching "${topic}" in OpenIdear's content inventory.`,
      coveredTopics,
      recommendedGaps: [],
      clusters,
      hierarchicalClusters,
      topicCoverage,
      nextLogicalRecommendation: undefined,
      internalLinkOpportunities,
      duplicateWarnings: [],
    };
  }

  /**
   * Evaluates title similarity against existing articles to prevent duplicate content.
   */
  checkDuplicateRisk(
    proposedTitle: string,
    existingArticles: ArticleInventorySummary[]
  ): DuplicateRisk {
    const cleanProposed = (proposedTitle || "").trim();
    if (!cleanProposed || !existingArticles || existingArticles.length === 0) {
      return {
        isDuplicateRisk: false,
        similarityScore: 0,
      };
    }

    const proposedTokens = new Set(this.tokenize(cleanProposed));
    let highestSim = 0;
    let matchedArticle: ArticleInventorySummary | null = null;

    for (const art of existingArticles) {
      const artTokens = new Set(this.tokenize(art.title));
      const intersection = [...proposedTokens].filter((t) => artTokens.has(t));
      const union = new Set([...proposedTokens, ...artTokens]);

      const jaccard = union.size > 0 ? (intersection.length / union.size) * 100 : 0;
      if (jaccard > highestSim) {
        highestSim = jaccard;
        matchedArticle = art;
      }
    }

    const roundedScore = Math.round(highestSim);
    const isRisk = roundedScore >= 65;

    return {
      isDuplicateRisk: isRisk,
      similarityScore: roundedScore,
      matchedArticleTitle: matchedArticle?.title,
      matchedArticleSlug: matchedArticle?.slug,
      mitigationNote: isRisk
        ? `High similarity with existing article "${matchedArticle?.title}". Differentiate by focusing on a distinct angle, audience skill level, or content format.`
        : undefined,
    };
  }

  private tokenize(text: string): string[] {
    return (text || "")
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length > 2);
  }
}

export const contentInventoryService = new ContentInventoryService();
