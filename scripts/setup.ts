import { readFile, writeFile, chmod } from "node:fs/promises";
import { randomBytes } from "node:crypto";

try {
  const example = await readFile(
    new URL("../.env.example", import.meta.url),
    "utf8",
  );
  await writeFile(
    new URL("../.env.local", import.meta.url),
    example.replace(
      "NONCHALANT_ENCRYPTION_KEY=\n",
      `NONCHALANT_ENCRYPTION_KEY=${randomBytes(32).toString("hex")}\n`,
    ),
    { flag: "wx", mode: 0o600 },
  );
  await chmod(new URL("../.env.local", import.meta.url), 0o600);
  console.log(
    "Created .env.local with a fresh encryption key. Add the public Supabase settings and sign in with a superadmin account.",
  );
} catch (error) {
  if (error instanceof Error && "code" in error && error.code === "EEXIST")
    console.log(".env.local already exists; no settings or keys were changed.");
  else throw error;
}
