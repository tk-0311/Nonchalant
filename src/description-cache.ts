import { HttpError, UUID } from "./errors";
import { withLock } from "./store";
import type { Storage } from "./store";

interface CachedDescription { description: string; imageUrl: string | null; updatedAt: string }

/** User-scoped cache in the same durable private store as run checkpoints. */
export class ImageDescriptionCache {
  constructor(private readonly store: Storage) {}

  private key(userId: string, imageId: string): string {
    if (!UUID.test(userId) || !UUID.test(imageId)) throw new HttpError(400, "Choose a valid saved image.");
    return `image-description:${userId.toLowerCase()}:${imageId.toLowerCase()}`;
  }

  async get(userId: string, imageId: string, imageUrl: string | null): Promise<string | null> {
    const record = await this.store.get<CachedDescription>(this.key(userId, imageId));
    if (!record || record.imageUrl !== imageUrl) return null;
    if (typeof record.description !== "string" || !record.description.trim() || record.description.length > 60000)
      throw new HttpError(502, "The saved image description cache could not be read.");
    return record.description;
  }

  async save(userId: string, imageId: string, description: string, options: {
    imageUrl: string | null; expectedDescription?: string | null;
  }): Promise<void> {
    if (typeof description !== "string" || !description.trim() || description.length > 60000)
      throw new HttpError(422, "A saved description must contain 1–60,000 characters.");
    const key = this.key(userId, imageId);
    const result = await withLock(this.store, key, async (owns) => {
      const existing = await this.get(userId, imageId, options.imageUrl);
      if (existing === description.trim()) return;
      if (Object.hasOwn(options, "expectedDescription") &&
        (existing?.trim() || "") !== (options.expectedDescription?.trim() || ""))
        throw new HttpError(409, "The cached description changed during this run. Its generated output was retained; start a new run to reuse the current description.");
      if (!(await owns())) throw new HttpError(409, "The description save lease expired. Retry to save the retained output.");
      await this.store.set(key, { description: description.trim(), imageUrl: options.imageUrl, updatedAt: new Date().toISOString() });
    });
    if (!result.acquired) throw new HttpError(409, "This image description is being saved by another run. Retry to save the retained output.");
  }
}
