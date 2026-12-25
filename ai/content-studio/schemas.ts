// =============================================================================
//  AI CONTENT STUDIO — SCHEMAS & TYPES
//  ai/content-studio/schemas.ts
// =============================================================================

import { z } from "zod";

export const ContentGoalEnum = z.enum([
  "seo",
  "educational",
  "thought_leadership",
  "product",
  "news",
]);
export type ContentGoal = z.infer<typeof ContentGoalEnum>;

export const ContentTypeEnum = z.enum([
  "guide",
  "comparison",
  "tutorial",
  "explainer",
  "listicle",
  "case_study",
  "news",
]);
export type ContentType = z.infer<typeof ContentTypeEnum>;

export const ContentDifficultyEnum = z.enum([
  "beginner",
  "intermediate",
  "advanced",
]);
export type ContentDifficulty = z.infer<typeof ContentDifficultyEnum>;

export const SearchIntentEnum = z.enum([
  "informational",
  "commercial",
  "transactional",
  "navigational",
]);
export type SearchIntent = z.infer<typeof SearchIntentEnum>;

export const ContentRelationshipEnum = z.enum([
  "new_topic",
  "supports_existing",
  "comparison",
  "follow_up",
  "content_gap",
]);
export type ContentRelationship = z.infer<typeof ContentRelationshipEnum>;

export const ContentRoleEnum = z.enum(["pillar", "supporting"]);
export type ContentRole = z.infer<typeof ContentRoleEnum>;

export const DuplicateRiskSchema = z.object({
  isDuplicateRisk: z.boolean().default(false),
  similarityScore: z.number().min(0).max(100).default(0),
  matchedArticleTitle: z.string().optional(),
  matchedArticleSlug: z.string().optional(),
  mitigationNote: z.string().optional(),
});
export type DuplicateRisk = z.infer<typeof DuplicateRiskSchema>;

export const InternalLinkDetailSchema = z.object({
  direction: z.enum(["inbound", "outbound", "bidirectional"]).default("inbound"),
  articleTitle: z.string(),
  articleSlug: z.string(),
  recommendedAnchorText: z.string(),
  strategicReason: z.string(),
});
export type InternalLinkDetail = z.infer<typeof InternalLinkDetailSchema>;

export const ClusterArticleNodeSchema = z.object({
  id: z.string(),
  title: z.string(),
  slug: z.string(),
  role: ContentRoleEnum.default("supporting"),
  status: z.enum(["published", "draft", "gap", "planned"]).default("published"),
  recommendedNext: z.boolean().optional().default(false),
});
export type ClusterArticleNode = z.infer<typeof ClusterArticleNodeSchema>;

export const ContentClusterSubtopicSchema = z.object({
  name: z.string(),
  articles: z.array(ClusterArticleNodeSchema).default([]),
  coverageScore: z.number().min(0).max(100).default(0),
  nextLogicalArticle: z.string().optional(),
  nextLogicalReason: z.string().optional(),
});
export type ContentClusterSubtopic = z.infer<typeof ContentClusterSubtopicSchema>;

export const HierarchicalClusterSchema = z.object({
  pillarDomain: z.string(),
  subtopics: z.array(ContentClusterSubtopicSchema).default([]),
});
export type HierarchicalCluster = z.infer<typeof HierarchicalClusterSchema>;

export const TopicCoverageSchema = z.object({
  overallScore: z.number().min(0).max(100).default(0),
  publishedCount: z.number().default(0),
  draftCount: z.number().default(0),
  gapCount: z.number().default(0),
  clusterHealth: z.string().default("Growing"),
});
export type TopicCoverage = z.infer<typeof TopicCoverageSchema>;

export const NextLogicalRecommendationSchema = z.object({
  articleTitle: z.string(),
  clusterName: z.string(),
  contentRole: ContentRoleEnum.default("supporting"),
  rationale: z.string(),
});
export type NextLogicalRecommendation = z.infer<typeof NextLogicalRecommendationSchema>;

export const ContentClusterSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  existingArticles: z.array(z.string()).default([]),
  gapRecommendations: z.array(z.string()).default([]),
});
export type ContentCluster = z.infer<typeof ContentClusterSchema>;

export const InternalLinkOpportunitySchema = z.object({
  sourceTitle: z.string(),
  sourceSlug: z.string(),
  recommendedAngle: z.string(),
});
export type InternalLinkOpportunity = z.infer<typeof InternalLinkOpportunitySchema>;

export const ContentIntelligenceSchema = z.object({
  existingCount: z.number().default(0),
  summary: z.string(),
  coveredTopics: z.array(z.string()).default([]),
  recommendedGaps: z.array(z.string()).default([]),
  clusters: z.array(ContentClusterSchema).optional().default([]),
  hierarchicalClusters: z.array(HierarchicalClusterSchema).optional().default([]),
  topicCoverage: TopicCoverageSchema.optional(),
  nextLogicalRecommendation: NextLogicalRecommendationSchema.optional(),
  internalLinkOpportunities: z.array(InternalLinkOpportunitySchema).optional().default([]),
  duplicateWarnings: z.array(z.string()).optional().default([]),
});
export type ContentIntelligence = z.infer<typeof ContentIntelligenceSchema>;

export const ContentIdeaSchema = z.object({
  id: z.string(),
  title: z.string(),
  hook: z.string(),
  contentType: ContentTypeEnum,
  category: z.string(),
  targetAudience: z.string(),
  difficulty: ContentDifficultyEnum,
  searchIntent: SearchIntentEnum,
  keywords: z.array(z.string()).default([]),
  contentRelationship: ContentRelationshipEnum.optional().default("new_topic"),
  contentRole: ContentRoleEnum.optional().default("supporting"),
  isNextLogicalArticle: z.boolean().optional(),
  nextLogicalReason: z.string().optional(),
  duplicateRisk: DuplicateRiskSchema.optional(),
  relatedArticleTitle: z.string().optional(),
  relatedArticleSlug: z.string().optional(),
  internalLinkOpportunity: z.string().optional(),
  internalLinkingSuggestions: z.array(InternalLinkDetailSchema).optional().default([]),
});
export type ContentIdea = z.infer<typeof ContentIdeaSchema>;

export const GenerateIdeasInputSchema = z.object({
  topic: z.string().min(1),
  contentGoal: ContentGoalEnum.default("seo"),
  numberOfIdeas: z.number().min(1).max(20).default(10),
  existingCategories: z.array(z.string()).optional(),
  language: z.enum(["en", "vi"]).optional().default("en"),
});
export type GenerateIdeasInput = z.infer<typeof GenerateIdeasInputSchema>;

export const CONTENT_BRIEF_LIMITS = {
  MIN_TARGET_AUDIENCES: 1,
  MAX_TARGET_AUDIENCES: 20,
  MAX_AUDIENCE_ENTRY_LENGTH: 200,
  MAX_TONE_LENGTH: 200,
  MAX_LENGTH_SPEC_LENGTH: 200,
  MAX_CATEGORY_LENGTH: 200,
  MAX_OBJECTIVE_LENGTH: 500,
  MAX_ANGLE_FIELD_LENGTH: 500,
  MAX_AUTHOR_INPUT_LENGTH: 4000,
} as const;

/** How the article is built. The structure for each one is in content-studio-outline.v1.md. */
export const ARTICLE_FORMATS = [
  "Buying guide",
  "Comparison",
  "Tutorial",
  "Myth-busting",
  "Story",
  "Explainer",
  "Top list",
  "News",
] as const;
export type ArticleFormat = (typeof ARTICLE_FORMATS)[number];

const DEFAULT_FORMAT_BY_CONTENT_TYPE: Record<ContentType, ArticleFormat> = {
  guide: "Explainer",
  comparison: "Comparison",
  tutorial: "Tutorial",
  explainer: "Explainer",
  listicle: "Top list",
  case_study: "Story",
  news: "News",
};

export function resolveArticleFormat(format: unknown, contentType?: string): ArticleFormat {
  return (
    ARTICLE_FORMATS.find((f) => f === format) ??
    DEFAULT_FORMAT_BY_CONTENT_TYPE[contentType as ContentType] ??
    "Explainer"
  );
}

const AuthorInputSchema = z
  .string()
  .trim()
  .max(CONTENT_BRIEF_LIMITS.MAX_AUTHOR_INPUT_LENGTH)
  .optional();

const AngleFieldSchema = z
  .string()
  .trim()
  .max(CONTENT_BRIEF_LIMITS.MAX_ANGLE_FIELD_LENGTH)
  .optional()
  .default("");

export const ContentAngleSchema = z.object({
  reader: AngleFieldSchema,
  question: AngleFieldSchema,
  opinion: AngleFieldSchema,
  surprise: AngleFieldSchema,
});
export type ContentAngle = z.infer<typeof ContentAngleSchema>;

/** Cleans an AI-written angle, which may have missing, empty or overlong fields. */
export function normalizeAngle(raw: unknown): ContentAngle {
  const source = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const field = (key: string) =>
    typeof source[key] === "string"
      ? (source[key] as string).trim().slice(0, CONTENT_BRIEF_LIMITS.MAX_ANGLE_FIELD_LENGTH).trim()
      : "";
  return {
    reader: field("reader"),
    question: field("question"),
    opinion: field("opinion"),
    surprise: field("surprise"),
  };
}

/** Keeps only lines that leave the facts to the author. */
export function normalizeInputStarters(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((line): line is string => typeof line === "string" && /_{2,}/.test(line))
    .map((line) => line.replace(/\s+/g, " ").replace(/_{2,}/g, "___").trim().slice(0, 240))
    .slice(0, 7);
}

/** Describes the angle to the outline and writer prompts. Empty when nothing is filled in. */
export function formatAngle(angle?: Partial<ContentAngle>): string {
  if (!angle) return "";
  return [
    angle.reader && `- Written for: ${angle.reader}`,
    angle.question && `- Their question: ${angle.question}`,
    angle.opinion && `- Our opinion: ${angle.opinion}`,
    angle.surprise && `- What will surprise them: ${angle.surprise}`,
  ]
    .filter(Boolean)
    .join("\n");
}

export const ContentBriefSchema = z.object({
  targetAudience: z
    .array(
      z
        .string()
        .trim()
        .min(1, "targetAudience entry must be a non-empty string")
        .max(
          CONTENT_BRIEF_LIMITS.MAX_AUDIENCE_ENTRY_LENGTH,
          `targetAudience entry exceeds ${CONTENT_BRIEF_LIMITS.MAX_AUDIENCE_ENTRY_LENGTH} characters`
        )
    )
    .min(
      CONTENT_BRIEF_LIMITS.MIN_TARGET_AUDIENCES,
      "targetAudience must contain at least 1 item"
    )
    .max(
      CONTENT_BRIEF_LIMITS.MAX_TARGET_AUDIENCES,
      `targetAudience exceeds maximum of ${CONTENT_BRIEF_LIMITS.MAX_TARGET_AUDIENCES} items`
    ),
  tone: z.string().trim().min(1).max(CONTENT_BRIEF_LIMITS.MAX_TONE_LENGTH),
  length: z.string().trim().min(1).max(CONTENT_BRIEF_LIMITS.MAX_LENGTH_SPEC_LENGTH),
  category: z.string().trim().min(1).max(CONTENT_BRIEF_LIMITS.MAX_CATEGORY_LENGTH),
  objective: z.string().trim().min(1).max(CONTENT_BRIEF_LIMITS.MAX_OBJECTIVE_LENGTH),
  format: z.enum(ARTICLE_FORMATS).optional(),
  angle: ContentAngleSchema.optional(),
  /** The author's own experience, results, prices or opinion. Never written by the AI. */
  authorInput: AuthorInputSchema,
  /** Lines with blanks (___) for the author to complete. Only returned, never used by the AI. */
  inputStarters: z.array(z.string()).optional(),
});
export type ContentBrief = z.infer<typeof ContentBriefSchema>;

export const GenerateBriefInputSchema = z.object({
  idea: ContentIdeaSchema,
  existingCategories: z.array(z.string()).optional(),
  authorInput: AuthorInputSchema,
  language: z.enum(["en", "vi"]).optional().default("en"),
});
export type GenerateBriefInput = z.infer<typeof GenerateBriefInputSchema>;

/** A picture planned for a section. The writer draws diagrams; the author approves the others in the editor. */
export const SectionVisualSchema = z.object({
  type: z.enum(["diagram", "screenshot", "photo"]),
  query: z.string().trim().max(80).optional().catch(undefined),
  description: z.string().trim().min(1).max(400),
});
export type SectionVisual = z.infer<typeof SectionVisualSchema>;

export const OutlineSectionSchema = z.object({
  id: z.string(),
  heading: z.string(),
  purpose: z.string(),
  keyPoints: z.array(z.string()),
  visual: SectionVisualSchema.optional().catch(undefined),
});
export type OutlineSection = z.infer<typeof OutlineSectionSchema>;

export const OutlineFaqItemSchema = z.object({
  question: z.string(),
  answerDirection: z.string(),
});
export type OutlineFaqItem = z.infer<typeof OutlineFaqItemSchema>;

export const ContentOutlineSchema = z.object({
  title: z.string(),
  introduction: z.string(),
  sections: z.array(OutlineSectionSchema),
  conclusion: z.string(),
  faq: z.array(OutlineFaqItemSchema).optional().default([]),
  /** Suggestions for the author to choose from. Not sent to the writer. */
  titleOptions: z.array(z.string()).optional(),
  openingOptions: z.array(z.string()).optional(),
  /** Short description for search results: complete sentences, 160 characters at most */
  seoDescription: z.string().optional(),
  /** English keywords the author's cover search starts with */
  coverQuery: z.string().optional(),
  /** The opening the author chose or wrote. The article starts with it. */
  opening: z.string().max(2000).optional(),
});
export type ContentOutline = z.infer<typeof ContentOutlineSchema>;

export const OutlineGeneratorInputSchema = z.object({
  idea: ContentIdeaSchema,
  contentBrief: ContentBriefSchema,
  language: z.enum(["en", "vi"]).optional().default("en"),
});
export type OutlineGeneratorInput = z.infer<typeof OutlineGeneratorInputSchema>;
