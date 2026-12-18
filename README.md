# Telegram Group Fiat Escrow Bot (NGN · Paystack · MySQL)

A Telegram bot that holds Naira in escrow for trades between strangers in Telegram groups.

- The buyer starts a deal in the group: `/escrow @seller 25000 iPhone 12 charger`.
- The seller accepts, and the bot creates a **Paystack Dedicated Virtual Account (DVA)** for that one deal.
- The buyer transfers to that account. A Paystack webhook marks the deal **FUNDED**.
- The seller delivers. The buyer releases the funds, and the bot sends a **Paystack transfer** to the seller's verified bank account.
- If something goes wrong, either party can raise a dispute. This freezes the funds, and an admin resolves it by releasing to the seller or refunding the buyer.

Stack: Node.js 20.12+, TypeScript (strict), grammY + conversations + runner, Express, Prisma 6 + MySQL 8, zod, pino.

---

## 1. Project layout

```
prisma/
  schema.prisma                 # MySQL models (BigInt Telegram IDs + kobo amounts)
  migrations/                   # initial SQL migration
src/
  config/env.ts                 # zod-validated environment
  db/prisma.ts                  # Prisma client
  services/paystack.ts          # banks, NUBAN resolve, recipients, customers, DVA, transfers, HMAC
  services/escrow.ts            # state machine, fees, row-locked transitions, audit log, webhook handling
  services/settings.ts          # PlatformSetting (fee, limits, pause)
  services/bankAccounts.ts      # bank list ordering + verified payout-bank saving (shared by chat & Mini App)
  bot/context.ts                # Bot instance + context types
  bot/index.ts                  # middleware, DM commands, error handling, command menus
  bot/conversations/onboarding.ts  # /setbank DM conversation
  bot/handlers/group.ts         # /escrow, /mydeals, /dispute, inline buttons
  bot/handlers/admin.ts         # admin middleware + management commands
  bot/cards.ts                  # deal card rendering, DM/admin helpers
  bot/notify.ts                 # webhook → Telegram notifications, dispute alerts
  server/webhooks.ts            # Express app: POST /webhooks/paystack, GET /health, /miniapp static, Telegram webhook
  server/miniappApi.ts          # /api/miniapp/* (initData-authenticated JSON API)
  index.ts                      # boots Express + bot, graceful shutdown
miniapp/                        # Telegram Mini App (React + Vite + TypeScript + Tailwind v4)
  src/App.tsx                   # navigation stack, startapp deep links, BackButton
  src/pages/DealsPage.tsx       # Home / My Deals
  src/pages/BankSetupPage.tsx   # bank picker, NUBAN auto-verify, native MainButton save
  src/pages/DealDetailPage.tsx  # deal summary, buyer payment box, activity timeline
  src/lib/telegram.ts           # WebApp init, haptics, MainButton/BackButton hooks
  src/lib/api.ts                # typed API client (sends X-Telegram-Init-Data)
```

## 2. Deal lifecycle

```
PENDING_ACCEPT ──accept──▶ AWAITING_PAYMENT ──charge.success (full)──▶ FUNDED ──mark delivered──▶ DELIVERED
      │                           │                                      │                            │
   decline                   cancel (no money yet)                        └──────── release (2-step) ──┤
      ▼                           ▼                                                                   ▼
  CANCELLED                   CANCELLED                                                          RELEASING ──transfer.success──▶ RELEASED

AWAITING_PAYMENT / FUNDED / DELIVERED ──raise dispute──▶ DISPUTED
DISPUTED ──/resolve_release──▶ RELEASING ──▶ RELEASED
DISPUTED ──/resolve_refund───▶ REFUNDING ──transfer.success──▶ REFUNDED
```

- Every transition runs in a MySQL transaction. The transaction first locks the deal row with `SELECT … FOR UPDATE`, then checks the current status, then writes a `DealEvent` audit row.
- **Fees** are calculated in kobo using BigInt arithmetic, with `fee_percent` read from `PlatformSetting` when the deal is created. By default the buyer pays the fee. Add `fee=seller` or `fee=split` to `/escrow` to change who pays. The platform keeps the fee: the buyer pays *amount + buyer's share of the fee*, and the seller receives *amount − seller's share of the fee*.
- **Underpayment:** the payment is recorded and the deal stays `AWAITING_PAYMENT`. The buyer and the admins are told how much is still owed. A top-up to the same account completes funding.
- **Late payment** (money arrives after a deal was cancelled): the deal moves to `DISPUTED` so an admin can refund it. If a payment arrives for a deal that is already funded, the admins are alerted.
- **Webhook idempotency:** each Paystack event is written to `ProcessedWebhook` (unique `event:reference`) in the same transaction as the deal update. Every `charge.success` is also re-verified with `GET /transaction/verify/:reference`.
- **Payout safety:** the transfer reference is saved *before* `POST /transfer` is called, so retrying with the same reference cannot pay twice. If a transfer fails or its result is unknown, the admins are alerted. `/retry_payout` checks the previous transfer with Paystack before it sends a new one.

## 3. Prerequisites

- Node.js **20.12+** (the app uses the built-in `process.loadEnvFile`).
- MySQL **8+**.
- A Paystack business account (NGN). To use it:
  - **Dedicated Virtual Accounts** must be enabled on your Paystack account. Contact Paystack support to enable them for live mode.
  - **Transfers** must be enabled. Turn **off** *Transfer OTP* (Dashboard → Settings → Preferences) so that payouts can run automatically.
  - Your Paystack balance needs to be funded. Paystack charges a fee on incoming DVA payments and on each outgoing transfer. The platform pays these fees out of its escrow fee, so set `fee_percent` high enough to cover them.

## 4. Setup

```bash
npm install                 # also runs `prisma generate`
cp .env.example .env        # then edit .env
```

### MySQL

```sql
CREATE DATABASE telegram_escrow CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER 'escrow'@'%' IDENTIFIED BY 'strong-password';
GRANT ALL PRIVILEGES ON telegram_escrow.* TO 'escrow'@'%';
-- `prisma migrate dev` needs to create a shadow database; for that, also grant:
GRANT CREATE, DROP ON *.* TO 'escrow'@'%';
```

Set `DATABASE_URL=mysql://escrow:strong-password@localhost:3306/telegram_escrow`, then run:

```bash
npx prisma migrate dev        # development: applies migrations (and creates new ones after schema changes)
# production:
npx prisma migrate deploy
```

Default platform settings (`fee_percent=2.0`, `min_deal_naira=500`, `max_deal_naira=5000000`, `escrow_paused=false`) are added automatically when the app starts.

### Run

```bash
npm run dev                   # development (tsx watch)
npm run typecheck             # tsc --noEmit
npm run build && npm start    # production (compiles to dist/)

npm run miniapp:install       # once: install Mini App dependencies
npm run build:all             # backend + Mini App (miniapp/dist, served at /miniapp/)
```

`GET /health` reports whether the database can be reached.

## 5. Telegram setup (@BotFather)


1. Open [@BotFather](https://t.me/BotFather) and send `/newbot`. Choose a name and a username, then copy the token into `BOT_TOKEN`.
2. `/setjoingroups` → select your bot → **Enable**, so the bot can be added to groups.
3. `/setprivacy` → select your bot. Two settings work:
   - **Enable** (command-only mode). This is fine as long as you **make the bot a group admin** (step 2 under "Adding the bot to a group"), because admin bots receive every message whatever the privacy setting. A non-admin bot in privacy mode is only guaranteed to receive `/command@YourBot`. It may miss a plain `/escrow`, for example when other bots are in the group.
   - **Disable**. The bot then receives all group messages even when it is not an admin. It ignores everything that is not a command or a button tap.
4. `/setcommands` is optional, because the bot sets its own command menus at startup (one for DMs, one for groups). To set them by hand, paste:
   ```
   escrow - Start a deal: @seller amount terms
   mydeals - Your active and recent deals
   setbank - Set your payout bank account (DM)
   profile - View your registered details (DM)
   dispute - Add details to a dispute
   activedeals - Open deals in this group (admins)
   help - How escrow works
   ```
5. Optionally use `/setdescription` and `/setuserpic` to add a description and profile picture.
6. Put your own numeric Telegram ID (you can get it from [@userinfobot](https://t.me/userinfobot)) in `ADMIN_TG_IDS`. Separate multiple admins with commas.

### Adding the bot to a group

1. Open the group → **Add members** → search for your bot's username → add it.
2. **Promote the bot to admin** (Group → Edit → Administrators → Add Admin). It needs no special rights beyond the defaults. Admin status lets the bot see every command and keeps it reliably able to post and edit its deal cards.
3. The bot posts a welcome message. Every **seller** must DM the bot once and run `/setbank` (or tap the "Register payout bank" button the bot shows) before they can be sold to.
4. Buyers start deals with `/escrow @seller <amount> <terms>`. They can also reply to the seller's message with `/escrow <amount> <terms>`.

> A buyer who has never opened a DM with the bot still gets the payment details in a pop-up alert. Ask buyers to press **Start** in the bot's DM first so they get the full details and notifications privately.

## 6. Paystack setup

1. Dashboard → **Settings → API Keys & Webhooks**:
   - Copy the **Secret Key** into `PAYSTACK_SECRET_KEY`.
   - Set the **Webhook URL** to `https://<your-domain>/webhooks/paystack` (separate URLs for test and live mode).
2. The bot handles these events: `charge.success`, `transfer.success`, `transfer.failed` and `transfer.reversed`.
3. Every request is checked with an HMAC-SHA512 signature (`x-paystack-signature`) computed over the raw request body. You can also set `PAYSTACK_ENFORCE_IP_WHITELIST=true` to accept only Paystack's IPs (52.31.139.75, 52.49.173.169, 52.214.14.220). Turn this on only if your reverse proxy forwards the client IP correctly; `trust proxy` is on.
4. `PAYSTACK_DVA_PREFERRED_BANK`: use `test-bank` with test keys, and `wema-bank` or `titan-paystack` with live keys.
5. For local testing, expose your server with a tunnel (for example `ngrok http 3000` or `cloudflared tunnel`) and use that HTTPS URL as the webhook URL. In test mode you can simulate a transfer into a DVA from the Paystack dashboard.

> **About DVA design.** The bot creates one Paystack customer per deal, using a synthetic email at `CUSTOMER_EMAIL_DOMAIN`, so that every deal gets its own account number. This lets each incoming transfer be matched to exactly one deal. When a deal is cancelled or refunded, its DVA is deactivated. Depending on your Paystack compliance tier, Paystack may require customer identity validation before it assigns DVAs. Confirm the requirements for live mode with Paystack.

## 7. Commands

### Users
| Where | Command | Description |
|---|---|---|
| DM | `/start` | Explains how escrow works. If no bank is registered yet, starts bank onboarding. |
| DM | `/setbank` | Shows a **🏦 Open Bank Setup** button that opens the Mini App bank form. **⌨️ Set up in chat instead** runs the chat version: choose a bank (popular banks or search) → enter 10-digit NUBAN → name check via Paystack → confirm. Either way, a Paystack transfer recipient and customer are created. |
| DM | `/profile` | Shows your registered payout bank (account number masked) |
| Group | `/escrow @seller <amount> <terms> [fee=buyer\|seller\|split]` | Create a deal |
| Any | `/mydeals` | Your active and recent deals, tagged `[BUYER]` or `[SELLER]`. In groups, the list is sent to you by DM. |
| Any | `/dispute ESC-1234 <details>` | Add your side of a dispute |
| DM | `/cancel` | Stop bank setup |

**Deal card buttons:** ✅ Accept Deal / ❌ Decline (seller) · 💳 Pay Now (buyer only; details are sent privately) · 🚫 Cancel Deal · 📦 Mark Delivered (seller) · 💸 Release Funds → ✅ Confirm Release (buyer) · 🚨 Raise Dispute (buyer or seller).

### Admins (`ADMIN_TG_IDS`)
| Command | Description |
|---|---|
| `/admin` | Interactive dashboard: total deals, active, disputed, payout issues, volume, fees earned, funds held. Has buttons to pause and resume escrow. |
| `/activedeals` | Open deals in the current group, or in all groups when used in DM. **Telegram group admins** can also use this command in their own group. |
| `/deal ESC-1234` | Full details of a deal: virtual account, payment and transfer references, and the complete audit log |
| `/resolve_release ESC-1234` | For a disputed deal: pays the seller and records the admin as resolver |
| `/resolve_refund ESC-1234 <account_no> <bank_code>` | For a disputed deal: checks the account, then refunds everything received to the buyer |
| `/retry_payout ESC-1234` | Retries a payout that failed or got stuck. It checks the previous transfer with Paystack first, so it never pays twice. |
| `/banks <name>` | Look up a Paystack bank code (for refunds) |
| `/setfee <percent>` | Set the platform fee (0–50%). Only new deals use the new fee. |
| `/setlimits <min_naira> <max_naira>` | Set the smallest and largest allowed deal amounts |
| `/pause` · `/unpause` | Emergency switch for creating and accepting new deals. Deals that are already funded can still be released or disputed. |
| `/ban <tgId\|@username>` · `/unban …` | Stop or allow a user creating or accepting deals |
| `/broadcast <message>` | Send an announcement to every group the bot is active in |

## 8. Telegram Mini App

The Mini App gives users an in-Telegram app for their deals, payout bank and payment details. It follows the user's light or dark Telegram theme, because the Tailwind colours are mapped to Telegram's `--tg-theme-*` CSS variables in `miniapp/src/index.css`.

| Screen | Opened by |
|---|---|
| **My Deals** (bank status banner; All / Buying / Selling / Disputed tabs; deal cards) | The bot's menu button, or any link without a `startapp` value |
| **Bank Setup** (searchable bank picker, NUBAN check that runs automatically, native MainButton to save) | `/setbank` → 🏦 Open Bank Setup (`?startapp=bank`) |
| **Deal Detail** (amounts, payment box for the buyer with a copy button, activity timeline that refreshes while a payment is pending) | 💳 Pay Now → 💳 Open Payment Screen in the DM (`?startapp=deal_<id>`) |

The Mini App only displays information. Deal actions (accept, deliver, release, dispute) stay on the group deal card.

### API (`/api/miniapp`)

Every request must carry the `X-Telegram-Init-Data` header (`Telegram.WebApp.initData`). The server checks it as follows:

1. It computes `secret = HMAC_SHA256("WebAppData", BOT_TOKEN)`.
2. It checks `hash` against an HMAC-SHA256 of the sorted data-check string, using a constant-time comparison.
3. It rejects an `auth_date` older than `MINIAPP_INITDATA_MAX_AGE` (default 3600 s).

| Endpoint | Purpose |
|---|---|
| `GET /me` | Creates or updates the user and returns their profile, saved bank, `hasVerifiedBank`, and counts of active and disputed deals |
| `GET /banks` | NGN banks from Paystack (cached for 6 hours). Popular banks come first; the full list is included for searching. |
| `POST /bank/resolve` `{bankCode, accountNumber}` | Paystack NUBAN lookup → `{accountName}` (limited to 15 requests per minute per user) |
| `POST /bank/save` `{bankCode, bankName, accountNumber, accountName}` | Checks the account with Paystack again on the server, then creates the Paystack recipient and customer, saves to MySQL and sends a confirmation DM. The bank name and account name always come from Paystack, never from the client. |
| `GET /deals` | The user's deals, newest first, with their role, Naira amounts, status and the 3 most recent events. Virtual account details are included only for the buyer. |
| `GET /deals/:id` | One deal with its full timeline, visible only to its buyer, its seller or an admin. Anyone else gets a 404. |

### Hosting (one origin)

The backend serves the built app at `${PUBLIC_BASE_URL}/miniapp/`, and its API is on the same origin, so no CORS setup is needed.

```bash
npm run miniapp:install && npm run miniapp:build    # → miniapp/dist
# .env
MINIAPP_URL=https://escrow.example.com/miniapp/
```

When `MINIAPP_URL` is set, the bot:
- sets the private-chat **menu button** to open the Mini App
- shows a **🏦 Open Bank Setup** button for `/setbank` and `/start`
- adds a **💳 Open Payment Screen** button to the buyer's Pay Now and "seller accepted" DMs.

If `MINIAPP_URL` is not set, everything falls back to the chat flows.

Telegram only allows `web_app` buttons in private chats. That is why the payment-screen button appears in the buyer's DM and not on the group card.

**Optional: `t.me` deep links.** To make links like `https://t.me/<bot>?startapp=deal_<id>` open the Mini App directly, configure a main Mini App in @BotFather: **/mybots → your bot → Bot Settings → Configure Mini App → Enable Mini App**, and enter `MINIAPP_URL`. The app reads the parameter from both `start_param` and the `?startapp=` query string, so both kinds of link work.

**Hosting the frontend elsewhere** (for example on a CDN):
1. Build with `VITE_BASE=/` and `VITE_API_BASE=https://your-backend`.
2. Set `MINIAPP_URL` to the frontend's URL.

The API automatically allows CORS from the origin in `MINIAPP_URL`.

### Local development

1. Run the backend on port 3000 (`npm run dev`).
2. Run `npm run miniapp:dev` (Vite on port 5173; it forwards `/api` to the backend).
3. Telegram needs an HTTPS URL, so expose Vite with a tunnel (`cloudflared tunnel --url http://localhost:5173` or `ngrok http 5173`).
4. Set `MINIAPP_URL=https://<tunnel>/miniapp/` and restart the bot.
5. Open the bot in Telegram and tap the menu button.

Outside Telegram, the app shows an "Open in Telegram" screen, because it cannot authenticate without `initData`.

## 9. Production notes

- Run **one instance** with long polling (the default), or set `TELEGRAM_USE_WEBHOOK=true` with `PUBLIC_BASE_URL` so Telegram sends updates to `/telegram/webhook`. Deal correctness does not depend on a single instance, because state changes are protected by database row locks and webhook idempotency. However, two things are kept only in process memory: the state of a `/setbank` conversation that is in progress, and the lock that handles double-taps on a deal's buttons. To run several instances, give the conversations plugin a shared storage adapter (for example Redis).
- Use a process manager (systemd, pm2 or Docker). On SIGINT or SIGTERM the bot stops polling, closes the HTTP server and disconnects Prisma before exiting.
- Put the server behind HTTPS (Paystack requires HTTPS webhook URLs).
- Set `NODE_ENV=production` to get JSON logs. In logs, account numbers and secrets are redacted.
- Keep an eye on the `/admin` dashboard's **Payout issues** count, and on admin DMs for underpaid, unmatched or late payments.
- Back up MySQL regularly. `deal_events` is your audit trail.
