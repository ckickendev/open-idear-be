// =============================================================================
//  AI CONTENT STUDIO — PLANNING EXECUTION
//  ai/content-studio/planning-execution.ts
//
//  Ideas, briefs and outlines decide how good an article is, so they use the
//  "quality" model. Its daily quota is separate and small (20 requests on
//  Google's free tier), so when it runs out planning continues on "fast".
//  The editor pass also runs here, on the author's model. If that is Claude and
//  its key is rejected, "quality" takes over.
// =============================================================================

import { aiExecutionFacade, replacementModel } from "../execution";

type ExecuteParams = Parameters<typeof aiExecutionFacade.execute>[0];

export async function executePlanning<T>(
  params: Omit<ExecuteParams, "defaultModel" | "modelOverride" | "schema">,
  model = "quality"
) {
  // modelOverride, because the saved config for this scope is "fast" and beats defaultModel
  const run = (name: string) =>
    aiExecutionFacade.execute<T>({ ...params, defaultModel: name, modelOverride: name });

  for (let current = model; ; ) {
    let next: string | undefined;
    try {
      const result = await run(current);
      next = result.data ? undefined : replacementModel(result.error, current);
      if (!next) return result;
    } catch (err) {
      next = replacementModel(err, current);
      if (!next) throw err;
    }
    console.warn(`[ContentStudio] "${params.promptName}": the "${current}" model is not available. Using ${next}.`);
    current = next;
  }
}
