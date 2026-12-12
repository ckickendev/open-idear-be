// =============================================================================
//  CANONICAL OUTLINE AGENT (Sprint 3 WP5.1B)
//  ai/agent/outline.agent.ts
//
//  Canonical outline-generation boundary for the OpenIdear AI Content Engine.
//  - Accepts CanonicalOutlineInput (preserving ContentBrief.targetAudience: string[])
//    and CanonicalExecutionContext (verified userId, explicit BrandVoice, locale,
//    requestId, articleId, AbortSignal).
//  - Delegates to OutlineGeneratorService (ExecutionFacade + PromptRegistry +
//    BrandVoice + WP3.2/3.3/3.4 governance).
//  - Preserves all structured ContentOutline fields: title, introduction,
//    sections (id, heading, purpose, keyPoints), conclusion, and faq.
// =============================================================================

import {
  OutlineGeneratorService,
  outlineGeneratorService,
} from "../content-studio/outline-generator";
import type { ContentOutline } from "../content-studio/schemas";
import {
  CanonicalOutlineInputSchema,
  createExecutionContext,
  type CanonicalOutlineInput,
  type CanonicalExecutionContext,
} from "./canonical";
import type { AgentOptions, AgentResult } from "./types";
import {
  CONTENT_STUDIO_OUTLINE_PROMPT_NAME,
  CONTENT_STUDIO_OUTLINE_PROMPT_ACTIVE_VERSION,
} from "../content-studio/prompts";

export class OutlineAgent {
  public readonly name = "OutlineAgent";
  private readonly generator: OutlineGeneratorService;

  constructor(generator?: OutlineGeneratorService) {
    this.generator = generator ?? outlineGeneratorService;
  }

  /**
   * Generates a validated canonical ContentOutline from an idea and ContentBrief.
   * Never fabricates mock outlines on failure and never mutates instance state.
   */
  public async execute(
    input: CanonicalOutlineInput,
    optionsOrContext: AgentOptions | CanonicalExecutionContext = {}
  ): Promise<AgentResult<ContentOutline>> {
    const startTime = Date.now();
    const parseResult = CanonicalOutlineInputSchema.safeParse(input);
    if (!parseResult.success) {
      const issue = parseResult.error.issues[0];
      const pathLabel = issue?.path?.length ? issue.path.join(".") : "input";
      const validationErr = new Error(
        `Invalid outline input (${pathLabel}): ${issue?.message || "schema validation failed"}`
      ) as Error & { status: number; code: string };
      validationErr.status = 400;
      validationErr.code = "VALIDATION_ERROR";
      throw validationErr;
    }

    const validated = parseResult.data;

    // Normalize either CanonicalExecutionContext or legacy AgentOptions into a frozen per-call context
    const isCanonicalCtx =
      "requestId" in optionsOrContext &&
      "locale" in optionsOrContext &&
      !("context" in optionsOrContext);

    const execCtx: CanonicalExecutionContext = isCanonicalCtx
      ? (optionsOrContext as CanonicalExecutionContext)
      : createExecutionContext({
          verifiedUserId: (optionsOrContext as AgentOptions).userId || ((optionsOrContext as AgentOptions).context as any)?.userId,
          articleId: (optionsOrContext as AgentOptions).articleId || ((optionsOrContext as AgentOptions).context as any)?.articleId,
          locale: validated.language || ((optionsOrContext as AgentOptions).context as any)?.language,
          requestId: (optionsOrContext as AgentOptions).requestId || ((optionsOrContext as AgentOptions).context as any)?.requestId,
          featureId: (optionsOrContext as AgentOptions).featureId || "content_studio_outline",
          workflowId: (optionsOrContext as AgentOptions).workflowId,
          brandVoice: (optionsOrContext as AgentOptions).brandVoice,
          brandVoiceId: (optionsOrContext as AgentOptions).brandVoiceId,
          signal: (optionsOrContext as AgentOptions).signal,
        });

    const outline = await this.generator.generateOutline(
      {
        idea: validated.idea,
        contentBrief: validated.contentBrief,
        language: validated.language || execCtx.locale,
      },
      {
        ...(execCtx.userId !== undefined && { userId: execCtx.userId }),
        ...(execCtx.signal !== undefined && { signal: execCtx.signal }),
        ...(execCtx.brandVoice !== undefined && { brandVoice: execCtx.brandVoice }),
        ...(execCtx.brandVoiceId !== undefined && { brandVoiceId: execCtx.brandVoiceId }),
      }
    );

    return {
      success: true,
      data: outline,
      executionTimeMs: Date.now() - startTime,
      estimatedCost: 0,
      promptName: CONTENT_STUDIO_OUTLINE_PROMPT_NAME,
      promptVersion: CONTENT_STUDIO_OUTLINE_PROMPT_ACTIVE_VERSION,
      requestId: execCtx.requestId,
    };
  }
}

export const outlineAgent = new OutlineAgent();
