export async function register() {
  if (
    process.env.NEXT_RUNTIME !== "nodejs" ||
    process.env.VERCEL === "1" ||
    process.env.NEXT_PHASE === "phase-production-build"
  ) return;

  const { startLocalRecovery } = await import("./src/runtime");
  await startLocalRecovery();
}
