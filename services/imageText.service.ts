// =============================================================================
//  IMAGE TEXT SUGGESTIONS
//  services/imageText.service.ts
//
//  Looks at one article image and suggests its alt text and caption. Nothing is
//  saved here: the author reviews the suggestion in the editor.
//
//  Only images from our own Cloudinary account and the approved stock sites are
//  downloaded (SSRF protection).
// =============================================================================

import axios from "axios";
import sharp from "sharp";
import { providerRegistry, promptRegistry } from "../ai";
import { aiConcurrencyLimiter } from "../ai/execution/concurrencyLimiter";
import { imageImportService } from "./imageImport.service";

const MAX_BYTES = 15 * 1024 * 1024;
const MAX_SIDE = 1024;
const MAX_ALT = 250; // Same limits as the editor fields
const MAX_CAPTION = 300;
const MAX_CONTEXT = 1500;

const LANGUAGES = { en: "English", vi: "Vietnamese" } as const;

export interface ImageTextRequest {
  imageUrl: string;
  locale: keyof typeof LANGUAGES;
  /** Article text around the image */
  context?: string | undefined;
  userId: string;
}

export interface ImageTextSuggestion {
  alt: string;
  caption: string;
}

export class ImageNotReadableError extends Error {
  readonly status = 422;
  readonly code = "IMAGE_NOT_READABLE";

  constructor() {
    super("AI cannot open this image. Upload it to the Media Library first.");
    this.name = "ImageNotReadableError";
  }
}

export function canReadImage(rawUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.port || url.username) return false;
  const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
  if (url.hostname === "res.cloudinary.com") {
    return Boolean(cloudName) && url.pathname.startsWith(`/${cloudName}/`);
  }
  return imageImportService.validateUrl(rawUrl).valid;
}

async function readImage(imageUrl: string, signal?: AbortSignal): Promise<string> {
  if (!canReadImage(imageUrl)) throw new ImageNotReadableError();
  try {
    const response = await axios.get(imageUrl, {
      responseType: "arraybuffer",
      timeout: 15_000,
      maxContentLength: MAX_BYTES,
      maxRedirects: 0, // A redirect could lead to a site that is not allowed
      ...(signal ? { signal } : {}),
    });
    // A smaller JPEG costs less and also covers formats the model does not accept
    const jpeg = await sharp(Buffer.from(response.data))
      .rotate()
      .resize(MAX_SIDE, MAX_SIDE, { fit: "inside", withoutEnlargement: true })
      .flatten({ background: "#ffffff" })
      .jpeg({ quality: 80 })
      .toBuffer();
    return jpeg.toString("base64");
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new ImageNotReadableError();
  }
}

function cleanText(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  const text = value.replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim();
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), max / 2))}…`;
}

export class ImageTextService {
  async suggest(request: ImageTextRequest, signal?: AbortSignal): Promise<ImageTextSuggestion> {
    const base64Data = await readImage(request.imageUrl, signal);
    const prompt = await promptRegistry.get("image-text", "v1");
    const context = (request.context ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_CONTEXT);

    const text = [
      prompt.user,
      `Language: ${LANGUAGES[request.locale]}`,
      context ? `Article text around the image:\n"""\n${context}\n"""` : "",
    ].filter(Boolean).join("\n\n");

    const result = await aiConcurrencyLimiter.runWithPermit(
      { userId: request.userId, workload: "ai_text" },
      () =>
        providerRegistry.getDefault().generateJSON<{ altText?: unknown; caption?: unknown }>(
          [
            { role: "system", content: prompt.system || "" },
            {
              role: "user",
              content: [
                { type: "text", text },
                { type: "image", mimeType: "image/jpeg", base64Data },
              ],
            },
          ],
          {
            model: "vision",
            maxOutputTokens: prompt.metadata?.maxTokens ?? 400,
            ...(signal ? { signal } : {}),
          },
        ),
    );

    const alt = cleanText(result?.data?.altText, MAX_ALT);
    const caption = cleanText(result?.data?.caption, MAX_CAPTION);
    if (!alt && !caption) throw new Error("The AI returned no image text.");
    return { alt, caption };
  }
}

export const imageTextService = new ImageTextService();
