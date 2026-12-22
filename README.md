# Telegram Group Fiat Escrow Bot (NGN · Paystack · MySQL)

A Telegram bot that holds Naira in escrow for trades between strangers in Telegram groups.

- **No commands needed.** Everyone in the group uses the **🛡 Open Escrow** button, which stays under the message box, to open the Mini App. There they create deals, set up their payout bank, pay, release, or report a problem. Slash commands still work for anyone who prefers them.
- Example use: **booking a service**. The buyer pays the transport fee into escrow instead of paying the seller directly. If the seller doesn't come, the buyer reports it and gets the money back. If they come, the buyer releases the money to them.
- **Buyer protection window:** once a buyer has paid, they can't report a problem (their way to cancel and get a refund) for **24 hours**, so an order already in progress can't be cancelled on the spot. They can still release at any time, and sellers and admins are never locked. Change the hours in **Admin Panel → Settings → Buyer protection window** (0 = no wait).
- **No command list at the message box.** In private chats the menu button opens the Mini App; in groups the **🛡 Open Escrow** keyboard button does. Typed commands still work.
- **New members get short tips** when they join: set your payout bank, post your service with a price, and always use escrow.
- The buyer creates a deal in the app (or with `/escrow @seller 25000 transport fee`), and the bot posts the deal card in the group.
- The seller accepts, and the buyer gets a **Paystack checkout link** (card, bank transfer or USSD). The money lands in your Paystack balance and Paystack settles it to your bank on its normal schedule.
- A Paystack webhook marks the deal **FUNDED**.
- The seller delivers and the buyer releases the funds. The deal then waits for **you (or an admin you trust) to pay the seller** from your bank and tap **Mark seller paid** in the Admin Panel.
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
  services/paystack.ts          # banks, NUBAN resolve, checkout, verify, refunds, HMAC
  services/admins.ts            # owner/admin permissions, grants, audit log
  server/adminApi.ts            # Admin Panel API (/api/miniapp/admin)
  services/escrow.ts            # state machine, fees, row-locked transitions, audit log, webhook handling
  services/settings.ts          # PlatformSetting (fee, limits, pause)
  services/bankAccounts.ts      # bank list ordering + verified payout-bank saving (shared by chat & Mini App)
  bot/context.ts                # Bot instance + context types
  bot/index.ts                  # middleware, DM commands, error handling, command menus
  bot/conversations/onboarding.ts  # /setbank DM conversation
  bot/handlers/group.ts         # /escrow, /mydeals, /dispute, inline buttons
  bot/handlers/admin.ts         # admin middleware + management commands
  bot/cards.ts                  # deal card rendering, DM/admin helpers
  bot/dealActions.ts            # shared deal actions (used by group buttons AND the Mini App)
  bot/links.ts                  # signed group tokens + t.me Mini App links
  bot/memberWelcome.ts          # short tips for people who join a group
  bot/notify.ts                 # webhook → Telegram notifications, dispute alerts
  server/webhooks.ts            # Express app: POST /webhooks/paystack, GET /health, /miniapp static, Telegram webhook
  server/miniappApi.ts          # /api/miniapp/* (initData-authenticated JSON API)
  index.ts                      # boots Express + bot, graceful shutdown
miniapp/                        # Telegram Mini App (React + Vite + TypeScript + Tailwind v4)
  src/App.tsx                   # navigation stack, startapp deep links, BackButton
  src/pages/DealsPage.tsx       # Home / My Deals
  src/pages/BankSetupPage.tsx   # bank picker, NUBAN auto-verify, native MainButton save
  src/pages/NewDealPage.tsx     # create a deal: group, seller, amount, what it's for, who pays the fee
  src/pages/DealDetailPage.tsx  # deal summary, buyer payment box, accept/deliver/release/dispute, timeline
  src/components/PartyActions.tsx  # buyer/seller action buttons
  src/lib/telegram.ts           # WebApp init, haptics, MainButton/BackButton hooks
  src/lib/api.ts                # typed API client (sends X-Telegram-Init-Data)
```

## 2. Deal lifecycle

```
PENDING_ACCEPT ──accept──▶ AWAITING_PAYMENT ──charge.success (full)──▶ FUNDED ──mark delivered──▶ DELIVERED
      │                           │                                      │                            │
   decline                   cancel (no money yet)                        └──────── release (2-step) ──┤
      ▼                           ▼                                                                   ▼
  CANCELLED                   CANCELLED                                       RELEASING (payout pending) ──admin: Mark seller paid──▶ RELEASED

AWAITING_PAYMENT / FUNDED / DELIVERED ──raise dispute / admin freeze──▶ DISPUTED
DISPUTED ──admin: Release to seller──▶ RELEASING ──Mark seller paid──▶ RELEASED
DISPUTED ──admin: Refund buyer──▶ REFUNDING ──Paystack refund (refund.processed) or Mark refunded──▶ REFUNDED
```

- Every transition runs in a MySQL transaction. The transaction first locks the deal row with `SELECT … FOR UPDATE`, then checks the current status, then writes a `DealEvent` audit row.
- **Fees** are calculated in kobo using BigInt arithmetic, with `fee_percent` read from `PlatformSetting` when the deal is created. By default the buyer pays the fee. Add `fee=seller` or `fee=split` to `/escrow` to change who pays. The platform keeps the fee: the buyer pays *amount + buyer's share of the fee*, and the seller receives *amount − seller's share of the fee*.
- **Underpayment:** the payment is recorded and the deal stays `AWAITING_PAYMENT`. The buyer and the admins are told how much is still owed; the next 💳 Pay Now creates a checkout link for the remainder.
- **Late payment** (money arrives after a deal was cancelled): the deal moves to `DISPUTED` so an admin can refund it. If a payment arrives for a deal that is already funded, the admins are alerted.
- **Webhook idempotency:** each Paystack event is written to `ProcessedWebhook` (unique `event:reference`) in the same transaction as the deal update. Every `charge.success` is also re-verified with `GET /transaction/verify/:reference`.
- **Manual payouts:** the bot never moves money out of Paystack. When a deal is released, admins with the *payouts* permission get a DM with the amount and the seller's verified bank details. After paying, they mark it paid (with an optional transfer reference), which completes the deal and notifies the seller and the group.
- **Shared Paystack account:** escrow checkouts use references starting with `esc_`. Every other webhook event is forwarded unchanged (same body, same signature) to `PAYSTACK_WEBHOOK_FORWARD_URL`, so an existing store on the same Paystack account keeps working.

## 3. Prerequisites

- Node.js **20.12+** (the app uses the built-in `process.loadEnvFile`).
- MySQL **8+**.
- A Paystack business account (NGN). To use it:
  - No special Paystack features are needed: standard checkout and webhooks only (no Dedicated Virtual Accounts, no Transfers).
  - Paystack charges you about 1.5% + ₦100 per payment (capped at ₦2,000). Set `fee_percent` high enough to cover it.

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
4. **Configure the Main Mini App (required for the group button):** /mybots → your bot → **Bot Settings → Configure Mini App → Enable Mini App**, and enter your `MINIAPP_URL`. Telegram does not allow Mini App buttons inside groups, so the group button is a `https://t.me/<bot>?startapp=…` link, and that link only opens the app once this is set. Without it, the button opens the bot's DM instead, with an "Open Escrow" button there.
5. `/setcommands` is optional, because the bot sets its own command menus at startup (one for DMs, one for groups). To set them by hand, paste:
   ```
   escrow - Start a deal: @seller amount terms
   mydeals - Your active and recent deals
   setbank - Set your payout bank account (DM)
   profile - View your registered details (DM)
   dispute - Add details to a dispute
   activedeals - Open deals in this group (admins)
   help - How escrow works
   ```
6. Optionally use `/setdescription` and `/setuserpic` to add a description and profile picture.
7. Put your own numeric Telegram ID (you can get it from [@userinfobot](https://t.me/userinfobot)) in `ADMIN_TG_IDS`. Separate multiple admins with commas.

### Adding the bot to a group

1. Open the group → **Add members** → search for your bot's username → add it.
2. **Promote the bot to admin** (Group → Edit → Administrators → Add Admin). It needs no special rights beyond the defaults. Admin status lets the bot see every command and keeps it reliably able to post and edit its deal cards.
3. The bot posts a short welcome (including the service-booking explanation) with an **Open Escrow** button, and pins a **🛡 Open Escrow** keyboard button under the message box. If the keyboard is ever hidden, send `/start` in the group to bring it back.
4. Buyers tap **🛡 Open Escrow → New escrow deal**. The group is preselected, so they enter the seller's @username, the amount and what it's for, and the bot posts the deal card in the group.
5. Sellers set up their payout bank in the app (**Payout bank**) before they can accept. A seller can be chosen before setting up a bank; they are asked to set it up when they accept.
6. Text commands still work: `/escrow @seller <amount> <terms>`, or reply to the seller's message with `/escrow <amount> <terms>`.
7. **New members get short tips.** When someone joins, the bot greets them by name: set your payout bank, post your service with a price (e.g. "Service available – ₦15,000") so buyers can pay you through escrow, and always use escrow to stay protected. Each message has **🏦 Set payout bank** and **🛡 Open Escrow** buttons. To keep the group tidy, people who join within a few seconds of each other get one combined message, and the previous tips message is deleted. Bots are skipped. Turn this on or off in **Admin Panel → Settings → New member tips**. If a group hides "joined" messages, the bot can only see joins while it is an admin.

> The **🛡 Open Escrow** keyboard button sends a normal text message. The bot only sees it if it is a **group admin** or privacy mode is **disabled**, so make the bot an admin (step 2).
> The seller must have opened the bot or the app, or joined the group while the bot was in it, so the bot knows their @username.

> A buyer who has never opened a DM with the bot still gets the payment details in a pop-up alert. Ask buyers to press **Start** in the bot's DM first so they get the full details and notifications privately.

## 6. Paystack setup

1. Dashboard → **Settings → API Keys & Webhooks**:
   - Copy the **Secret Key** into `PAYSTACK_SECRET_KEY`.
   - Set the **Webhook URL** to `https://<your-domain>/webhooks/paystack` (separate URLs for test and live mode).
2. The bot handles `charge.success` and `refund.*` for escrow references (`esc_…`). **Paystack allows only one webhook URL per account:** if another app (for example a WooCommerce store) used it before, put its old URL in `PAYSTACK_WEBHOOK_FORWARD_URL` and every non-escrow event is passed on to it. If that app is down, the bot answers Paystack with an error so Paystack retries later.
3. Every request is checked with an HMAC-SHA512 signature (`x-paystack-signature`) computed over the raw request body. You can also set `PAYSTACK_ENFORCE_IP_WHITELIST=true` to accept only Paystack's IPs (52.31.139.75, 52.49.173.169, 52.214.14.220). Turn this on only if your reverse proxy forwards the client IP correctly; `trust proxy` is on.
4. `CUSTOMER_EMAIL_DOMAIN`: Paystack needs an e-mail on every checkout. Give a domain you own (`tg<id>@domain`) or your own e-mail address (used as-is, so receipts reach you).
5. After payment, Paystack sends the buyer to `https://<your-domain>/pay/done`, which links back to the bot.
6. For local testing, expose your server with a tunnel (for example `ngrok http 3000`) and use test keys; pay with Paystack's test cards.

## 7. Commands

### Users
| Where | Command | Description |
|---|---|---|
| DM | `/start` | Explains how escrow works. If no bank is registered yet, starts bank onboarding. |
| DM | `/setbank` | Shows a **🏦 Open Bank Setup** button that opens the Mini App bank form. **⌨️ Set up in chat instead** runs the chat version: choose a bank (popular banks or search) → enter 10-digit NUBAN → name check via Paystack → confirm. Either way, the account name comes from Paystack. |
| DM | `/profile` | Shows your registered payout bank (account number masked) |
| Group | `/escrow @seller <amount> <terms> [fee=buyer\|seller\|split]` | Create a deal |
| Any | `/mydeals` | Your active and recent deals, tagged `[BUYER]` or `[SELLER]`. In groups, the list is sent to you by DM. |
| Any | `/dispute ESC-1234 <details>` | Add your side of a dispute |
| DM | `/cancel` | Stop bank setup |

**Deal card buttons:** ✅ Accept Deal / ❌ Decline (seller) · 💳 Pay Now (buyer only; the Paystack link is sent privately) · 🚫 Cancel Deal · 📦 Mark Delivered (seller) · 💸 Release Funds → ✅ Confirm Release (buyer) · 🚨 Raise Dispute (buyer or seller).

### Admins

**Who is an admin.** The Telegram IDs in `ADMIN_TG_IDS` are **owners**: full access, and the only people who can give or remove admin access. Owners can grant other people any of these permissions in **Admin Panel → Admin team**:

| Permission | Allows |
|---|---|
| `deals` | View all deals, freeze or cancel deals, resolve disputes (release to seller / refund buyer) |
| `payouts` | See sellers' full bank details, mark sellers paid, refund buyers (through Paystack or manually) |
| `users` | Look up users, ban and unban |
| `settings` | Change the fee and deal limits, pause and resume escrow |
| `broadcast` | Send announcements to every group |

Everyone else gets "not found" from the admin API and "restricted" from admin commands. Every admin action is written to the admin activity log, which only owners can read.

**Admin Panel.** Send `/admin` to the bot in DM and tap **🛠 Open Admin Panel**, or tap **Admin** at the top of the Mini App. It has: payouts due, refunds due, disputes, all deals with search, users, settings and broadcast, the admin team, and the activity log. Opening a deal as an admin shows an admin box with the right actions for its status.

| Command | Permission | Description |
|---|---|---|
| `/admin` | any admin | Summary and the Admin Panel button |
| `/activedeals` | `deals` (or Telegram group admin, in their group) | Open deals in the current group, or in all groups when used in DM |
| `/deal ESC-1234` | `deals` | Full deal details and audit log |
| `/resolve_release ESC-1234` | `deals` | Resolve for the seller (deal waits for payout) |
| `/resolve_refund ESC-1234 [note]` | `deals` | Resolve for the buyer (deal waits for refund; unpaid deals are cancelled) |
| `/settle ESC-1234 [ref]` | `payouts` | Mark a released deal paid to the seller, or a refund as sent |
| `/banks <name>` | any admin | Look up a Paystack bank code |
| `/setfee`, `/setlimits`, `/pause`, `/unpause` | `settings` | Platform settings |
| `/ban`, `/unban` | `users` | Block or allow a user |
| `/broadcast <message>` | `broadcast` | Announcement to all groups |

## 8. Telegram Mini App

The Mini App gives users an in-Telegram app for their deals, payout bank and payment details. It follows the user's light or dark Telegram theme, because the Tailwind colours are mapped to Telegram's `--tg-theme-*` CSS variables in `miniapp/src/index.css`.

| Screen | Opened by |
|---|---|
| **My Deals** (bank status banner; All / Buying / Selling / Disputed tabs; deal cards) | The bot's menu button, or any link without a `startapp` value |
| **Bank Setup** (searchable bank picker, NUBAN check that runs automatically, native MainButton to save) | `/setbank` → 🏦 Open Bank Setup (`?startapp=bank`) |
| **Deal Detail** (amounts, **Pay with Paystack** button for the buyer, activity timeline that refreshes while a payment is pending; admin actions for admins) | 💳 Pay Now → 📱 Open Deal Screen in the DM (`?startapp=deal_<id>`) |
| **Admin Panel** (admins only) | `/admin` → 🛠 Open Admin Panel (`?startapp=admin`), or the Admin button on My Deals |

For buyers and sellers the Mini App only displays information and the payment button. Deal actions (accept, deliver, release, dispute) stay on the group deal card.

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
| `POST /bank/save` `{bankCode, bankName, accountNumber, accountName}` | Checks the account with Paystack again on the server, then saves to MySQL and sends a confirmation DM. The bank name and account name always come from Paystack, never from the client. |
| `GET /deals` | The user's deals, newest first, with their role, Naira amounts, status and the 3 most recent events |
| `GET /deals/:id` | One deal with its full timeline, visible only to its buyer, its seller or an admin. Anyone else gets a 404. |
| `POST /deals/:id/checkout` | Buyer only: returns the Paystack checkout link for what is still owed |
| `/admin/*` | Admin Panel API. Every route checks the caller's permission on the server; non-admins get 404. |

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
