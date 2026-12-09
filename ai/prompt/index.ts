// =============================================================================
//  PROMPT LAYER — PUBLIC BARREL
//  ai/prompt/index.ts
//
//  This is the public entry point for the prompt management system.
//  Exports the PromptBuilder for dynamic prompt assembly and the PromptLoader
//  for caching file-system prompt loading.
// =============================================================================

export { PromptBuilder, type BuiltPrompt, type PromptBuilderOptions } from "./builder";
export { PromptLoader, FilePromptSource, promptLoader, type PromptDefinition, type PromptSource } from "./loader";
export { PromptRegistry, promptRegistry } from "./registry";
export { PromptVersionManager, promptVersionManager } from "./manager";
export {
  PromptVariableError,
  PromptMetadataError,
  PROMPT_TEMPERATURE_MIN,
  PROMPT_TEMPERATURE_MAX,
  PROMPT_MAX_TOKENS_MIN,
  PROMPT_MAX_TOKENS_MAX,
  FORBIDDEN_FRONTMATTER_OVERRIDE_KEYS,
  extractTemplateVariables,
  validatePromptMetadata,
  validateAndNormalizePromptVariables,
  serializePromptVariable,
  DEFAULT_PROMPT_VARIABLE_CONTRACTS,
  type ValidatedPromptMetadata,
  type PromptVariableContract,
} from "./contracts";
// export { type PromptTemplate, type PromptVersion } from "./types.js";
// export { compile } from "./renderer.js";
// export { validateOutput } from "./validator.js";
