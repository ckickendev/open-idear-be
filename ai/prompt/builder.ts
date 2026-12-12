// =============================================================================
//  PROMPT BUILDER
//  ai/prompt/builder.ts
//
//  A reusable, chainable builder to construct structured prompts from sections.
//
//  Design Decisions:
//  - Divides prompts into standard sections (Role, Goal, Context, Constraints,
//    Output Format, and User Input) to improve LLM instruction-following.
//  - Automatically format arrays of constraints/contexts into clean markdown lists.
//  - Fluent interface (chainable methods) for highly readable prompt definitions.
//  - Separation of instructions: Role, Goal, Context, Constraints, and Output Format
//    are assembled into the `system` prompt. User Input is compiled into the `user` prompt.
//  - Variable interpolation is deferred until the final `.build(vars)` call,
//    making the builder instance reusable across different requests.
// =============================================================================

import { PromptVariableError, serializePromptVariable } from "./contracts";

export interface BuiltPrompt {
  /** Assembled system instructions (Role + Goal + Context + Constraints + Output) */
  readonly system: string;
  /** Assembled user prompt with interpolated variables */
  readonly user: string;
}

export interface PromptBuilderOptions {
  /** Throw PromptVariableError on missing/null/undefined template variables (default: true) */
  readonly strict?: boolean;
  /** Default string values for explicitly optional template variables */
  readonly optionalDefaults?: Record<string, string>;
  /** Validate against unbalanced braces / malformed placeholders (default: true) */
  readonly validateTemplate?: boolean;
  /** Reject double-brace {{var}} directives (default: false unless strict template check enabled) */
  readonly rejectDoubleBraces?: boolean;
}

const VALID_PLACEHOLDER_PATTERN = /\{([a-zA-Z_][a-zA-Z0-9_]*)\}/g;
const MALFORMED_DOUBLE_BRACE_PATTERN = /\{\{[^{}]*\}\}/;
const EMPTY_BRACE_PATTERN = /\{\s*\}/;

function hasUnbalancedBraces(template: string): boolean {
  let depth = 0;
  for (let i = 0; i < template.length; i++) {
    const ch = template[i];
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth < 0) return true;
    }
  }
  return depth !== 0;
}

/**
 * Neutralizes directive-injection sequences when a variable is interpolated directly
 * into system instructions (while keeping user-section Markdown/HTML completely intact).
 */
function sanitizeSystemVariableValue(raw: string): string {
  return raw
    .replace(/\r\n/g, "\n")
    .replace(/(?:^|\n)\s*#\s*(ROLE|GOAL|CONTEXT|CONSTRAINTS|OUTPUT FORMAT|SYSTEM)\b[^\n]*/gi, " [redacted-heading]")
    .replace(/<\/?\s*(system|assistant|developer|brand_voice_style)\b[^>]*>/gi, "")
    .replace(/\n+/g, " ")
    .trim();
}

export class PromptBuilder {
  private _role?: string;
  private _goal?: string;
  private readonly _contexts: string[] = [];
  private readonly _constraints: string[] = [];
  private _outputFormat?: string;
  private _userInputTemplate?: string;

  /**
   * Set the role/persona of the model.
   * Example: "You are a Senior SEO Analyst."
   */
  role(role: string): this {
    this._role = role.trim();
    return this;
  }

  /**
   * Set the primary goal/objective of the task.
   * Example: "Analyze the reading grade level of the text."
   */
  goal(goal: string): this {
    this._goal = goal.trim();
    return this;
  }

  /**
   * Add context or background information. Can be called multiple times.
   */
  context(context: string | string[]): this {
    if (Array.isArray(context)) {
      this._contexts.push(...context.map(c => c.trim()).filter(Boolean));
    } else if (context && context.trim()) {
      this._contexts.push(context.trim());
    }
    return this;
  }

  /**
   * Add operational constraints/rules. Can be called multiple times.
   */
  constraint(constraint: string | string[]): this {
    if (Array.isArray(constraint)) {
      this._constraints.push(...constraint.map(c => c.trim()).filter(Boolean));
    } else if (constraint && constraint.trim()) {
      this._constraints.push(constraint.trim());
    }
    return this;
  }

  /**
   * Set the expected format and rules for the response.
   * Example: "Respond only with a valid JSON object matching the schema."
   */
  outputFormat(format: string): this {
    this._outputFormat = format.trim();
    return this;
  }

  /**
   * Set the user input prompt template. Can contain variables wrapped in curly braces {varName}.
   * Example: "Analyze this text: {inputText}"
   */
  userInput(template: string): this {
    this._userInputTemplate = template.trim();
    return this;
  }

  /**
   * Assemble the final prompt.
   * Performs single-pass interpolation across system and user sections, detects missing
   * variables in strict mode, prevents recursive template injection, and preserves
   * legitimate Markdown and HTML inside user content.
   *
   * @param variables Key-value map of template variables to interpolate.
   * @param options   Strictness and optional defaults configuration.
   */
  build(variables: Record<string, any> = {}, options: PromptBuilderOptions = {}): BuiltPrompt {
    const strict = options.strict !== false;
    const validateTemplate = options.validateTemplate !== false;
    const optionalDefaults = options.optionalDefaults || {};

    const systemSections: string[] = [];

    if (this._role) {
      systemSections.push(`# ROLE\n${this._role}`);
    }

    if (this._goal) {
      systemSections.push(`# GOAL\n${this._goal}`);
    }

    if (this._contexts.length > 0) {
      const contextText = this._contexts
        .map((ctx) => (this._contexts.length > 1 ? `- ${ctx}` : ctx))
        .join("\n");
      systemSections.push(`# CONTEXT\n${contextText}`);
    }

    if (this._constraints.length > 0) {
      const constraintText = this._constraints
        .map((cons) => (this._constraints.length > 1 ? `- ${cons}` : cons))
        .join("\n");
      systemSections.push(`# CONSTRAINTS\n${constraintText}`);
    }

    if (this._outputFormat) {
      systemSections.push(`# OUTPUT FORMAT\n${this._outputFormat}`);
    }

    const systemRaw = systemSections.join("\n\n");
    const userRaw = this._userInputTemplate || "";

    if (validateTemplate) {
      if (hasUnbalancedBraces(systemRaw) || hasUnbalancedBraces(userRaw)) {
        throw new PromptVariableError(
          "Malformed template syntax: unbalanced curly braces detected.",
          [],
          ["template"]
        );
      }
      if (EMPTY_BRACE_PATTERN.test(systemRaw) || EMPTY_BRACE_PATTERN.test(userRaw)) {
        throw new PromptVariableError(
          "Malformed template syntax: empty {} placeholder is not allowed.",
          [],
          ["template"]
        );
      }
      if (
        options.rejectDoubleBraces &&
        (MALFORMED_DOUBLE_BRACE_PATTERN.test(systemRaw) || MALFORMED_DOUBLE_BRACE_PATTERN.test(userRaw))
      ) {
        throw new PromptVariableError(
          "Malformed template syntax: double-brace placeholders {{var}} are not supported.",
          [],
          ["template"]
        );
      }
    }

    // Single-pass interpolation on system (neutralizing system-section heading injections in variables)
    const system = this._interpolate(systemRaw, variables, {
      strict,
      optionalDefaults,
      sanitizeForSystem: true,
    });

    // Single-pass interpolation on user (preserves valid Markdown, HTML, and user text intact)
    const user = this._interpolate(userRaw, variables, {
      strict,
      optionalDefaults,
      sanitizeForSystem: false,
    });

    return { system, user };
  }

  /**
   * Single-pass interpolation replacing {variableName} with validated serialized value.
   * Never re-evaluates substituted text (prevents template injection).
   */
  private _interpolate(
    template: string,
    variables: Record<string, any>,
    opts: {
      strict: boolean;
      optionalDefaults: Record<string, string>;
      sanitizeForSystem: boolean;
    }
  ): string {
    const missing: string[] = [];
    const rendered = template.replace(VALID_PLACEHOLDER_PATTERN, (match, key) => {
      const hasExplicit = variables[key] !== undefined && variables[key] !== null;
      let resolvedStr: string;

      if (hasExplicit) {
        resolvedStr = serializePromptVariable(key, variables[key]);
      } else if (key in opts.optionalDefaults) {
        resolvedStr = opts.optionalDefaults[key];
      } else if (opts.strict) {
        missing.push(key);
        return match;
      } else {
        return match;
      }

      return opts.sanitizeForSystem ? sanitizeSystemVariableValue(resolvedStr) : resolvedStr;
    });

    if (missing.length > 0) {
      const uniqueMissing = Array.from(new Set(missing));
      throw new PromptVariableError(
        `Missing required prompt variable(s): ${uniqueMissing.join(", ")}.`,
        uniqueMissing,
        []
      );
    }

    return rendered;
  }
}
