import type { Server } from "node:http";
import { run, type RunnerHandle } from "@grammyjs/runner";
import { env } from "./config/env";
import { prisma } from "./db/prisma";
import { buildBot, refreshPersistentLaunchers, registerCommands } from "./bot";
import { flushMemberWelcomes } from "./bot/memberWelcome";
import { startServiceOfferRepostScheduler } from "./bot/serviceOffers";
import { createServer } from "./server/webhooks";
import { ensureDefaultSettings } from "./services/settings";
import { logger } from "./utils/logger";

async function main() {
  await prisma.$connect();
  await ensureDefaultSettings();
  logger.info("Database connected");

  const bot = buildBot();
  await bot.init();
  logger.info({ username: bot.botInfo.username }, "Bot initialised");
  await registerCommands().catch((err) => logger.warn({ err }, "setMyCommands failed"));
  await refreshPersistentLaunchers().catch((err) => logger.warn({ err }, "Could not refresh persistent launchers"));
  const stopServiceOfferReposts = startServiceOfferRepostScheduler();

  const app = createServer();
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(env.PORT, () => resolve(s));
  });
  logger.info({ port: env.PORT }, "HTTP server listening (GET /health, POST /webhooks/paystack)");

  let runner: RunnerHandle | undefined;
  // chat_member: join events (only delivered while the bot is a group admin; also works when
  // "hide join messages" is on, where the new_chat_members service message never arrives).
  const allowedUpdates = ["message", "callback_query", "inline_query", "my_chat_member", "chat_member"] as const;
  if (env.TELEGRAM_USE_WEBHOOK) {
    const url = `${env.PUBLIC_BASE_URL!.replace(/\/$/, "")}/telegram/webhook`;
    await bot.api.setWebhook(url, { secret_token: env.TELEGRAM_WEBHOOK_SECRET, allowed_updates: [...allowedUpdates] });
    logger.info({ url }, "Telegram webhook set");
  } else {
    await bot.api.deleteWebhook();
    // Concurrent long polling (updates from the same chat/user stay ordered — see buildBot).
    runner = run(bot, { runner: { fetch: { allowed_updates: [...allowedUpdates] } } });
    logger.info("Telegram long polling started");
  }

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, "Shutting down…");
    const force = setTimeout(() => {
      logger.error("Forced exit after timeout");
      process.exit(1);
    }, 15_000);
    force.unref();
    try {
      if (runner?.isRunning()) await runner.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await flushMemberWelcomes().catch(() => undefined);
      stopServiceOfferReposts();
      await prisma.$disconnect();
      logger.info("Shutdown complete");
      process.exit(0);
    } catch (err) {
      logger.error({ err }, "Error during shutdown");
      process.exit(1);
    }
  };
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("unhandledRejection", (err) => logger.error({ err }, "Unhandled promise rejection"));
}

main().catch(async (err) => {
  logger.fatal({ err }, "Fatal startup error");
  await prisma.$disconnect().catch(() => undefined);
  process.exit(1);
});
