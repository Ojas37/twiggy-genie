export function getEnforceHours(): boolean {
  return process.env.ENFORCE_HOURS === "true";
}

export function getSimSpeed(): number {
  const raw = process.env.SIM_SPEED;
  if (!raw) return 1;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return 1;
  return parsed;
}
