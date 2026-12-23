# Pimp My T-shirt Shop: backend build prompt

You are building the backend for **Pimp My T-shirt Shop** with me, one feature at a time. Read this whole file before doing anything.

## 1. Project context

- An online store for ONE company: Pimp My T-shirt, a t-shirt shop in Tanzania.
- It sells plain t-shirts, and custom t-shirts printed with DTF only.
- It is a standalone product. A separate POS exists: do not read it, change it, connect to it or share its database.
- Online stock is entered by hand in this system. It is a quantity set aside for online sales only.
- Currency: TZS. Languages: Swahili (default) and English.
- **Login is for the admin dashboard only.** Customers have no accounts, no passwords and no login. They always check out as guests.
- Buyers choose how to pay: **online now** (mobile money) or **on delivery / at pickup**.
- During TikTok lives, the admin sells 1 or 2 products through a short link.
- This repo is the API only. The storefront and admin dashboard are a separate Next.js repo that will use this API.

**Out of scope for now:** TRA EFD/VFD receipts, POS sync, multiple shops, selling on credit, card payments, mobile apps, customer accounts.

## 2. Stack (do not change without asking me)

| Part | Choice |
|---|---|
| Runtime | Node.js 26, TypeScript in strict mode |
| Package manager | Yarn |
| HTTP server | Express (GraphQL, webhooks, health check) |
| API | GraphQL Yoga, schema-first, GraphQL Code Generator for typed resolvers |
| Database | MongoDB with Mongoose, using transactions |
| Validation | zod |
| Auth (admin dashboard only) | JWT access token, rotating refresh token in an httpOnly cookie, bcrypt for passwords |
| Files | S3-compatible storage (Cloudflare R2) with presigned uploads, sharp for images |
| Payments | `PaymentProvider` interface: a mock provider first, then the real gateway |
| SMS and email | `SmsProvider` and `EmailProvider` interfaces: console in development, Resend for email |
| Logs | pino |
| Tests | Vitest with mongodb-memory-server running as a replica set |
| API testing | Postman collection kept in the repo, also run from the terminal with Newman |
| Local database | Docker Compose, MongoDB as a single-node replica set |

Use the latest stable version of each package that supports Node 26. If one does not, stop and tell me before replacing it.

## 3. Folder layout

Single repo named `pimp-my-t-shirt-be`. No monorepo. All code lives under `src/`.

```
src/
  config/        env (validated with zod), db connection
  graphql/       yoga setup, context, guards, loaders, scalars, errors
  http/          express app, health route, webhook routes
  modules/
    auth/ staff/ audit/ settings/ uploads/ catalogue/ stock/
    customers/ delivery/ cart/ orders/ payments/ notifications/
    live/ custom-orders/ discounts/ reports/
  providers/     payment/ sms/ email/ storage/
  jobs/          scheduler and background jobs
  lib/           money, transactions, codes, phone
  shared/        constants, enums, zod schemas
  scripts/       seed-owner.ts, seed-demo.ts
  server.ts
```

The `postman/` folder sits at the repo root, next to `src/`.

Each module has `schema.graphql`, `model.ts`, `service.ts`, `resolvers.ts` and `<name>.test.ts`. Config files sit at the repo root.

## 4. Rules you must always follow

**Money**
1. Money is a whole-number integer in TZS. Never use floats.
2. The server calculates every price, fee, discount and total. Never trust an amount from the client.
3. Orders store snapshots: product name, variant, unit price, cost, delivery fee and discount. Later edits never change old orders.

**Stock**

4. Each variant has `onHand` and `reserved`. Available = `onHand - reserved`. None of the three can go below zero.
5. Stock changes ONLY through the stock service, in a transaction, using a conditional atomic update. Every change writes a `StockMovement`.
6. Reservation states: `HELD` (has an expiry), `CONFIRMED` (no expiry), `COMMITTED` (left the shelf), `RELEASED`.

**Orders and payments**

7. `placeOrder` requires a `clientRequestId`. A repeated ID returns the original order.
8. An online payment becomes `PAID` only after the server verifies it with the gateway. Never because the browser says so.
9. Status changes go through one state machine per entity. Reject any transition that is not listed.

**Security**

10. Every query and mutation is explicitly public or staff-with-roles. Default is deny. Public operations never return another buyer's data.
11. Validate every input with zod. Rate-limit login, OTP, order tracking, checkout and uploads.
12. Never log passwords, OTPs, tokens or full phone numbers. Secrets come only from env, and `.env.example` stays up to date.
13. Changes to prices, stock, staff, settings, refunds and cancellations are written to the audit log.

**Code**

14. Business logic lives in `service.ts`. Resolvers stay thin.
15. Return stable error codes such as `OUT_OF_STOCK`. The frontend translates them.
16. Customer-facing text fields are stored as `{ sw, en }`.
17. Lists use cursor pagination. Use DataLoader for related data. Add an index for every common query.
18. Dates are stored in UTC. Reports group by `Africa/Dar_es_Salaam`.

## 5. Admin dashboard roles

Only these people can log in. The OWNER is the admin and creates every other account. There is no public sign-up.

| Role | Can do |
|---|---|
| OWNER | Everything, including staff, settings and refunds |
| MANAGER | Catalogue, stock, orders, live sessions, discounts, reports |
| ORDER_STAFF | View and process orders, record cash collected |
| PRINT_OPERATOR | View custom orders and design files, update printing stages |

## 6. Core flows

### Order status

```
PENDING -> CONFIRMED -> PACKED -> SHIPPED -> DELIVERED
                               -> READY_FOR_PICKUP -> PICKED_UP
PENDING -> EXPIRED
PENDING / CONFIRMED / PACKED / READY_FOR_PICKUP -> CANCELLED
SHIPPED -> DELIVERY_FAILED -> SHIPPED (retry) or RETURNED
```

Payment status is separate from order status: `UNPAID`, `PENDING`, `PARTIALLY_PAID`, `PAID`, `REFUND_DUE`, `REFUNDED`.

### Pay online
1. `placeOrder` creates a `PENDING` order and holds stock for 10 minutes.
2. The gateway sends a payment prompt to the buyer's phone.
3. The gateway calls our webhook. We check the signature, then ask the gateway for the transaction and compare reference, amount and currency.
4. If valid: payment `PAID`, order `CONFIRMED`, reservation `CONFIRMED`.
5. If the hold expires first: order `EXPIRED`, stock released.
6. If a valid payment arrives after expiry: try to reserve the stock again. If it works, change the order from `EXPIRED` to `CONFIRMED` (the only exit from `EXPIRED`). If not, set `REFUND_DUE` and alert the staff.

### Pay on delivery or at pickup
1. `placeOrder` creates a `PENDING` order and holds stock for 10 minutes.
2. The buyer confirms their phone number with an SMS code.
3. Order and reservation become `CONFIRMED`. Payment stays `UNPAID`.
4. Staff record the collected amount and method at handover. The order cannot become `DELIVERED` or `PICKED_UP` until it is fully paid.

Pay on delivery is on by default. The admin can switch it off globally, per delivery zone or per live session, and set a maximum order value for it.

### Stock leaving the shelf
- Plain shirts: `COMMITTED` when the order becomes `SHIPPED` or `PICKED_UP`.
- Custom shirts: `COMMITTED` when printing starts. They never return to sellable stock.
- A plain shirt from a `RETURNED` order goes back into stock only after staff mark it as sellable.

## 7. Features, in build order

### Feature 1: Project setup
- Express, Yoga, codegen, MongoDB connection, env validation, logging, error format, health route.
- Webhook routes must receive the raw request body so signatures can be checked. Mount them before any JSON body parser.
- Docker Compose for MongoDB, test setup, lint and format scripts, README.
- Create the Postman collection, the local environment and the `yarn test:api` script (see section 8).
- **Done when:** the server starts, `/health` checks the database and passes in Postman, and a sample transaction test passes.

### Feature 2: Admin login and roles
- `seed-owner` script, login, logout, refresh rotation, change password.
- OWNER creates staff, assigns roles, disables accounts. Disabling ends that person's sessions.
- The last active OWNER cannot be disabled or demoted.
- **Done when:** tests cover every role guard and reuse of an old refresh token.

### Feature 3: Audit log and shop settings
- Audit entries: who, what, before, after, when. No edit or delete.
- Settings: shop name, logo, contacts, pickup address, hold time (10 min), deposit percent (50), pay-on-delivery switch and maximum.
- **Done when:** a settings change appears in the audit log.

### Feature 4: Uploads
- Presigned uploads with type and size limits. Verify the real file type after upload.
- Public bucket for product photos, resized to WebP. Private bucket for customer designs, original kept unchanged, read through short-lived signed links.
- Cleanup job for uploads never attached to anything.
- **Done when:** a file with a fake extension is rejected and a design cannot be opened without a signed link.

### Feature 5: Catalogue
- Categories, products, and variants by size and colour with a unique SKU.
- Price, compare-at price, cost, photos per colour, slug, draft / published / archived.
- Public list with search, filters (category, size, colour, price) and sorting. Cost is never exposed publicly.
- **Done when:** drafts are invisible to the public and slugs are unique.

### Feature 6: Online stock
- Receive, adjust and write off, each with a reason. Movement history and low-stock list.
- Reserve, confirm, commit and release functions, plus the job that expires old holds. The job must be safe if two servers run it.
- **Done when:** 50 parallel attempts to buy the last shirt produce exactly one reservation.

### Feature 7: Customer records and phone confirmation
- Tanzanian phone numbers normalised to E.164.
- SMS code: hashed, 5-minute expiry, limited attempts and resends. It only confirms a pay-on-delivery order. It never logs anyone in or creates a session.
- A customer record (name, phone, order history) is created from orders and is visible to staff only.
- **Done when:** expired, reused and guessed codes all fail.

### Feature 8: Delivery
- Zones with name, fee, estimated days, active switch and pay-on-delivery switch.
- Shop pickup as a free option. Optional free delivery above a set amount.
- **Done when:** the fee always comes from the server.

### Feature 9: Cart
- Guest cart identified by an unguessable token.
- `quoteCart` returns lines, delivery fee, total, available payment methods and any stock or price changes.
- A cart does not reserve stock.
- **Done when:** a price change shows up in the quote.

### Feature 10: Checkout and orders
- `placeOrder` in one transaction: re-price, reserve, create the order with snapshots.
- Order number for staff (`W-000001`) plus a random public code for the customer.
- Channel: `WEB` or `TIKTOK_LIVE`. Pay-on-delivery flow with SMS confirmation.
- Public tracking needs the public code and phone number.
- **Done when:** a repeated `clientRequestId` creates one order and any failure leaves no reserved stock.

### Feature 11: Online payments
- `PaymentProvider`: `initiate`, `verify`, `parseWebhook`, `refund` (optional).
- Build the mock provider first and test everything with it. Then **stop and ask me** which gateway account I have. Read its current official documentation before writing the adapter.
- Store webhook events with a unique event ID. Handle duplicates, wrong order and late arrival.
- A job checks pending payments with the gateway in case a webhook was missed. The buyer can retry a failed payment while the hold is active.
- **Done when:** tests cover a duplicate webhook, bad signature, wrong amount, wrong currency and late payment.

### Feature 12: Order processing
- Staff order list with filters, status changes, internal notes, courier name and tracking reference.
- Record cash or mobile money collected at delivery or pickup.
- Cancel, return and refund. If the gateway has no refund API, OWNER records a manual refund with a reference.
- **Done when:** every status change not listed in section 6 is rejected.

### Feature 13: Notifications
- SMS and email templates in Swahili and English: order confirmed, payment received, shipped, ready for pickup, cancelled, refunded.
- Staff alerts for new orders, `REFUND_DUE` and low stock.
- Saved to an outbox inside the same transaction and sent by a job with retries. A failed SMS never breaks an order.
- **Done when:** the same event is never queued twice.

### Feature 14: TikTok live sessions
- Create a session with 1 or 2 products, live price per product, optional quantity limit, maximum per buyer, start and end time, pay-on-delivery switch.
- Statuses: `DRAFT`, `SCHEDULED`, `LIVE`, `ENDED`. Only one session can be `LIVE` at a time.
- Each session gets a short code for `/l/{code}`. A `currentLive` query powers the permanent `/live` page.
- The admin can change products, price or limit while live, and end the session early.
- The live price applies only on the server, only while the session is `LIVE`, and is locked when the order is placed.
- Live quantity is counted atomically with the stock reservation and given back if the order expires or is cancelled.
- An ended link returns the products at their normal price with an `ended` flag, never an error.
- Per-session results: link visits, orders, units, revenue and paid versus unpaid.
- **Done when:** parallel buyers cannot exceed the live limit and an expired session cannot give the live price.

**LAUNCH POINT:** after Feature 14, run Feature 18, then we launch. Features 15 to 17 follow, and we repeat the Feature 18 checks after them.

### Feature 15: Custom DTF orders
- The buyer chooses shirt, colour, sizes, quantity, print position and size, then uploads a design and notes.
- Flow: `SUBMITTED -> QUOTED -> APPROVED -> IN_PRINTING -> PRINTED`, then it joins the normal packing flow. Also `CHANGES_REQUESTED`, `REJECTED` and `CANCELLED`.
- Staff quote the shirt, print and a separate design fee, and can attach a preview. Quotes expire.
- The buyer approves the exact preview and price version, then pays in full or pays the deposit (50% by default). The balance is due at delivery or pickup.
- Printing cannot start before approval and the deposit. Stock is reserved when the deposit is paid. If stock is gone by then, set `REFUND_DUE` and alert the staff.
- **Done when:** changing a quote cancels the earlier approval.

### Feature 16: Discount codes
- Percent or fixed amount, dates, minimum order, total uses and uses per phone number.
- Discounts do not apply to live prices unless the session allows it. Uses are given back when an order expires.
- **Done when:** parallel orders cannot exceed the usage limit.

### Feature 17: Reports
- Sales by day, channel, product, size, colour, zone and payment method.
- Paid revenue is shown separately from unpaid pay-on-delivery orders. Refunds are subtracted.
- Live session comparison, best sellers, stock value and CSV export.
- **Done when:** report totals match a hand-checked seed dataset.

### Feature 18: Security and deployment
- GraphQL depth and complexity limits, CORS allowlist, CSRF protection for cookie requests, security headers, introspection off in production.
- Dockerfile, CI (lint, typecheck, test, build), graceful shutdown, backup and restore instructions, deployment guide.
- Load test on the live checkout.
- **Done when:** CI passes from a clean clone and the restore steps have been tested.

## 8. Postman testing

I test every feature myself in Postman before I confirm it. Keep these files in the repo and update them in every feature:

```
postman/
  pimp-my-t-shirt.postman_collection.json          (Collection v2.1)
  local.postman_environment.example.json           (no real passwords or tokens)
```

1. One folder per feature, numbered in build order: `01 Setup`, `02 Admin login`, and so on.
2. One request per GraphQL operation, using Postman's GraphQL body with example variables that work with the seed data. Webhooks and `/health` are normal HTTP requests.
3. Each request has a clear name, a short description and the role it needs.
4. Use variables such as `{{baseUrl}}`, `{{accessToken}}` and `{{orderId}}`. The login request saves the access token, and create requests save the new ID, so I never copy and paste.
5. Each request has test scripts. GraphQL can return status 200 with an error, so always check `errors` and `data`, not only the status code.
6. Each folder includes the failure cases too: no token, wrong role, invalid input and the main business errors (for example `OUT_OF_STOCK`).
7. In development only, SMS codes are printed in the server console, and the mock payment provider has requests to simulate success, failure, a duplicate webhook and a bad signature. None of this may exist in production.
8. `yarn test:api` runs the whole collection with Newman against a local server with a freshly seeded test database. It must be safe to run many times and must never touch real data.

Postman does not replace the Vitest tests. Parallel cases, such as two buyers taking the last shirt, are tested in Vitest.

## 9. How we work

For each feature:
1. **Plan:** list the files, schema and decisions. Wait for my OK.
2. **Build:** only that feature. Nothing from later ones.
3. **Test:** run lint, typecheck and all Vitest tests. Fix failures. Never skip or weaken a test to make it pass.
4. **Postman:** add this feature's folder to the collection, then run `yarn test:api`. Every request must pass, including those from earlier features.
5. **Report:** what was built, Vitest and Newman results, new env variables, anything unfinished, and a numbered list of the Postman requests I should run, in order, with the expected result of each.
6. **Stop** while I test in Postman. If I report a problem, fix it and add a test for it. Continue only when I write **"confirmed"**. Then commit and move to the next feature.

If something here is unclear or contradictory, ask me. Do not guess about money, stock or payments. Never invent a gateway endpoint or claim a test passed without running it.

**Start now:** reply with a short summary of the project, any questions, and the plan for Feature 1 only. Do not write code yet.
