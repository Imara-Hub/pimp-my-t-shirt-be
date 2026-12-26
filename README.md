# Pimp My T-shirt Shop: backend

GraphQL API for the Pimp My T-shirt online store and its admin dashboard. The storefront and dashboard
are a separate Next.js repo. The full spec is in `pimp-my-tshirt-shop-backend-prompt.md`, and finished
features are tracked in `PROGRESS.md`.

## Requirements

- Node.js 26
- Yarn 4 (`corepack enable` once)
- Docker Desktop (for the local MongoDB)

## Getting started

```sh
yarn install          # also generates GraphQL resolver types
cp .env.example .env  # your local settings; yarn dev reads .env (not committed)
yarn db:up            # MongoDB 8 (replica set, localhost:27017) and S3 storage (SeaweedFS, localhost:8333)
yarn storage:init     # creates the two local buckets and lets CORS_ORIGINS upload to them (rerun after changing CORS_ORIGINS)
yarn seed:owner       # optional: creates the first OWNER from SEED_OWNER_* (or sign up once instead)
yarn seed:demo        # optional: a big demo shop to look around and test with (see "Demo data")
yarn dev              # http://localhost:4000 (GraphQL at /graphql, GraphiQL in development)
```

Check it works: `curl http://localhost:4000/health` should return `{"status":"ok","db":"up",...}`.

MongoDB must run as a replica set because the app uses transactions. The server refuses to start
otherwise. `yarn db:down` stops the database and keeps its data in the `mongo-data` volume.

## Scripts

| Script                              | What it does                                                                                       |
| ----------------------------------- | -------------------------------------------------------------------------------------------------- |
| `yarn dev`                          | Runs the server with reload, using `.env`                                                          |
| `yarn build` / `yarn start`         | Compiles to `dist/` / runs the compiled server                                                     |
| `yarn codegen`                      | Regenerates `src/graphql/generated/` from the `.graphql` files                                     |
| `yarn typecheck`                    | Codegen + TypeScript check                                                                         |
| `yarn lint` / `yarn lint:fix`       | ESLint (type-aware)                                                                                |
| `yarn format` / `yarn format:check` | Prettier                                                                                           |
| `yarn test`                         | Vitest, with an in-memory MongoDB replica set (no Docker needed)                                   |
| `yarn test:api`                     | Runs the Postman collection with Newman against a real server (see below)                          |
| `yarn test:s3`                      | Checks the S3 adapter against the local SeaweedFS (needs `yarn db:up`)                             |
| `yarn test:load`                    | Load test of the TikTok live checkout (see Security and deployment)                                |
| `yarn db:up` / `yarn db:down`       | Starts / stops the local MongoDB and storage containers                                            |
| `yarn storage:init`                 | Creates the buckets named in `.env` if they are missing and sets their CORS rules (`CORS_ORIGINS`) |
| `yarn seed:demo`                    | Fills the local database with a big demo shop (see Demo data); `--reset` replaces an earlier one   |

## Environment variables

The server reads `.env`. `.env.example` is the committed template: keep it up to date when a variable is added, but never put real secrets in it. Every variable is checked at startup. A bad value stops the server with a message that
names the variable without printing its value.

| Variable       | Default                 | Notes                                                                                 |
| -------------- | ----------------------- | ------------------------------------------------------------------------------------- |
| `NODE_ENV`     | `development`           | `development`, `test` or `production`                                                 |
| `PORT`         | `4000`                  |                                                                                       |
| `MONGODB_URI`  | (required)              | Must point at a replica set                                                           |
| `LOG_LEVEL`    | `info`                  | pino level, or `silent`                                                               |
| `CORS_ORIGINS` | `http://localhost:3000` | Browser origins allowed to call `/graphql`, comma-separated; https only in production |
| `TRUST_PROXY`  | `0`                     | Number of proxies in front of the app (for real client IPs)                           |

The rest are described in `.env.example`.

## How the code is organised

```
src/
  config/     env validation, database connection
  graphql/    Yoga setup, schema loading, context, access guards, errors, scalars
  http/       Express app, /health, webhook router, HTTP errors
  modules/    one folder per feature (schema.graphql, model.ts, service.ts, resolvers.ts, tests)
  lib/        logger, transactions, request id
  shared/     error codes, roles
  scripts/    test-api runner (seed scripts come with later features)
test/         cross-cutting tests and test helpers
postman/      Postman collection and example environment
```

### Admin login

- Only staff log in (customers never do). The shop owner signs up **once** with `signUpOwner`
  (name, email, password), logged in at once like `login`; `ownerSignUpOpen` tells the dashboard
  whether to show that page. Once an OWNER exists the sign-up answers `OWNER_EXISTS` for good (also if
  two people try at the same moment; `yarn seed:owner` still works for scripted setups). When
  `SETUP_TOKEN` is set the sign-up needs it as `setupToken`; in production it is closed without one.
  OWNER creates everyone else with `createStaff`. A new account gets a temporary password, shown
  once, that must be changed at first login.
- `login` returns a 15-minute access token (send it as `Authorization: Bearer ...`) and sets the
  refresh token in the httpOnly cookie `pmt_rt` (Path=/graphql). `refreshSession` swaps it for a new
  one. Each refresh token works once; sending a used one again ends that login
  (`REFRESH_TOKEN_REUSED`), so the dashboard must send one refresh at a time.
- Disabling a staff member, or changing or resetting a password, ends that person's sessions at once.
  There is always at least one active OWNER (`LAST_OWNER`).
- Login is limited to 5 failures per email and 20 per IP in 15 minutes (`TOO_MANY_REQUESTS`).

### Audit log and shop settings

- **Audit:** every change to prices, stock, staff, settings, refunds and cancellations calls
  `recordAudit` / `recordChange` (`src/modules/audit/service.ts`) **inside the same transaction** as the
  change, so neither can exist without the other. An entry holds who (staff id and role at the time, or
  `SYSTEM`), the action (e.g. `settings.update`), the entity, only the changed fields before and after,
  the time (UTC) and the request id. Password hashes and token versions are never recorded.
- Entries are never edited or deleted: there is no API for it, and the model refuses every update,
  replace and delete. OWNER and MANAGER read them with `auditLog` (filters: entity, actor, action, dates).
- **Settings:** one document, created with the defaults on first read: hold time 10 minutes, deposit
  50%, pay on delivery on with no maximum. The public `shop` query returns only name, logo, contacts and
  pickup address. All staff can read `shopSettings`; only OWNER can `updateShopSettings` (send only the
  fields to change; `null` clears an optional one).

### Uploads

Files never pass through the API. The client asks for a link, sends the file straight to storage,
then tells the API it is done:

1. `requestImageUpload` (staff) or `requestDesignUpload` (public) with the type, exact size and file
   name. The answer has a `PUT` link valid for 10 minutes, signed for exactly that size and type: a
   bigger file or another type is refused by storage. Designs also return an `uploadKey`: only its holder
   can complete the upload (and, from Feature 15, attach it to an order).
2. The client `PUT`s the file to the link with the returned `Content-Type` header.
3. `completeImageUpload` / `completeDesignUpload`. The server reads the file's first bytes to find its
   real type (the name and the declared type are not trusted). A wrong type is `INVALID_FILE_TYPE` and
   the file is deleted. Photos and the logo become WebP versions (`large` 1600 px / 800 px for the logo,
   `thumb` 400 px / 200 px) in the **public** bucket, with EXIF removed. Designs stay unchanged in the
   **private** bucket; staff open them with `designDownloadUrl`, a link valid for 5 minutes.

Limits: photos and logo JPEG, PNG or WebP up to 10 MB (logo OWNER only); designs PNG, JPEG, WebP or PDF
up to 50 MB, 10 per hour per IP. Uploads not attached to anything after 24 hours are deleted by an
hourly job (safe with several servers). The shop logo is set with `updateShopSettings(logoUploadId)`.

Storage settings (`.env`):

| Variable                                      | Notes                                                                           |
| --------------------------------------------- | ------------------------------------------------------------------------------- |
| `STORAGE_DRIVER`                              | `s3` (default) or `local` (files on disk; tests only, refused in production)    |
| `S3_ENDPOINT`, `S3_REGION`                    | R2: `https://<account>.r2.cloudflarestorage.com`, region `auto`                 |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`    | An R2 API token with read and write on the two buckets                          |
| `S3_PUBLIC_BUCKET`, `S3_PRIVATE_BUCKET`       | Must be different. Only the public one may allow anonymous reads                |
| `S3_PUBLIC_BASE_URL`                          | Where public files are read from (R2: the bucket's custom domain or r2.dev URL) |
| `S3_FORCE_PATH_STYLE`                         | `true` for SeaweedFS locally                                                    |
| `LOCAL_STORAGE_DIR`, `LOCAL_STORAGE_BASE_URL` | Only with `STORAGE_DRIVER=local`                                                |

The local SeaweedFS keys in `docker/seaweedfs/s3.json` are for development only.

### Catalogue

- **Categories** (one level): name `{ sw, en }`, slug, sort order, active switch. Products in an inactive
  category are hidden from the storefront.
- **Products**: name and description `{ sw, en }`, category, slug, default **price**, **compare-at price**
  and **cost** (whole TZS). Status `DRAFT -> PUBLISHED / ARCHIVED`, `PUBLISHED -> DRAFT / ARCHIVED`,
  `ARCHIVED -> DRAFT`; anything else is `INVALID_STATUS_TRANSITION`. Nothing is deleted.
- **Colours** per product: name `{ sw, en }`, hex code, a colour group (`BLACK`, `RED`, ...) for the
  storefront filter, and up to 10 photos (Feature 4 `PRODUCT_PHOTO` uploads).
- **Variants**: one size (`S, M, L, XL, XXL, XXXL`; XXXL is shown as 3XL) in one colour, with a unique SKU
  (suggested as `CLASSICTEE-BLACK-M` when left out). A variant may override the product's price,
  compare-at price or cost; otherwise it uses the product's. Variants are switched off, never deleted.
- **Publishing** needs an active category, an active variant and a photo of a colour on sale
  (`PRODUCT_INCOMPLETE`, with `details.missing`). A published product cannot lose its last active variant
  or photo.
- **Slugs** are made from the English name (`-2`, `-3` if taken) and can be changed. Every slug a product
  ever had keeps opening it (`product(slug)` returns the current `slug`, so the storefront can redirect)
  and is never given to another product.
- **Storefront**: `categories`, `products(filter, sort, first, after)` and `product(slug)` show only
  published products in active categories. Filters: search (name and description, both languages),
  category, sizes, colour groups, price range. Sorts: newest, price up, price down, name (in `language`).
  The public types have no cost field at all.
- **Staff**: all roles read the catalogue (`catalogueProducts`, `catalogueProduct`); only OWNER and
  MANAGER see cost and change anything. Every change is in the audit log.

### Online stock

- Each variant has **on hand** (on the shelf for online sales), **reserved** (held for orders) and
  **available** = on hand - reserved. None can go below zero. Stock changes only through
  `src/modules/stock/service.ts`, in a transaction, with a conditional atomic update, and every change
  writes a `StockMovement` (insert-only, like the audit log).
- **Staff (OWNER, MANAGER)**: `receiveStock` (NEW_STOCK, RETURNED, OTHER), `adjustStock` with the number
  counted (STOCK_COUNT, FOUND, CORRECTION, OTHER; never below reserved), `writeOffStock` (DAMAGED, LOST,
  STOLEN, SAMPLE, OTHER; only from available). OTHER needs a note. All three are audited. `stockMovements`
  (history, newest first) and `lowStock` (available at or below the threshold, least first).
- **Low-stock threshold**: shop setting `lowStockThreshold` (default 3), with an optional override per
  variant (`updateVariant`).
- **Storefront** sees only `inStock` and `fewLeft` (in stock and at or below the threshold), never the
  numbers, plus an `inStock` filter on `products`.
- **Reservations** (no API; checkout uses them from Feature 10): `reserveStock` (all lines or none,
  OUT_OF_STOCK), `confirmReservation`, `commitReservation`, `releaseReservation`, with states
  `HELD -> CONFIRMED -> COMMITTED`, `HELD / CONFIRMED -> RELEASED`. They run inside the caller's
  transaction. The `release-expired-holds` job (every minute) releases HELD reservations past their
  expiry; each is claimed atomically, so several servers can run it at once.

### Customers and phone confirmation

- **Phones** (`src/lib/phone.ts`): Tanzanian numbers in any local form (`0712 345 678`, `712345678`,
  `255712345678`) are stored as E.164 (`+255712345678`). Customer phones must be mobiles (+255 6 or 7).
  Shop contact phones accept any Tanzanian number or a foreign E.164 number. Logs use `maskPhone`
  (`+255 7** *** 678`), never a full number.
- **SMS codes** (`src/modules/customers/confirmation.ts`) confirm a pay-on-delivery order's phone. They
  never log anyone in. 6 digits, stored only as an HMAC (`OTP_SECRET`), 5 minutes, 5 wrong tries (then
  locked), 3 new codes at most, 60 seconds apart, 5 codes per phone per hour. Checking a code runs
  outside any transaction, so a wrong guess is always counted.
- **SMS provider** (`src/providers/sms/`): `SMS_DRIVER=console` prints each SMS in the server console
  (phone masked) and is refused in production. The real gateway is added once its account is chosen.
- **Customers**: one record per phone (name, email, order count, first and last order), created from
  orders. Staff only: `customers(search)` and `customer(id)` for OWNER, MANAGER and ORDER_STAFF.
- **Development-only operations** (`dev.graphql`, never loaded when `NODE_ENV=production`):
  `devStartPhoneConfirmation`, `devSmsInbox`, `devResendPhoneCode`, `devCheckPhoneCode` and
  `devRecordCustomer` stand in for checkout until Feature 10, so Postman can try them.

### Delivery

- **Zones** (`src/modules/delivery/`): name and an optional description of the areas covered (both
  `{ sw, en }`), fee in whole TZS, estimated days (min to max), active switch, pay-on-delivery switch and
  sort order. Never deleted: switched off. OWNER and MANAGER manage them (audited); ORDER_STAFF can read.
- **Shop pickup** is always free, at the settings' pickup address; `pickupEnabled` switches it off.
- **Free delivery**: when the setting `freeDeliveryMinAmount` is set, delivery is free once the items'
  subtotal reaches it (one amount for the whole shop).
- **The price always comes from the server**: `quoteDelivery({ method, zoneId, subtotal })` returns the
  fee, the normal fee, the estimate and whether pay on delivery may be offered (shop switch, zone switch,
  and subtotal + fee within `payOnDeliveryMaxAmount`). The cart and checkout use only this function, and
  no GraphQL input has a fee field (a test checks the whole schema).
- **Storefront**: public `deliveryOptions` lists active zones, pickup and the free-delivery amount, for
  display. `devQuoteDelivery` (development only) shows the server's quote in Postman.

### Cart

- **Guest carts** (`src/modules/cart/`): `createCart` returns a 32-byte random token once; only its
  sha256 is stored (`src/lib/secret-token.ts`). A wrong or expired token gives `NOT_FOUND`. Carts are
  deleted 30 days after their last change (TTL index). A cart never holds stock.
- **Lines**: `addCartItem` (adds to an existing line), `setCartItemQuantity` (0 removes),
  `removeCartItem`. At most 20 of one item and 50 different items. Only items for sale (active variant,
  published product, active category) can be added; asking for more than there is gives
  `NOT_ENOUGH_STOCK` with the number left, the only place a stock number reaches a buyer.
- **`quoteCart`** works everything out again from today's data: prices, stock, delivery
  (`quoteDelivery`), total and payment methods (`ONLINE`, plus `PAY_ON_DELIVERY` when the delivery quote
  allows it). Issues: `PRICE_CHANGED`, `OUT_OF_STOCK`, `NOT_ENOUGH_STOCK`, `UNAVAILABLE`,
  `DELIVERY_UNAVAILABLE`. `acceptCartChanges` takes the new prices; `readyForCheckout` needs items, a
  delivery option and no issues.
- **Limits per IP** (per 10 minutes): 120 new carts and 1 200 changes, generous because buyers on one
  mobile carrier share IPs.

### Checkout and orders

- **`placeOrder`** (`src/modules/orders/`) runs in one transaction: re-quote the cart
  (`quoteCartRecord`), refuse it unless `readyForCheckout`, the payment method is offered and the total
  is the buyer's `expectedTotal` (`PRICE_CHANGED`), reserve the stock (HELD for the hold time), record
  the customer, start the phone confirmation (pay on delivery), create the order with snapshots (names,
  colour, size, SKU, unit price and cost, delivery fee, zone and address; discount 0 until Feature 16) and
  delete the cart. Any failure rolls everything back. The SMS goes out after the commit.
- **`clientRequestId`**: unique; a repeat (even at the same moment) returns the first order, but only for
  the cart that made it (`REQUEST_ID_REUSED` otherwise).
- **Numbers**: `W-000001` for staff (atomic counter in the transaction), and a public code of 8 readable
  characters (`XXXX-XXXX`) for the buyer.
- **Status**: one state machine (`ORDER_TRANSITIONS` in `src/shared/orders.ts`, spec section 6) via
  `moveOrder`, the generic helpers in `src/lib/state-machine.ts`. Here: PENDING to CONFIRMED (phone code)
  and PENDING to EXPIRED (the hold-expiry job, in the same transaction as releasing the stock).
- **Pay on delivery**: `confirmOrderPhone(publicCode, code)` checks the code outside any transaction, then
  confirms the order and its reservation; `resendOrderCode`. Payment stays `UNPAID`.
- **Pay online**: the order stays PENDING until Feature 11 confirms payment, and expires with its hold.
- **Tracking**: public `trackOrder(publicCode, phone)`; both must match, otherwise `NOT_FOUND`.
- **Staff**: `order(id)`, `orderByNumber(number)` and `Customer.orders` for OWNER, MANAGER and ORDER_STAFF;
  `unitCost` for OWNER and MANAGER only.
- **Limits per IP** (per 10 minutes): 60 checkouts, 60 code requests, 60 tracking requests.

### Online payments

- **`PaymentProvider`** (`src/providers/payment/`): `initiate`, `verify`, `parseWebhook`, optional
  `refund`. Only the **mock** gateway exists (`PAYMENT_DRIVER=mock`, refused in production); the real
  gateway adapter is added once the account is known, from its official documentation.
- **Flow**: `placeOrder` (pay online) records a payment attempt and sends the prompt to the buyer's phone
  (or `paymentPhone`); payment status `PENDING`. One attempt at a time per order. `retryOrderPayment`
  (public code + phone) while the hold lasts; an attempt unanswered for 2 minutes may be replaced.
- **Webhook** `POST /webhooks/payments/:provider` (raw body): signature check (401), event stored by its
  unique id (a duplicate answers 200 and is ignored), then the server **asks the gateway** for the
  transaction (the body is never trusted) and compares reference, amount and currency. Any difference:
  attempt `MISMATCH`, not accepted, refund flagged if money arrived. A handling error answers 500 so the
  gateway's retry handles it again.
- **Paid**: in one transaction the attempt `SUCCEEDED`, order `PAID` and `CONFIRMED`, reservation
  `CONFIRMED`. **Paid after the hold ran out**: stock reserved again (`EXPIRED -> CONFIRMED`), or, with
  no stock, `REFUND_DUE` plus a staff alert (a warning log and `refundDueOrders` until Feature 13). A
  second payment for a paid order is flagged for refund.
- **Missed webhooks**: the `check-pending-payments` job asks the gateway about attempts still waiting
  after a minute (claimed one by one, safe on several servers), and gives up after 24 hours.
- **Staff**: `Order.payments`, `paymentIssues` and `refundDueOrders` (OWNER and MANAGER).
- **Development only**: `devSimulatePayment` returns the signed webhook the mock gateway would send;
  Postman POSTs it to the real webhook route. `devCheckPendingPayments` runs the job.

### Order processing

- **List** `orders(first, after, filter)`: newest first; filters by status, payment status and method,
  delivery method, channel, dates, and search by order number (`W-000123` or `123`), public code or phone.
- **Status** `updateOrderStatus` (OWNER, MANAGER, ORDER_STAFF): PACKED, SHIPPED, READY_FOR_PICKUP,
  DELIVERED, PICKED_UP, DELIVERY_FAILED, RETURNED, through the one state machine (anything else is
  `INVALID_STATUS_TRANSITION`). Shipping steps only for delivery orders and pickup steps only for pickup
  orders (`DELIVERY_METHOD_MISMATCH`). DELIVERED and PICKED_UP need full payment (`NOT_FULLY_PAID`).
  Plain shirts leave the shelf (reservation COMMITTED) at SHIPPED or PICKED_UP.
- **Money at handover** `recordOrderPayment`: cash or mobile money (reference required), never more than
  is due (`AMOUNT_TOO_HIGH`); PARTIALLY_PAID then PAID. Audited.
- **Cancel** `cancelOrder` (OWNER, MANAGER): releases the stock; money already paid becomes REFUND_DUE.
  Audited. **Return**: DELIVERY_FAILED -> RETURNED (paid money becomes REFUND_DUE);
  `restockReturnedOrder` puts checked shirts back (RECEIVE, reason RETURNED), never more than ordered.
- **Refunds** (OWNER, manual with a reference; the mock gateway has no refund API): `recordOrderRefund`
  for a REFUND_DUE order (partial refunds add up, then REFUNDED); `recordPaymentRefund` for money that
  never counted (paid twice, wrong amount). Audited.
- Also: `updateOrderCourier`, `addOrderNote` (internal notes), `Order.payments` via a DataLoader.

### Notifications

- Buyer messages (Swahili or English, from the order's language): order confirmed (pay on delivery),
  payment received (online or collected in full), shipped (again after a failed delivery), ready for
  pickup, cancelled, refunded. Always by SMS; also by email when the buyer gave an address.
- Staff alerts by email (in both languages): new confirmed order (OWNER, MANAGER, ORDER_STAFF), refund due
  and low stock (OWNER, MANAGER). Low stock fires when what is available drops to the threshold, at most
  once a day per variant.
- Every message is written to `notification_outbox` **in the same transaction** as the event. Its `key`
  is unique, so the same event is never queued twice. The job `send-notifications` (every 15 s) claims
  each due message atomically (safe on several servers), sends it, and on failure retries after 1 min,
  5 min, 15 min, 1 h and 3 h, then marks it FAILED. A failed SMS never touches the order.
- Staff: `notificationOutbox` and `retryNotification` (OWNER, MANAGER); `Order.notifications`.
- Email: `EMAIL_DRIVER=console` only (refused in production) until the Resend adapter is written.
- Dev only: `devSendNotifications` (run the job now) and `devEmailInbox`.

### TikTok live sessions

- A session has 1 or 2 products, each with a live price (all sizes and colours), an optional quantity
  limit and an optional maximum per buyer (phone number); a start and end time; and a pay-on-delivery
  switch. Statuses `DRAFT -> SCHEDULED -> LIVE -> ENDED` (state machine; a unique index allows one
  LIVE session). The job `live-schedule` (every 30 s) starts scheduled sessions and ends those past
  their end time.
- Buyers arrive through `/l/{code}`: the storefront calls `openLiveLink(code)` (counts a visit) and
  `setCartLiveSession(token, code)`. `/live` uses `currentLive`. The live price applies only on the
  server, only while the session is LIVE and before its end time; an ended link shows the products at
  their normal price with `ended: true`, never an error.
- Checkout counts the live units in the same transaction as the stock reservation (conditional
  updates, so parallel buyers cannot pass a limit) and writes to the session, so a session ending at
  the same moment refuses the checkout (`LIVE_ENDED`) instead of giving the live price. The order gets
  `channel: TIKTOK_LIVE`, `liveSessionId` and the locked price; expired and cancelled orders give the
  units back; a payment arriving after expiry takes them again.
- Staff (OWNER, MANAGER): `createLiveSession`, `updateLiveSession` (also while LIVE),
  `setLiveSessionStatus`, `liveSessions`, `liveSession` with results (visits, orders, units, revenue,
  paid and unpaid).

### Custom DTF orders

- The buyer uploads a design (`requestDesignUpload`, then `completeDesignUpload`) and sends
  `submitCustomOrder`: shirt, colour, sizes and quantities, print positions and sizes, notes, delivery,
  and the design's `uploadKey` (proof it is theirs). Staff are alerted.
- Staff (OWNER, MANAGER) upload a private preview (`requestPreviewUpload`, `completePreviewUpload`)
  and `quoteCustomOrder`: shirt, print and design fee. The server adds the zone's delivery fee and
  works out the total and the deposit (`depositPercent`, 50% by default, rounded up). Each quote is
  a new version; quoting again cancels an earlier approval. `QUOTE_LOCKED` once money was paid.
- The buyer follows it with `trackCustomOrder(publicCode, phone)`, opens the preview through a
  short-lived signed link, and `approveCustomQuote`s exactly the version they saw (`QUOTE_CHANGED`,
  `QUOTE_EXPIRED`) choosing `FULL` or `DEPOSIT`, or `requestCustomChanges`.
- `payCustomOrder` makes a normal order (snapshots, design fee, `onlineAmount` = what is paid now),
  holds the shirts and sends the mobile-money prompt. A paid deposit makes the order `CONFIRMED` and
  `PARTIALLY_PAID`; the balance is recorded at delivery or pickup like any order. If the hold ran out,
  paying again is allowed: the stock is reserved when the money arrives, or it becomes `REFUND_DUE`.
- Printing (`updateCustomPrintStatus`, OWNER, MANAGER, PRINT_OPERATOR): `IN_PRINTING` needs the
  deposit (`DEPOSIT_NOT_PAID`) and takes the shirts off the shelf for good (reservation COMMITTED;
  never restocked). The order can be packed only after `PRINTED` (`NOT_PRINTED`).
- `rejectCustomOrder` before payment; `cancelCustomOrder` also cancels its order (paid money becomes
  `REFUND_DUE`). Print operators do not see the buyer's phone or email.

### Discount codes

- Staff (OWNER, MANAGER) `createDiscountCode` / `updateDiscountCode` (audited): `PERCENT` (1-100,
  rounded down to whole shillings) or `FIXED` (never more than the items), optional start and end,
  minimum order, total uses and uses per phone, active switch. Codes are stored upper case.
- The buyer calls `setCartDiscount(token, code)` (null removes it; limited per IP against guessing).
  A code that cannot be used is refused with `DISCOUNT_UNAVAILABLE` and `details.reason`
  (`NOT_FOUND`, `INACTIVE`, `NOT_STARTED`, `ENDED`, `USED_UP`, `BELOW_MINIMUM`, `NOT_FOR_LIVE`).
- Every quote checks the code again: `discount` comes off the items (not the delivery fee); free
  delivery and the pay-on-delivery maximum look at the items after the discount. A code that stops
  working becomes a `DISCOUNT_UNAVAILABLE` cart issue, so checkout waits until it is removed.
- Live prices are not discounted unless the session's `discountsAllowed` is on (default off); in a
  mixed cart only the normal-price items are. The minimum counts every item.
- Checkout counts the use in its transaction with conditional updates, so parallel orders never pass
  `maxUses` or `maxUsesPerPhone` (`DISCOUNT_LIMIT_REACHED`). The order keeps `discount` and
  `discountCode`. Expired and cancelled orders give their use back; a payment after expiry takes it
  again.

### Reports

All OWNER and MANAGER. A period is shop days `from` (inclusive) to `to` (exclusive), `YYYY-MM-DD`
in Africa/Dar_es_Salaam, at most 366 days; an order belongs to the day it was placed.

- `salesReport(period, groupBy: DAY | CHANNEL | PAYMENT_METHOD | ZONE)`: every day of the period is
  listed. **Sold** orders (confirmed or later, not cancelled or returned) give orders, units, items,
  discounts, delivery and design fees and `sales`. **Money** counts every order placed in the
  period: `received`, `refunded`, `netReceived` (received - refunded), `refundDue`. `unpaid` is
  still to collect on sold orders; `unpaidPayOnDelivery` is its pay-on-delivery part.
- `itemSalesReport(period, groupBy: PRODUCT | SIZE | COLOUR, first)`: units, item revenue (before
  order discounts, which are not split per line), cost of the units whose cost was known, live
  units. Most units first; `first` gives the best sellers.
- `liveSessionReport(period)`: sessions that went live in the period, with their `results`.
- `stockValueReport`: today's online stock at cost and at selling price (unknown costs apart).
- `reportCsv(report, period, language)`: any of these as CSV (TOTAL row last). Cells that a
  spreadsheet would run as formulas are prefixed with an apostrophe.

### Security and deployment

- **Limits:** GraphQL queries at most 12 levels deep and cost 10 000 (each field times the page
  sizes above it; a `first` variable counts as 100), 10 000 tokens, one operation per request,
  introspection off in production. Errors `QUERY_TOO_DEEP` and `QUERY_TOO_COMPLEX` with `details.max`.
- **CORS** only for `CORS_ORIGINS`. **CSRF:** a request with the refresh cookie must be JSON and
  come from an allowed origin (or none, like Postman), else `403 CSRF_REJECTED`.
- **Headers:** nosniff, no framing, no referrer, a CSP that loads nothing, HSTS in production.
- **Graceful shutdown** on SIGTERM: `/health` answers 503, connections drain, the job scheduler
  stops and waits for running jobs, then the database closes (25 s at most).
- **Docker:** `docker build -t pimp-my-t-shirt-be .` (non-root, health check). **CI:**
  `.github/workflows/ci.yml` (format, lint, typecheck, tests, build, Newman, image build).
- Guides: [docs/deployment.md](docs/deployment.md) and
  [docs/backup-and-restore.md](docs/backup-and-restore.md).
- **Load test:** `yarn test:load` runs many buyers through the live checkout over HTTP
  (`LOAD_BUYERS`, `LOAD_CONCURRENCY`, `LOAD_LIMIT`) and checks that nobody gets past the live limit.

### Demo data

`yarn seed:demo` fills the **local** development database with a shop to look around and test with,
made through the real services (so stock, money, the audit log and order history all agree):

- shop settings and logo, 9 delivery zones (one paused), 6 categories with pictures (one switched off);
- 50 products: plain, printed (12 DTF designs), oversized, long sleeve and kids, 2 to 8 colours each,
  every size, about 850 variants with stock (a few low or sold out), plus drafts and archived ones;
- t-shirt photos drawn by the script (front, and back for printed ones), banners for computer and
  phone, category tiles and info page pictures: no downloaded images;
- 5 home banners (one scheduled, one off), 4 featured sections, all 7 info pages (Terms a draft);
- 5 discount codes (one ended, one off);
- about 1 500 web orders over the last 120 days, busier at weekends and growing: paid online, paid at
  delivery or pickup in cash or mobile money, cancelled, refunded, returned and restocked, delivery
  failed, expired, and today's orders still in progress or waiting;
- 6 past TikTok live sessions (about 200 orders) with their visits, one scheduled, one draft;
- about 45 custom DTF orders at every step (submitted, quoted, changes asked, approved, deposit
  paid, printing, printed, delivered, rejected, cancelled), with designs and previews.

Options: `--orders=1500 --days=120 --custom=45 --seed=2026`. The same `--seed` gives the same shop.
It takes about 25 minutes (each order goes through cart, checkout, payment and staff steps).

Safety: refused in production, for a database not on this computer, and unless SMS, email and
payments are the development ones. Every message it queues is marked as sent, so nothing is ever sent.
A database that already has shop data needs `--reset`, which deletes the shop data and its stored
files but keeps staff accounts, logins and the audit log. It needs an OWNER (sign up first). With
`SEED_DEMO_STAFF_PASSWORD` in `.env` it also makes `manager@example.com`, `orders@example.com` and
`print@example.com` with that password; without it the owner does every staff step. Buyer names and
phone numbers are made up (`@example.com` emails).

### Conventions

- **Access is denied by default.** Every Query and Mutation field must be marked `@public` or
  `@staff(roles: [...])` in its schema. The server will not start if one is missing. OWNER always passes
  `@staff`. `@staff` can also go on any other field, such as a product's cost.
- **Errors:** throw `AppError(code, message)` from services. Clients get `errors[].extensions.code`, a
  stable code that the frontend translates. Any other error is logged and returned as `INTERNAL_ERROR`
  with a `requestId`. Non-GraphQL routes answer `{ error: { code, message, requestId } }`.
- **Transactions:** `withTransaction(async (session) => { ... })` in `src/lib/transactions.ts`. Pass
  `{ session }` to every query inside, and do no side effects there, because it may be retried.
- **Webhooks** are mounted under `/webhooks` before any body parser and get `req.body` as a raw `Buffer`
  so signatures can be checked.
- **Logs** are JSON from pino, pretty-printed in development. Passwords, tokens, OTPs, phone numbers and
  auth headers are redacted (`src/lib/logger.ts`).
- Every response has an `X-Request-Id` header, which also appears in the logs and error bodies.

## Postman

Import `postman/pimp-my-t-shirt.postman_collection.json`. Copy
`postman/local.postman_environment.example.json`, import it and select it. It sets `baseUrl` to
`http://localhost:4000`. Set `ownerEmail` and `ownerPassword` to your seeded OWNER (only in your
Postman environment, never in the example file). The collection has one folder per feature, in build order. Every request has
test scripts that check `data` and `errors`, not only the status code.

`yarn test:api` runs the whole collection from the terminal. Each run starts a brand-new in-memory
MongoDB, starts the API against it on a free port, runs Newman, then throws everything away. It never
reads `.env` and refuses any non-local database, so it cannot touch real data and is safe to run any
number of times. Uploads go to a temporary folder (deleted after the run), or to separate test buckets
in the local SeaweedFS with `TEST_API_STORAGE=s3 yarn test:api`.

Folder **04 Uploads** sends files from `postman/fixtures/`. In the Postman app, set
Settings > General > Working directory to this repo's `postman` folder (or pick the file in each
request's Body tab).
