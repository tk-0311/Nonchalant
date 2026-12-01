import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile, chmod } from "node:fs/promises";
import path from "node:path";
import type { NonchalantConfig } from "./config.js";

export interface Cipher {
  seal(value: unknown, context: string): string;
  open<T = unknown>(envelope: string, context: string): T;
}

export function createCipher(hexKey: string): Cipher {
  if (!/^[a-f0-9]{64}$/i.test(hexKey))
    throw new Error("A 32-byte encryption key is required.");
  const key = Buffer.from(hexKey, "hex");
  return {
    seal(value: unknown, context: string): string {
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, nonce);
      cipher.setAAD(Buffer.from(context));
      const ciphertext = Buffer.concat([
        cipher.update(JSON.stringify(value), "utf8"),
        cipher.final(),
      ]);
      return [
        "v1",
        nonce.toString("base64url"),
        cipher.getAuthTag().toString("base64url"),
        ciphertext.toString("base64url"),
      ].join(".");
    },
    open<T = unknown>(envelope: string, context: string): T {
      try {
        const [version, iv, tag, data, extra] = envelope.split(".");
        if (version !== "v1" || extra || !iv || !tag || !data)
          throw new Error();
        const decipher = createDecipheriv(
          "aes-256-gcm",
          key,
          Buffer.from(iv, "base64url"),
        );
        decipher.setAAD(Buffer.from(context));
        decipher.setAuthTag(Buffer.from(tag, "base64url"));
        return JSON.parse(
          Buffer.concat([
            decipher.update(Buffer.from(data, "base64url")),
            decipher.final(),
          ]).toString("utf8"),
        ) as T;
      } catch {
        throw new Error(
          "Saved credentials could not be opened. Check the server encryption key.",
        );
      }
    },
  };
}

export async function loadCipher(
  config: Pick<NonchalantConfig, "encryptionKey" | "vercel" | "dataDir">,
): Promise<Cipher> {
  if (config.encryptionKey) return createCipher(config.encryptionKey);
  if (config.vercel)
    throw new Error("Configure NONCHALANT_ENCRYPTION_KEY before deployment.");
  await mkdir(config.dataDir, { recursive: true, mode: 0o700 });
  await chmod(config.dataDir, 0o700);
  const filename = path.join(config.dataDir, "local-encryption.key");
  try {
    await writeFile(filename, randomBytes(32).toString("hex"), {
      flag: "wx",
      mode: 0o600,
    });
  } catch (error) {
    if (
      !(
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "EEXIST"
      )
    )
      throw error;
  }
  return createCipher((await readFile(filename, "utf8")).trim());
}
