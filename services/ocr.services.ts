import axios from "axios";
import { Service } from "../core";
import { providerRegistry } from "../ai";
import { executeProviderWithPolicy } from "../ai/execution/retryPolicy";

const SUPPORTED_OCR_MIME_TYPES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
  "image/gif",
  "image/bmp",
  "image/tiff",
  "image/heic",
  "image/heif",
]);

function normalizeMimeType(rawMimeType?: string): string {
  if (!rawMimeType || typeof rawMimeType !== "string") return "";
  const base = rawMimeType.split(";")[0].trim().toLowerCase();
  return base === "image/jpg" ? "image/jpeg" : base;
}

export interface OCRBlock {
  text: string;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
}

export interface OCRResult {
  ocrText: string;
  language: string;
  confidence: number;
  ocrBlocks: OCRBlock[];
}

export class OCRService extends Service {
  /**
   * Run OCR on the specified image URL using the default registered multimodal provider (Gemini).
   */
  async performOCR(
    imageUrl: string,
    mimeType: string,
    options?: { signal?: AbortSignal }
  ): Promise<OCRResult> {
<<<<<<< HEAD
    if (!imageUrl || typeof imageUrl !== "string" || !imageUrl.trim()) {
=======
    if (!imageUrl) {
>>>>>>> c1b57c2 (feat: implement dual-backend primary/backup architecture and production hardening)
      throw new Error("imageUrl is required for OCR analysis.");
    }

    const normalizedInputMime = normalizeMimeType(mimeType);
    if (normalizedInputMime && !SUPPORTED_OCR_MIME_TYPES.has(normalizedInputMime)) {
      throw new Error(`Unsupported image MIME type for OCR: "${mimeType}"`);
    }

    try {
      options?.signal?.throwIfAborted?.();

      // 1. Fetch the default registered provider instance
      const provider = providerRegistry.getDefault();

      // 2. Download the image and parse as base64 binary buffer
<<<<<<< HEAD
      const imageResponse = await axios.get(imageUrl.trim(), {
=======
      const imageResponse = await axios.get(imageUrl, {
>>>>>>> c1b57c2 (feat: implement dual-backend primary/backup architecture and production hardening)
        responseType: "arraybuffer",
        timeout: 15000,
        ...(options?.signal ? { signal: options.signal as any } : {}),
      });
<<<<<<< HEAD

      const rawBuffer = imageResponse?.data ? Buffer.from(imageResponse.data) : Buffer.alloc(0);
      if (rawBuffer.byteLength === 0) {
        throw new Error("Downloaded image payload is empty.");
      }

      const headerMime = normalizeMimeType(imageResponse?.headers?.["content-type"]);
      const resolvedMimeType = normalizedInputMime || headerMime || "image/jpeg";
      if (!SUPPORTED_OCR_MIME_TYPES.has(resolvedMimeType)) {
        throw new Error(`Unsupported image MIME type for OCR: "${resolvedMimeType}"`);
      }

      const base64Image = rawBuffer.toString("base64");
=======
      const base64Image = Buffer.from(imageResponse.data).toString("base64");
>>>>>>> c1b57c2 (feat: implement dual-backend primary/backup architecture and production hardening)

      const prompt = `You are an advanced Optical Character Recognition (OCR) analyzer. Your goal is to analyze the provided image and extract all text content in a structured JSON layout.

Rules:
- Identify all visible text in screenshots, document pages, and code snippets.
- Return ONLY a valid JSON object matching the schema below. No markdown wrappers, no introductory text, no explanations.
- If no text is found, return an empty text property.

Required JSON Schema:
{
  "ocrText": "string containing all raw text extracted, preserving line breaks",
  "language": "ISO language code, e.g. 'en', 'es', or 'un' if mixed",
  "confidence": 0.95,
  "ocrBlocks": [
    {
      "text": "isolated block or paragraph of text",
      "x": 10,
      "y": 20,
      "w": 50,
      "h": 15
    }
  ]
}`;

      // 3. Send prompt and base64 payload using canonical AIImagePart contract under bounded retry policy
      const response = await executeProviderWithPolicy(
        ({ signal }) =>
          provider.generate(
            [
              {
                role: "user",
                content: [
                  { type: "text", text: prompt },
                  {
                    type: "image",
                    mimeType: resolvedMimeType,
                    base64Data: base64Image,
                  },
                ],
              },
<<<<<<< HEAD
            ],
            {
              temperature: 0.1,
              signal,
            }
          ),
        {
          maxAttempts: 2,
          attemptTimeoutMs: 30000,
          maxTotalDurationMs: 45000,
          signal: options?.signal,
          workload: "ai_background",
          metadata: {
            featureId: "media.ocr",
            provider: provider.id,
            model: "default",
            operation: "performOCR",
          },
        }
      );
=======
            },
          ] as any,
        },
      ], {
        temperature: 0.1,
        ...(options?.signal ? { signal: options.signal } : {}),
      });
>>>>>>> c1b57c2 (feat: implement dual-backend primary/backup architecture and production hardening)

      // 4. Parse response JSON block
      const cleanedText = response.text.replace(/```json/g, "").replace(/```/g, "").trim();
      const parsed = JSON.parse(cleanedText) as OCRResult;

      return {
        ocrText: parsed.ocrText || "",
        language: parsed.language || "en",
        confidence: typeof parsed.confidence === "number" ? parsed.confidence : 1.0,
        ocrBlocks: Array.isArray(parsed.ocrBlocks) ? parsed.ocrBlocks : [],
      };
    } catch (err: any) {
      if (err?.message?.startsWith("Unsupported image MIME type") || err?.message === "Downloaded image payload is empty.") {
        throw err;
      }
      console.error("[OCRService] OCR analysis failed:", err.message);
      return {
        ocrText: "",
        language: "en",
        confidence: 0.0,
        ocrBlocks: [],
      };
    }
  }

  /**
   * Processes OCR on a MediaAsset ID and updates the database records.
   */
  async processAssetOCR(
    mediaId: string,
    options?: { signal?: AbortSignal }
  ): Promise<OCRResult> {
    const { MediaAsset } = require("../models");
    options?.signal?.throwIfAborted?.();

    const asset = await MediaAsset.findOne({ _id: mediaId, del_flag: 0 });
    if (!asset) {
      throw new Error(`Media asset ${mediaId} not found.`);
    }

    const imageUrl = asset.urls.thumbnail_md || asset.urls.webp || asset.urls.original;
    const result = await this.performOCR(imageUrl, asset.mimeType, options);

    options?.signal?.throwIfAborted?.();

    await MediaAsset.updateOne(
      { _id: mediaId },
      {
        $set: {
          ocrText: result.ocrText,
          ocrBlocks: result.ocrBlocks,
          ocrLanguage: result.language,
          ocrConfidence: result.confidence,
        },
      }
    );

    return result;
  }
}

export const ocrService = new OCRService();
