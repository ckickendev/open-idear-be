// =============================================================================
//  AI AGENT — PUBLISHER READINESS REPORT
//  ai/agent/publisher.agent.ts
//
//  Design Decisions:
//  - Performs the final publish-readiness verification checks on metadata & content.
//  - Encapsulated output validation using Zod.
// =============================================================================

import { BaseAgent } from "./base.agent";
import { z } from "zod";

export const PublisherAgentOutputSchema = z.object({
  isReady: z.boolean(),
  missingFields: z.array(z.string()),
  excerpt: z.string(),
  coverAltText: z.string().optional(),
  warnings: z.array(z.string()),
});

export type PublisherAgentOutput = z.infer<typeof PublisherAgentOutputSchema>;

export interface PublisherAgentInput {
  readonly postId: string;
  readonly draft: string;
  readonly seoData: Record<string, any>;
  readonly coverImage?: string;
}

/**
 * @deprecated Legacy PublisherAgent scaffold whose prompt file `publisher.v1.md` was never
 * implemented. Zero production routes or workflows invoke this class.
 * Use `PublisherOrchestrator` (`ai/publisher/publisherOrchestrator.ts`) or `PublishingEngine`
 * (`ai/workflow/publishingEngine.ts`) instead. Kept exported for backward compatibility only.
 */
export class PublisherAgent extends BaseAgent<PublisherAgentInput, PublisherAgentOutput> {
  readonly name = "PublisherAgent";
  protected readonly promptName = "publisher";
  protected override readonly responseFormat = "json";
  protected override readonly defaultModel = "quality";
  protected override readonly schema = PublisherAgentOutputSchema;

  override async execute(
    input: PublisherAgentInput,
    options: Parameters<BaseAgent<PublisherAgentInput, PublisherAgentOutput>["execute"]>[1] = {}
  ) {
    console.warn(
      "[PublisherAgent] @deprecated: PublisherAgent is superseded by PublisherOrchestrator and PublishingEngine; its 'publisher' template is retired."
    );
    return super.execute(input, options);
  }

  protected override async validate(data: PublisherAgentOutput): Promise<boolean> {
    return typeof data.isReady === "boolean" && Array.isArray(data.missingFields) && typeof data.excerpt === "string";
  }
}

/** @deprecated Superseded by `PublisherOrchestrator` and `publishingEngine`. */
export const publisherAgent = new PublisherAgent();
