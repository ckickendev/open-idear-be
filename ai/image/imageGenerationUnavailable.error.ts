// =============================================================================
//  IMAGE GENERATION UNAVAILABLE
//  ai/image/imageGenerationUnavailable.error.ts
//
//  Thrown when no provider could produce a real AI image. Callers must show it
//  to the author instead of substituting another picture.
// =============================================================================

export type ImageGenerationFailureCode =
  | "IMAGE_QUOTA_EXCEEDED"
  | "IMAGE_PROVIDER_UNAVAILABLE";

const MESSAGES: Record<ImageGenerationFailureCode, string> = {
  IMAGE_QUOTA_EXCEEDED:
    "The AI image quota is used up or not included in the current plan. Search for an image instead.",
  IMAGE_PROVIDER_UNAVAILABLE:
    "The AI image service is not available right now. Search for an image instead, or try again later.",
};

export class ImageGenerationUnavailableError extends Error {
  readonly status = 503;
  readonly code: ImageGenerationFailureCode;

  constructor(code: ImageGenerationFailureCode) {
    super(MESSAGES[code]);
    this.name = "ImageGenerationUnavailableError";
    this.code = code;
  }
}
