import { createHmac, timingSafeEqual } from "node:crypto";
import { and, eq } from "drizzle-orm";
import nodemailer from "nodemailer";
import { db } from "@/db";
import { emailOutbox, orderItems, orders, restaurants } from "@/db/schema";

const MAX_ATTEMPTS = 3;
const VERIFY_TTL_SECONDS = 24 * 60 * 60;

function getAuthSecret(): string {
  const secret = process.env.AUTH_SECRET;
  if (!secret || secret.length < 16) {
    throw new Error("AUTH_SECRET must be set (minimum 16 characters)");
  }
  return secret;
}

function sign(value: string): string {
  return createHmac("sha256", getAuthSecret()).update(value).digest("base64url");
}

export function createEmailVerifyToken(
  userId: string,
  email: string,
  now: Date = new Date()
): string {
  const exp = Math.floor(now.getTime() / 1000) + VERIFY_TTL_SECONDS;
  const payload = Buffer.from(
    JSON.stringify({ uid: userId, email: email.toLowerCase(), exp })
  ).toString("base64url");
  return `${payload}.${sign(payload)}`;
}

export function parseEmailVerifyToken(
  token: string,
  now: Date = new Date()
): { userId: string; email: string } | null {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  if (!payload || !sig) return null;

  let expected: string;
  try {
    expected = sign(payload);
  } catch {
    return null;
  }

  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;

  try {
    const parsed = JSON.parse(
      Buffer.from(payload, "base64url").toString("utf8")
    ) as { uid?: unknown; email?: unknown; exp?: unknown };
    if (
      typeof parsed.uid !== "string" ||
      typeof parsed.email !== "string" ||
      typeof parsed.exp !== "number"
    ) {
      return null;
    }
    if (parsed.exp <= Math.floor(now.getTime() / 1000)) return null;
    return { userId: parsed.uid, email: parsed.email };
  } catch {
    return null;
  }
}

function getTransporter() {
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  if (!user || !pass) return null;

  const host = process.env.SMTP_HOST || "smtp.gmail.com";
  const port = Number(process.env.SMTP_PORT || 465);
  return nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    auth: { user, pass },
  });
}

function getAppUrl(): string {
  return (process.env.APP_URL || "http://localhost:3000").replace(/\/$/, "");
}

export async function sendVerificationEmail(
  userId: string,
  email: string
): Promise<boolean> {
  const transporter = getTransporter();
  if (!transporter) {
    console.log(
      JSON.stringify({
        type: "email_verification_skipped",
        ts: new Date().toISOString(),
        user_id: userId,
        reason: "SMTP not configured",
      })
    );
    return false;
  }

  const token = createEmailVerifyToken(userId, email);
  const verifyUrl = `${getAppUrl()}/api/auth/verify?token=${encodeURIComponent(token)}`;

  try {
    await transporter.sendMail({
      from: `Twiggy Genie <${process.env.SMTP_USER}>`,
      to: email,
      subject: "Verify your Twiggy Genie email",
      text: `Welcome to Twiggy Genie!\n\nVerify your email to receive order confirmation emails:\n${verifyUrl}\n\nThis link expires in 24 hours.`,
    });
    return true;
  } catch (err) {
    console.error(
      JSON.stringify({
        type: "email_verification_failed",
        ts: new Date().toISOString(),
        user_id: userId,
        error: err instanceof Error ? err.message : String(err),
      })
    );
    return false;
  }
}

export async function sendOrderConfirmationEmail(
  orderId: string
): Promise<"sent" | "skipped" | "failed"> {
  const outboxRows = await db
    .select()
    .from(emailOutbox)
    .where(eq(emailOutbox.orderId, orderId))
    .limit(1);

  if (outboxRows.length === 0) return "skipped";
  const row = outboxRows[0];

  // Exactly one email per order (E4).
  if (row.state === "sent") return "sent";
  if (row.state === "skipped" || !row.toEmail) return "skipped";

  const transporter = getTransporter();
  if (!transporter) {
    console.log(
      JSON.stringify({
        type: "order_email_skipped",
        ts: new Date().toISOString(),
        order_id: orderId,
        reason: "SMTP not configured",
      })
    );
    return "skipped";
  }

  const orderRows = await db
    .select()
    .from(orders)
    .where(eq(orders.id, orderId))
    .limit(1);
  if (orderRows.length === 0) return "skipped";
  const order = orderRows[0];

  const restRows = await db
    .select({ name: restaurants.name, city: restaurants.city })
    .from(restaurants)
    .where(eq(restaurants.id, order.restaurantId))
    .limit(1);
  const items = await db
    .select()
    .from(orderItems)
    .where(eq(orderItems.orderId, orderId));

  const restName = restRows[0]?.name ?? order.restaurantId;
  const trackingUrl = `${getAppUrl()}/?order=${encodeURIComponent(order.id)}`;
  const itemLines = items
    .map((i) => `- ${i.quantity}× ${i.name} (${i.dishId}): ₹${i.price * i.quantity}`)
    .join("\n");

  const textBody = [
    `Your Twiggy Genie order is placed!`,
    ``,
    `Order ID: ${order.id}`,
    `Restaurant: ${restName}`,
    `Items:`,
    itemLines,
    ``,
    `Total: ₹${order.total}`,
    `Delivery Address: ${order.address}`,
    `Estimated ETA: ~${order.etaMinutes} minutes`,
    `Track your order: ${trackingUrl}`,
  ].join("\n");

  let lastError = "";
  for (let attempt = row.attempts + 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      await transporter.sendMail({
        from: `Twiggy Genie <${process.env.SMTP_USER}>`,
        to: row.toEmail,
        subject: `Order confirmed · ${restName} · ₹${order.total}`,
        text: textBody,
      });

      await db
        .update(emailOutbox)
        .set({
          state: "sent",
          attempts: attempt,
          lastError: null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(emailOutbox.id, row.id),
            eq(emailOutbox.orderId, orderId)
          )
        );

      console.log(
        JSON.stringify({
          type: "order_email_sent",
          ts: new Date().toISOString(),
          order_id: orderId,
          attempt,
        })
      );
      return "sent";
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      await db
        .update(emailOutbox)
        .set({
          state: attempt >= MAX_ATTEMPTS ? "failed" : "pending",
          attempts: attempt,
          lastError,
          updatedAt: new Date(),
        })
        .where(eq(emailOutbox.id, row.id));
    }
  }

  console.error(
    JSON.stringify({
      type: "order_email_failed",
      ts: new Date().toISOString(),
      order_id: orderId,
      error: lastError,
    })
  );
  return "failed";
}
