import { isIP } from "node:net";
import { HttpError } from "./errors";
import type { NonchalantConfig } from "./config";
import type { GenerationImage, ImageSource } from "./contracts";

function mimeFor(bytes: Buffer): GenerationImage["mimeType"] | null {
  if (
    bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  )
    return "image/png";
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255)
    return "image/jpeg";
  if (
    bytes.toString("ascii", 0, 4) === "RIFF" &&
    bytes.toString("ascii", 8, 12) === "WEBP"
  )
    return "image/webp";
  return null;
}

export function validateImageUrl(
  image: ImageSource,
  config: Pick<NonchalantConfig, "supabaseUrl" | "imageHosts">,
): URL {
  let url;
  try {
    url = new URL(image.url ?? "");
  } catch {
    throw new HttpError(400, "The saved image has no usable URL.");
  }
  const supabaseHost = config.supabaseUrl
    ? new URL(config.supabaseUrl).hostname
    : "";
  const storagePath =
    url.hostname === supabaseHost &&
    url.pathname.startsWith("/storage/v1/object/");
  const allowed = config.imageHosts.includes(url.hostname) || storagePath;
  if (
    !allowed ||
    url.protocol !== "https:" ||
    url.port ||
    url.username ||
    url.password ||
    isIP(url.hostname) ||
    url.hostname === "localhost"
  )
    throw new HttpError(
      400,
      "The saved image host is not allowed. Add a trusted host to IMAGE_ALLOWED_HOSTS.",
    );
  return url;
}

export async function loadImage(
  image: ImageSource,
  config: Pick<NonchalantConfig, "supabaseUrl" | "imageHosts">,
  { fetchImpl = fetch }: { fetchImpl?: typeof fetch } = {},
): Promise<GenerationImage> {
  const url = validateImageUrl(image, config);
  let response;
  try {
    response = await fetchImpl(url, {
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    throw new HttpError(
      502,
      "The saved image could not be downloaded from its trusted host.",
    );
  }
  if (!response.ok)
    throw new HttpError(502, "The saved image could not be downloaded.");
  const maximum = 3 * 1024 * 1024;
  if (Number(response.headers.get("content-length")) > maximum)
    throw new HttpError(413, "Images must be smaller than 3 MB.");
  const reader = response.body!.getReader();
  let length = 0;
  const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > maximum) {
        await reader.cancel();
        throw new HttpError(413, "Images must be smaller than 3 MB.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = Buffer.concat(chunks);
  const mimeType = mimeFor(bytes);
  if (!mimeType)
    throw new HttpError(
      400,
      "The saved image must be a PNG, JPEG, or WebP file.",
    );
  return { base64: bytes.toString("base64"), mimeType };
}
