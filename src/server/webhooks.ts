import fs from "node:fs";
import path from "node:path";
import express, { type Request, type Response } from "express";
import { webhookCallback } from "grammy";
import { z } from "zod";
import { env } from "../config/env";
import { prisma } from "../db/prisma";
import { bot } from "../bot/context";
import { onChargeOutcome, onRefundOutcome } from "../bot/notify";
import { handleChargeSuccess, handleRefundEvent, isEscrowReference } from "../services/escrow";
import { PAYSTACK_WEBHOOK_IPS, verifyWebhookSignature } from "../services/paystack";
import { logger } from "../utils/logger";
import { miniappRouter } from "./miniappApi";

/** Built Mini App (miniapp/dist), resolved from both src/server and dist/server. */
const MINIAPP_DIST = path.resolve(__dirname, "../../miniapp/dist");

const EventSchema = z.object({
  event: z.string(),
  data: z.record(z.string(), z.unknown()),
});

const ChargeSchema = z.object({
  reference: z.string().min(1),
  amount: z.number().int().nonnegative(),
  currency: z.string().optional(),
  status: z.string().optional(),
  metadata: z.unknown().optional(),
});

/** The transaction reference an event is about (refund events nest it). */
function eventReference(data: Record<string, unknown>): string | null {
  const direct = data["transaction_reference"] ?? data["reference"];
  if (typeof direct === "string") return direct;
  const tx = data["transaction"];
  if (tx && typeof tx === "object" && typeof (tx as Record<string, unknown>)["reference"] === "string") {
    return (tx as Record<string, string>)["reference"]!;
  }
  return null;
}

/**
 * Paystack has one webhook URL per account. Events that are not escrow payments are passed on,
 * byte-for-byte with the original signature, to the app that used the URL before (e.g. a WooCommerce store).
 * Returns the HTTP status to give Paystack: a failure makes Paystack retry, so nothing is lost.
 */
async function forwardEvent(raw: Buffer, signature: string, event: string): Promise<number> {
  const target = env.PAYSTACK_WEBHOOK_FORWARD_URL;
  if (!target) return 200;
  try {
    const r = await fetch(target, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-paystack-signature": signature },
      body: new Uint8Array(raw),
      signal: AbortSignal.timeout(20_000),
    });
    if (r.ok) return 200;
    logger.warn({ event, status: r.status }, "Forwarded Paystack webhook was rejected by the forward URL");
    return 502;
  } catch (err) {
    logger.warn({ event, err: (err as Error).message }, "Could not forward Paystack webhook");
    return 502;
  }
}

const PAY_DONE_HTML = (botLink: string) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Payment received</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;background:#f4f4f5;color:#18181b}
main{background:#fff;border-radius:16px;padding:32px 24px;max-width:360px;text-align:center;box-shadow:0 1px 3px rgba(0,0,0,.1)}
a{display:inline-block;margin-top:16px;background:#2481cc;color:#fff;text-decoration:none;padding:12px 20px;border-radius:12px;font-weight:600}</style></head>
<body><main><div style="font-size:48px">✅</div><h1 style="font-size:20px">Payment submitted</h1>
<p>Return to Telegram. The deal updates to <b>FUNDED</b> as soon as Paystack confirms your payment, usually within a minute.</p>
<a href="${botLink}">Back to Telegram</a></main></body></html>`;

function background(label: string, fn: () => Promise<void>) {
  fn().catch((err) => logger.error({ err }, `Background task failed: ${label}`));
}

export function createServer() {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", true);

  app.get("/health", async (_req: Request, res: Response) => {
    try {
      await prisma.$queryRaw`SELECT 1`;
      res.json({ status: "ok", db: "up", time: new Date().toISOString() });
    } catch {
      res.status(503).json({ status: "degraded", db: "down" });
    }
  });

  // Paystack webhook — raw body is required for the HMAC-SHA512 signature check.
  // Opening the webhook URL in a browser confirms it is live (Paystack itself only sends POST).
  app.get("/webhooks/paystack", (_req: Request, res: Response) => {
    res
      .type("text/plain")
      .send(
        `Paystack webhook endpoint is live (${env.PAYSTACK_SECRET_KEY.startsWith("sk_live_") ? "LIVE" : "TEST"} mode).\n` +
          "Paystack sends POST requests here, signed with your secret key.\n" +
          "Set this exact URL in Paystack Dashboard → Settings → API Keys & Webhooks → Webhook URL.",
      );
  });

  app.post("/webhooks/paystack", express.raw({ type: "*/*", limit: "1mb" }), async (req: Request, res: Response) => {
    if (env.PAYSTACK_ENFORCE_IP_WHITELIST && !PAYSTACK_WEBHOOK_IPS.includes(req.ip ?? "")) {
      logger.warn({ ip: req.ip }, "Paystack webhook from non-whitelisted IP");
      res.sendStatus(401);
      return;
    }
    const raw = req.body as Buffer;
    if (!Buffer.isBuffer(raw) || !verifyWebhookSignature(raw, req.header("x-paystack-signature"))) {
      logger.warn({ ip: req.ip }, "Invalid Paystack webhook signature");
      res.sendStatus(401);
      return;
    }

    let parsed: z.infer<typeof EventSchema>;
    try {
      parsed = EventSchema.parse(JSON.parse(raw.toString("utf8")));
    } catch {
      res.sendStatus(400);
      return;
    }
    const { event, data } = parsed;
    const reference = eventReference(data);
    const log = logger.child({ event, reference });

    // Not ours: pass it on to the previous webhook owner (if configured) and stop.
    if (!isEscrowReference(reference)) {
      const status = await forwardEvent(raw, req.header("x-paystack-signature")!, event);
      log.debug({ status }, "Non-escrow Paystack event");
      res.sendStatus(status);
      return;
    }

    try {
      switch (event) {
        case "charge.success": {
          const charge = ChargeSchema.parse(data);
          const outcome = await handleChargeSuccess(charge);
          log.info({ outcome: outcome.kind }, "charge.success processed");
          background("charge notify", () => onChargeOutcome(outcome));
          break;
        }
        case "refund.pending":
        case "refund.processing":
        case "refund.processed":
        case "refund.failed": {
          const outcome = await handleRefundEvent(event, reference);
          log.info({ outcome: outcome.kind }, `${event} processed`);
          background("refund notify", () => onRefundOutcome(outcome));
          break;
        }
        default:
          log.debug("Ignoring Paystack event");
      }
      res.sendStatus(200);
    } catch (err) {
      // Non-200 makes Paystack retry later; idempotency guarantees no double-processing.
      log.error({ err }, "Paystack webhook processing failed");
      res.sendStatus(500);
    }
  });

  // Where Paystack sends the buyer after checkout.
  app.get("/pay/done", (_req: Request, res: Response) => {
    const username = bot.isInited() ? bot.botInfo.username : null;
    res.type("html").setHeader("Cache-Control", "no-store");
    res.send(PAY_DONE_HTML(username ? `https://t.me/${username}` : "tg://resolve"));
  });

  // Telegram Mini App: authenticated JSON API + static frontend (single origin).
  app.use("/api/miniapp", miniappRouter());
  if (fs.existsSync(path.join(MINIAPP_DIST, "index.html"))) {
    app.use(
      "/miniapp",
      express.static(MINIAPP_DIST, {
        index: "index.html",
        setHeaders: (res, file) => {
          // Hashed assets are immutable; index.html must always be revalidated.
          res.setHeader("Cache-Control", file.endsWith(".html") ? "no-cache" : "public, max-age=31536000, immutable");
        },
      }),
    );
    logger.info({ dir: MINIAPP_DIST }, "Serving Mini App at /miniapp/");
  } else {
    logger.warn("miniapp/dist not found — build it with `npm run miniapp:build` to serve the Mini App at /miniapp/");
  }

  if (env.TELEGRAM_USE_WEBHOOK) {
    app.post(
      "/telegram/webhook",
      express.json({ limit: "2mb" }),
      webhookCallback(bot, "express", { secretToken: env.TELEGRAM_WEBHOOK_SECRET, timeoutMilliseconds: 55_000, onTimeout: "return" }),
    );
  }

  app.use((_req: Request, res: Response) => {
    res.sendStatus(404);
  });

  return app;
}
