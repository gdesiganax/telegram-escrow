import pino from "pino";
import { env } from "../config/env";

export const logger = pino({
  level: env.LOG_LEVEL,
  base: { service: "telegram-escrow" },
  redact: {
    paths: ["*.authorization", "*.headers.authorization", "*.secret", "*.token", "*.accountNumber", "*.account_number"],
    censor: "[redacted]",
  },
  ...(env.NODE_ENV === "development"
    ? { transport: { target: "pino-pretty", options: { colorize: true, translateTime: "SYS:standard" } } }
    : {}),
});
