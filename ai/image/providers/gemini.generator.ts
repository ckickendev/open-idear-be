// =============================================================================
//  GEMINI IMAGE GENERATOR PROVIDER
//  ai/image/providers/gemini.generator.ts
//
//  Design Decisions:
//  - Implements ImageGenerator using Google Gemini Image Generation API.
//  - Targets current Gemini image models (gemini-2.5-flash-image, gemini-3.1-flash-image)
//    with fallback to imagen-3.0-generate-002.
//  - Uses GEMINI_API_KEY from environment.
//  - Falls back to the free Pollinations service, then fails with
//    ImageGenerationUnavailableError so the author can search for an image.
// =============================================================================

import axios from "axios";
import { pollinationsImageGenerator } from "./pollinations.generator";
import { ImageGenerationUnavailableError } from "../imageGenerationUnavailable.error";
import type {
  ImageGenerator,
  GenerateIllustrationRequest,
  GeneratedIllustrationResult,
} from "../imageGenerator.interface";

export class GeminiImageGenerator implements ImageGenerator {
  readonly id = "gemini-imagen";
  readonly displayName = "Gemini Image Generator (Technical)";

  get isAvailable(): boolean {
    return !!process.env.GEMINI_API_KEY?.trim();
  }

  async generate(
    request: GenerateIllustrationRequest
  ): Promise<GeneratedIllustrationResult> {
    const apiKey = process.env.GEMINI_API_KEY?.trim();
    const seed = request.seed || Math.floor(Math.random() * 1_000_000);
    const revisedPrompt = request.prompt;
    let quotaExceeded = false;

    // 1. If API key exists, attempt live generation across supported Gemini image models
    if (apiKey) {
      // Modern Gemini multimodal image models support generateContent with responseModalities: ["IMAGE"]
      const geminiImageModels = [
        "gemini-2.5-flash-image",
        "gemini-3.1-flash-image",
      ];

      for (const model of geminiImageModels) {
        try {
          const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
          const response = await axios.post(
            url,
            {
              contents: [
                {
                  parts: [{ text: revisedPrompt }],
                },
              ],
              generationConfig: {
                responseModalities: ["IMAGE"],
              },
            },
            {
              headers: {
                "Content-Type": "application/json",
                "x-goog-api-key": apiKey,
              },
              timeout: 60_000,
              signal: request.signal as any,
            }
          );

          const candidates = response.data?.candidates ?? [];
          const parts = candidates[0]?.content?.parts ?? [];
          for (const part of parts) {
            if (part?.inlineData?.data) {
              const b64 = part.inlineData.data;
              const mimeType = part.inlineData.mimeType || "image/png";
              return {
                buffer: Buffer.from(b64, "base64"),
                mimeType,
                revisedPrompt,
                model,
                seed,
              };
            }
          }
        } catch (err: any) {
          const status = err?.response?.status;
          const isQuota = status === 429;
          const isNotFound = status === 404;

          if (isNotFound) {
            continue;
          }
          if (isQuota) {
            quotaExceeded = true;
            console.warn(
              `[GeminiImageGenerator] Gemini Image quota unavailable on this API key (${model}: 429 Quota Exhausted).`
            );
            break;
          }
          console.warn(
            `[GeminiImageGenerator] Live generation with ${model} failed (${status || err?.message}), trying fallbacks...`
          );
        }
      }

      // Fallback attempt: Imagen 3 predict endpoint
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/imagen-3.0-generate-002:predict`;
        const ratioMap: Record<string, string> = {
          "1:1": "1:1",
          "16:9": "16:9",
          "9:16": "9:16",
          "4:3": "4:3",
          "3:4": "3:4",
        };

        const response = await axios.post(
          url,
          {
            instances: [{ prompt: revisedPrompt }],
            parameters: {
              sampleCount: 1,
              aspectRatio: ratioMap[request.aspectRatio || "16:9"] || "16:9",
            },
          },
          {
            headers: {
              "Content-Type": "application/json",
              "x-goog-api-key": apiKey,
            },
            timeout: 60_000,
            signal: request.signal as any,
          }
        );

        const predictions = response.data?.predictions ?? [];
        if (predictions.length > 0 && predictions[0].bytesBase64Encoded) {
          const b64 = predictions[0].bytesBase64Encoded;
          const mimeType = predictions[0].mimeType || "image/png";
          return {
            buffer: Buffer.from(b64, "base64"),
            mimeType,
            revisedPrompt,
            model: "imagen-3.0-generate-002",
            seed,
          };
        }
      } catch (err: any) {
        if (request.signal?.aborted) throw err;
        if (err?.response?.status === 429) quotaExceeded = true;
      }
    }

    // 2. Free AI Raster Generation Fallback (Pollinations / Free AI)
    try {
      const pollinationsResult = await pollinationsImageGenerator.generate(request);
      if (pollinationsResult && pollinationsResult.buffer?.length > 0) {
        return pollinationsResult;
      }
    } catch (pollErr: any) {
      if (request.signal?.aborted) throw pollErr;
      console.warn(`[GeminiImageGenerator] Public raster fallback unavailable (${pollErr?.message}).`);
    }

    // 3. No real image: say so. Never pass off a drawn placeholder as an AI image.
    throw new ImageGenerationUnavailableError(
      quotaExceeded ? "IMAGE_QUOTA_EXCEEDED" : "IMAGE_PROVIDER_UNAVAILABLE",
    );
  }
}
