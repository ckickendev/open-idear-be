// =============================================================================
//  AI CONTENT STUDIO — PLANNING EXECUTION
//  ai/content-studio/planning-execution.ts
//
//  Ideas, briefs and outlines decide how good an article is, so they use the
//  "quality" model. Its daily quota is separate and small (20 requests on
//  Google's free tier), so when it runs out planning continues on "fast".
// =============================================================================

import { aiExecutionFacade, classifyAIError } from "../execution";

type ExecuteParams = Parameters<typeof aiExecutionFacade.execute>[0];

export async function executePlanning<T>(
  params: Omit<ExecuteParams, "defaultModel" | "modelOverride" | "schema">,
  model = "quality"
) {
  // modelOverride, because the saved config for this scope is "fast" and beats defaultModel
  const run = (name: string) =>
    aiExecutionFacade.execute<T>({ ...params, defaultModel: name, modelOverride: name });
  const outOfQuota = (err: unknown) => Boolean(err) && classifyAIError(err).category === "quota_exceeded";

  try {
    const result = await run(model);
    if (result.data || !outOfQuota(result.error)) return result;
  } catch (err) {
    if (!outOfQuota(err)) throw err;
  }
  console.warn(`[ContentStudio] "${params.promptName}": the "${model}" model has no quota left. Using the fast model.`);
  return run("fast");
}
