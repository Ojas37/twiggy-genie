import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import bcrypt from "bcryptjs";
import { and, eq, isNull } from "drizzle-orm";
import type { NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import { apiTokens, restaurants, users } from "@/db/schema";
import type { AuthenticatedUser } from "./commerce";

export const SESSION_COOKIE_NAME = "twiggy_session";
const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
const BCRYPT_ROUNDS = 10;

function getAuthSecret(): string {
  const secret = process.env.AUTH_SECRET;
  if (!secret || secret.length < 16) {
    throw new Error("AUTH_SECRET must be set (minimum 16 characters)");
  }
  return secret;
}

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, BCRYPT_ROUNDS);
}

export async function verifyPassword(
  password: string,
  hash: string
): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

export function generateApiToken(): string {
  return `twg_${randomBytes(24).toString("base64url")}`;
}

export function hashApiToken(rawToken: string): string {
  return createHash("sha256").update(rawToken).digest("hex");
}

function signPayload(payloadB64: string): string {
  return createHmac("sha256", getAuthSecret())
    .update(payloadB64)
    .digest("base64url");
}

export function createSessionValue(
  userId: string,
  now: Date = new Date(),
  tokenVersion = 1
): string {
  const exp = Math.floor(now.getTime() / 1000) + SESSION_TTL_SECONDS;
  const payloadB64 = Buffer.from(
    JSON.stringify({ uid: userId, exp, tv: tokenVersion })
  ).toString("base64url");
  const sig = signPayload(payloadB64);
  return `${payloadB64}.${sig}`;
}

export function verifySessionPayload(
  cookieValue: string,
  now: Date = new Date()
): { uid: string; tv: number } | null {
  const parts = cookieValue.split(".");
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) return null;

  let expectedSig: string;
  try {
    expectedSig = signPayload(payloadB64);
  } catch {
    return null;
  }

  const a = Buffer.from(sigB64);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;

  try {
    const parsed = JSON.parse(
      Buffer.from(payloadB64, "base64url").toString("utf8")
    ) as { uid?: unknown; exp?: unknown; tv?: unknown };
    if (typeof parsed.uid !== "string" || typeof parsed.exp !== "number") {
      return null;
    }
    if (parsed.exp <= Math.floor(now.getTime() / 1000)) return null;
    const tv =
      typeof parsed.tv === "number" && Number.isInteger(parsed.tv) ? parsed.tv : 1;
    return { uid: parsed.uid, tv };
  } catch {
    return null;
  }
}

export function verifySessionValue(
  cookieValue: string,
  now: Date = new Date()
): string | null {
  return verifySessionPayload(cookieValue, now)?.uid ?? null;
}

export function setSessionCookie(
  res: NextResponse,
  userId: string,
  tokenVersion = 1
): void {
  res.cookies.set(
    SESSION_COOKIE_NAME,
    createSessionValue(userId, new Date(), tokenVersion),
    {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      path: "/",
      maxAge: SESSION_TTL_SECONDS,
    }
  );
}

export function clearSessionCookie(res: NextResponse): void {
  res.cookies.set(SESSION_COOKIE_NAME, "", {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 0,
  });
}

export async function getSessionUser(
  req: NextRequest
): Promise<AuthenticatedUser | null> {
  const cookie = req.cookies.get(SESSION_COOKIE_NAME)?.value;
  if (!cookie) return null;

  const payload = verifySessionPayload(cookie);
  if (!payload) return null;

  const rows = await db
    .select({
      id: users.id,
      email: users.email,
      emailVerified: users.emailVerified,
      tokenVersion: users.tokenVersion,
      isEval: users.isEval,
      expiresAt: users.expiresAt,
    })
    .from(users)
    .where(eq(users.id, payload.uid))
    .limit(1);

  if (rows.length === 0) return null;
  const user = rows[0];
  if (user.tokenVersion !== payload.tv) return null;
  if (user.expiresAt && user.expiresAt.getTime() <= Date.now()) return null;

  return {
    userId: user.id,
    email: user.email,
    emailVerified: user.emailVerified,
    isEval: user.isEval,
  };
}

export async function createApiToken(
  userId: string,
  label?: string,
  expiresAt?: Date | null
): Promise<{ id: string; token: string; label: string | null; expiresAt: string | null }> {
  const rawToken = generateApiToken();
  const tokenHash = hashApiToken(rawToken);
  const [inserted] = await db
    .insert(apiTokens)
    .values({
      userId,
      label: label?.trim() || null,
      tokenHash,
      expiresAt: expiresAt ?? null,
    })
    .returning({
      id: apiTokens.id,
      label: apiTokens.label,
      expiresAt: apiTokens.expiresAt,
    });

  return {
    id: inserted.id,
    token: rawToken,
    label: inserted.label,
    expiresAt: inserted.expiresAt?.toISOString() ?? null,
  };
}

export async function revokeApiToken(
  userId: string,
  tokenId: string
): Promise<boolean> {
  const updated = await db
    .update(apiTokens)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(apiTokens.id, tokenId),
        eq(apiTokens.userId, userId),
        isNull(apiTokens.revokedAt)
      )
    )
    .returning({ id: apiTokens.id });
  return updated.length > 0;
}

export async function authenticateBearerToken(
  req: Request
): Promise<AuthenticatedUser | null> {
  const header = req.headers.get("authorization");
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) return null;

  const rawToken = match[1].trim();
  if (!rawToken) return null;
  const tokenHash = hashApiToken(rawToken);

  const rows = await db
    .select({
      userId: users.id,
      email: users.email,
      emailVerified: users.emailVerified,
      isEval: users.isEval,
      userExpiresAt: users.expiresAt,
      tokenExpiresAt: apiTokens.expiresAt,
      revokedAt: apiTokens.revokedAt,
    })
    .from(apiTokens)
    .innerJoin(users, eq(apiTokens.userId, users.id))
    .where(eq(apiTokens.tokenHash, tokenHash))
    .limit(1);

  if (rows.length === 0) return null;
  const row = rows[0];
  const now = Date.now();
  if (row.revokedAt) return null;
  if (row.tokenExpiresAt && row.tokenExpiresAt.getTime() <= now) return null;
  if (row.userExpiresAt && row.userExpiresAt.getTime() <= now) return null;

  return {
    userId: row.userId,
    email: row.email,
    emailVerified: row.emailVerified,
    isEval: row.isEval,
  };
}

export function isAllowedOrigin(
  req: Request,
  options?: { allowLocalhostInspector?: boolean }
): boolean {
  const origin = req.headers.get("origin");
  // Non-browser clients (MCP Inspector CLI, Cursor, eval harness) omit Origin.
  if (!origin) return true;

  let originUrl: URL;
  try {
    originUrl = new URL(origin);
  } catch {
    return false;
  }

  let requestOrigin: string | null = null;
  try {
    requestOrigin = new URL(req.url).origin;
  } catch {
    requestOrigin = null;
  }

  const allowed = new Set<string>();
  if (requestOrigin) allowed.add(requestOrigin);

  if (process.env.APP_URL) {
    try {
      allowed.add(new URL(process.env.APP_URL).origin);
    } catch {
      // Ignore malformed APP_URL.
    }
  }

  if (allowed.has(originUrl.origin)) return true;

  if (
    (process.env.NODE_ENV !== "production" || options?.allowLocalhostInspector) &&
    (originUrl.hostname === "localhost" || originUrl.hostname === "127.0.0.1")
  ) {
    return true;
  }

  return false;
}

const CITY_ALIASES: Record<string, string> = {
  bangalore: "bengaluru",
  blr: "bengaluru",
  bengaluru: "bengaluru",
  bombay: "mumbai",
  mumbai: "mumbai",
  madras: "chennai",
  chennai: "chennai",
  new_delhi: "delhi",
  ncr: "delhi",
  delhi: "delhi",
  hyd: "hyderabad",
  hyderabad: "hyderabad",
  poona: "pune",
  pune: "pune",
};

export function normalizeCityName(cityInput: string): string {
  const key = cityInput.trim().toLowerCase().replace(/[\s-]+/g, "_");
  return CITY_ALIASES[key] ?? cityInput.trim().toLowerCase();
}

export function getClientIp(req: Request): string {
  const forwarded = req.headers.get("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0].trim();
  return req.headers.get("x-real-ip") ?? "local";
}

export async function getCityDefaultCoords(
  cityInput: string
): Promise<{ city: string; lat: number; lng: number } | null> {
  const target = normalizeCityName(cityInput);
  const rows = await db
    .select({
      city: restaurants.city,
      lat: restaurants.lat,
      lng: restaurants.lng,
    })
    .from(restaurants);

  const matches = rows.filter((r) => r.city.toLowerCase() === target);
  if (matches.length === 0) return null;

  const lat = matches.reduce((sum, r) => sum + r.lat, 0) / matches.length;
  const lng = matches.reduce((sum, r) => sum + r.lng, 0) / matches.length;
  return {
    city: matches[0].city,
    lat: Number(lat.toFixed(5)),
    lng: Number(lng.toFixed(5)),
  };
}
