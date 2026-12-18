import fs from "node:fs";
import path from "node:path";
import express, { type Request, type Response } from "express";
import { webhookCallback } from "grammy";
import { z } from "zod";
import { env } from "../config/env";
import { prisma } from "../db/prisma";
import { bot } from "../bot/context";
import { onChargeOutcome, onTransferOutcome } from "../bot/notify";
import { handleChargeSuccess, handleTransferEvent } from "../services/escrow";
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
  channel: z.string().optional(),
  authorization: z
    .object({ receiver_bank_account_number: z.string().nullish(), channel: z.string().optional() })
    .passthrough()
    .nullish(),
  metadata: z.union([z.object({ receiver_account_number: z.string().optional() }).passthrough(), z.string(), z.null()]).optional(),
  customer: z.object({ customer_code: z.string().optional() }).passthrough().nullish(),
});

const TransferSchema = z.object({
  reference: z.string().min(1),
  transfer_code: z.string().optional(),
  status: z.string().optional(),
});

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
    const log = logger.child({ event, reference: data["reference"] });

    try {
      switch (event) {
        case "charge.success": {
          const charge = ChargeSchema.parse(data);
          const outcome = await handleChargeSuccess(charge);
          log.info({ outcome: outcome.kind }, "charge.success processed");
          background("charge notify", () => onChargeOutcome(outcome));
          break;
        }
        case "transfer.success":
        case "transfer.failed":
        case "transfer.reversed": {
          const transfer = TransferSchema.parse(data);
          const outcome = await handleTransferEvent(event, transfer);
          log.info({ outcome: outcome.kind }, `${event} processed`);
          background("transfer notify", () => onTransferOutcome(outcome));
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
