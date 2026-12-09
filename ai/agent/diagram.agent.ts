import { aiExecutionFacade } from "../execution";
import { z } from "zod";

// ─── Supported diagram types ─────────────────────────────────────────────────

export type DiagramType =
  | "flowchart"
  | "sequence"
  | "er"
  | "class"
  | "architecture"
  | "auto";

export interface DiagramRequest {
  editorContent: string;
  diagramType: DiagramType;
  additionalInstructions?: string;
  userId?: string;
}

export interface DiagramResult {
  mermaidCode: string;
  diagramType: DiagramType;
  title: string;
  description: string;
}

export const CANONICAL_DIAGRAM_TYPES = [
  "flowchart",
  "sequence",
  "er",
  "class",
  "architecture",
  "auto",
] as const;

const LEGACY_DIAGRAM_TYPE_ALIASES: Record<string, DiagramType> = {
  flowchart: "flowchart",
  sequence: "sequence",
  sequencediagram: "sequence",
  er: "er",
  erdiagram: "er",
  class: "class",
  classdiagram: "class",
  architecture: "architecture",
  auto: "auto",
};

export function normalizeDiagramType(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const key = value.trim().toLowerCase();
  return LEGACY_DIAGRAM_TYPE_ALIASES[key] ?? value.trim();
}

export const DiagramResultSchema = z.object({
  mermaidCode: z.string(),
  diagramType: z.preprocess(
    normalizeDiagramType,
    z.enum(CANONICAL_DIAGRAM_TYPES)
  ),
  title: z.string(),
  description: z.string(),
});

// ─── Per-type generation instructions ────────────────────────────────────────

const TYPE_INSTRUCTIONS: Record<DiagramType, string> = {
  flowchart: `Generate a Mermaid FLOWCHART diagram (flowchart TD or LR).
Use shapes: rectangles for processes [], diamonds for decisions {}, rounded for start/end (()).
Include clear directional arrows with meaningful labels.`,

  sequence: `Generate a Mermaid SEQUENCE DIAGRAM (sequenceDiagram).
Define actors/participants. Show request/response pairs with ->> and -->>.
Use activate/deactivate for async operations. Add notes where helpful.`,

  er: `Generate a Mermaid ER DIAGRAM (erDiagram).
Define entities with their attributes and data types.
Show relationships with cardinality (||--o{, ||--|{, etc.).
Use clear entity names in PascalCase.`,

  class: `Generate a Mermaid CLASS DIAGRAM (classDiagram).
Show classes with their properties and methods.
Include visibility modifiers (+public, -private, #protected).
Show inheritance, composition, and association relationships.`,

  architecture: `Generate a Mermaid ARCHITECTURE DIAGRAM using graph TD.
Group related components using subgraph blocks.
Show data flows and service dependencies.
Use descriptive node labels and directional arrows.`,

  auto: `Analyze the content and automatically determine the BEST diagram type.
Choose the most fitting Mermaid diagram type that visualizes the core concept.
Use standard Mermaid syntax for the chosen type.`,
};

// ─── DiagramAgent ─────────────────────────────────────────────────────────────

export class DiagramAgent {
  /**
   * Generates a Mermaid diagram from editor content.
   */
  async generate(request: DiagramRequest): Promise<DiagramResult> {
    const { editorContent, diagramType, additionalInstructions = "" } = request;

    if (!editorContent || !editorContent.trim()) {
      throw new Error("editorContent is required and cannot be empty.");
    }

    const normalizedRequestType = normalizeDiagramType(diagramType) as DiagramType;
    if (!TYPE_INSTRUCTIONS[normalizedRequestType]) {
      throw new Error(
        `Unsupported diagramType "${String(diagramType)}". Must be one of: ${CANONICAL_DIAGRAM_TYPES.join(", ")}`
      );
    }

    const typeInstruction = TYPE_INSTRUCTIONS[normalizedRequestType];

    const facadeResult = await aiExecutionFacade.execute<DiagramResult>({
      scope: "editor",
      promptName: "diagram",
      promptVersion: "v1",
      input: {
        diagramTypeInstructions: typeInstruction,
        additionalInstructions: additionalInstructions
          ? `ADDITIONAL INSTRUCTIONS:\n${additionalInstructions}`
          : "",
        editorContent: editorContent.slice(0, 6000),
      },
      responseFormat: "json",
      defaultModel: "fast",
      schema: DiagramResultSchema,
      ...(request.userId ? { userId: request.userId } : {}),
    });

    if (!facadeResult.success) {
      throw facadeResult.error || new Error("Diagram generation failed.");
    }

    const parsed = facadeResult.data;

    // Strip any accidental backtick fences from mermaidCode
    const cleanCode = parsed.mermaidCode
      .replace(/^```mermaid\s*/i, "")
      .replace(/^```\s*/i, "")
      .replace(/```\s*$/i, "")
      .trim();

    return {
      mermaidCode: cleanCode,
      diagramType: (parsed.diagramType as DiagramType) || normalizedRequestType,
      title: parsed.title || "Generated Diagram",
      description: parsed.description || "",
    };
  }
}

export const diagramAgent = new DiagramAgent();
