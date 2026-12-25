import { createHmac, timingSafeEqual } from "node:crypto";
import { and, eq } from "drizzle-orm";
import nodemailer from "nodemailer";
import { db } from "@/db";
import { emailOutbox, orderItems, orders, restaurants, users } from "@/db/schema";

const MAX_ATTEMPTS = 3;
const VERIFY_TTL_SECONDS = 24 * 60 * 60;

export function stripCrlf(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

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
    // Short timeouts so SMTP issues never stall serverless order responses.
    connectionTimeout: 5000,
    greetingTimeout: 5000,
    socketTimeout: 8000,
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
  const safeRecipient = stripCrlf(email);

  try {
    await transporter.sendMail({
      from: `Twiggy Genie <${stripCrlf(process.env.SMTP_USER ?? "")}>`,
      to: safeRecipient,
      subject: "Verify your Twiggy Genie email",
      text: `Welcome to Twiggy Genie!\n\nVerify your email address:\n${verifyUrl}\n\nThis link expires in 24 hours.`,
      html: `<p>Welcome to Twiggy Genie!</p><p><a href="${escapeHtml(verifyUrl)}">Verify your email address</a></p><p>This link expires in 24 hours.</p>`,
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
  if (row.toEmail.toLowerCase().endsWith(".test")) return "skipped";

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

  const [orderRows, itemRows] = await Promise.all([
    db.select().from(orders).where(eq(orders.id, orderId)).limit(1),
    db.select().from(orderItems).where(eq(orderItems.orderId, orderId)),
  ]);
  if (orderRows.length === 0) return "skipped";
  const order = orderRows[0];

  const [restRows, userRows] = await Promise.all([
    db
      .select({ name: restaurants.name, city: restaurants.city })
      .from(restaurants)
      .where(eq(restaurants.id, order.restaurantId))
      .limit(1),
    db
      .select({ emailVerified: users.emailVerified, email: users.email })
      .from(users)
      .where(eq(users.id, order.userId))
      .limit(1),
  ]);

  const restName = stripCrlf(restRows[0]?.name ?? order.restaurantId);
  const address = stripCrlf(order.address);
  const emailVerified = Boolean(userRows[0]?.emailVerified);
  const loginEmail = stripCrlf(userRows[0]?.email ?? row.toEmail);
  const trackingUrl = `${getAppUrl()}/?order=${encodeURIComponent(order.id)}`;

  const verifyUrl = !emailVerified
    ? `${getAppUrl()}/api/auth/verify?token=${encodeURIComponent(
        createEmailVerifyToken(order.userId, loginEmail)
      )}`
    : null;

  const itemLinesText = itemRows
    .map(
      (i) =>
        `- ${i.quantity}× ${stripCrlf(i.name)} (${stripCrlf(i.dishId)}): ₹${i.price * i.quantity}`
    )
    .join("\n");

  const itemLinesHtml = itemRows
    .map(
      (i) =>
        `<li>${i.quantity}&times; ${escapeHtml(stripCrlf(i.name))} (<code>${escapeHtml(stripCrlf(i.dishId))}</code>): &#8377;${i.price * i.quantity}</li>`
    )
    .join("");

  const textBody = [
    `Your Twiggy Genie order is placed!`,
    ``,
    `Order ID: ${order.id}`,
    `Restaurant: ${restName}`,
    `Items:`,
    itemLinesText,
    ``,
    `Total: ₹${order.total}`,
    `Delivery Address: ${address}`,
    `Estimated ETA: ~${order.etaMinutes} minutes`,
    `Track your order: ${trackingUrl}`,
    ...(verifyUrl
      ? [``, `Please verify your email address: ${verifyUrl}`]
      : []),
  ].join("\n");

  const htmlBody = [
    `<h2>Your Twiggy Genie order is placed!</h2>`,
    `<p><strong>Order ID:</strong> ${escapeHtml(order.id)}<br/>`,
    `<strong>Restaurant:</strong> ${escapeHtml(restName)}<br/>`,
    `<strong>Total:</strong> &#8377;${order.total}<br/>`,
    `<strong>Delivery Address:</strong> ${escapeHtml(address)}<br/>`,
    `<strong>Estimated ETA:</strong> ~${order.etaMinutes} minutes</p>`,
    `<ul>${itemLinesHtml}</ul>`,
    `<p><a href="${escapeHtml(trackingUrl)}">Track your order live</a></p>`,
    ...(verifyUrl
      ? [
          `<p style="color:#92400e;">Please verify your email: <a href="${escapeHtml(verifyUrl)}">Click here to verify</a></p>`,
        ]
      : []),
  ].join("");

  const subject = stripCrlf(`Order confirmed · ${restName} · ₹${order.total}`);

  let lastError = "";
  for (let attempt = row.attempts + 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      await transporter.sendMail({
        from: `Twiggy Genie <${stripCrlf(process.env.SMTP_USER ?? "")}>`,
        to: loginEmail,
        subject,
        text: textBody,
        html: htmlBody,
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
          verified: emailVerified,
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
