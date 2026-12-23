# Progress

Updated after each feature is **confirmed** by the user. See `pimp-my-tshirt-shop-backend-prompt.md` section 7 for the full feature list.

**Next:** Feature 7: Customer records and phone confirmation

## Finished features

| #   | Feature                     | Confirmed on | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| --- | --------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Project setup               | 2026-12-23   | Env added: `NODE_ENV`, `PORT`, `MONGODB_URI`, `LOG_LEVEL`. TypeScript pinned to 6.0.x because typescript-eslint does not support 7 yet. `@public` / `@staff(roles)` guards are in place; `@staff` always fails with UNAUTHENTICATED until Feature 2 adds login. Deferred to Feature 18: graceful shutdown, CORS, security headers.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 2   | Admin login and roles       | 2026-12-23   | Env added: `JWT_ACCESS_SECRET`, `ACCESS_TOKEN_TTL_SECONDS`, `REFRESH_TOKEN_TTL_DAYS`, `SESSION_MAX_AGE_DAYS`, `BCRYPT_COST`, `COOKIE_SAMESITE` (none), `COOKIE_SECURE`, `COOKIE_DOMAIN`, `SEED_OWNER_*`. Added `resetStaffPassword` (approved). Staff changes are not audited yet: Feature 3 must add audit entries to createStaff, updateStaffRole, disable/enableStaff, resetStaffPassword. Login IP limit needs `trust proxy` (Feature 18). CSRF protection for the SameSite=None cookie comes in Feature 18. Dashboard must send one refreshSession at a time.                                                                                                                                                                                                                                                                                                             |
| 3   | Audit log and shop settings | 2026-12-23   | No new env variables. New package: `dataloader`. Audit entries are written inside the same transaction as the change; the model refuses every update and delete. Feature 2 staff changes are now audited. OWNER and MANAGER read `auditLog` (MANAGER sees actor names and emails). Logo is an https URL for now: Feature 4 switches it to an uploaded image. Contact phones must already be E.164: Feature 7 adds normalising local numbers. Feature 18: give the app's database user insert/find only on `audit_log`.                                                                                                                                                                                                                                                                                                                                                         |
| 4   | Uploads                     | 2026-12-23   | Env added: `STORAGE_DRIVER`, `S3_ENDPOINT`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_PUBLIC_BUCKET`, `S3_PRIVATE_BUCKET`, `S3_PUBLIC_BASE_URL`, `S3_FORCE_PATH_STYLE`, `LOCAL_STORAGE_DIR`, `LOCAL_STORAGE_BASE_URL`. New packages: `@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner`, `sharp`, `file-type`. MinIO no longer publishes images, so SeaweedFS is the local S3 (`yarn db:up`, `yarn storage:init`, `yarn test:s3`). `logoUrl` replaced by `logoUploadId`. Designs carry an `uploadKey`: Feature 15 must require it when attaching a design to an order. Feature 5 attaches product photos with `attachUpload`. Fixed in review: Yoga logged every expected error at error level (context `log` removed). Scheduler has no cross-process lock; jobs must be safe to run in parallel (cleanup is). R2 account details needed in Feature 18. |
| 5   | Catalogue                   | 2026-12-23   | No new env variables. Sizes S, M, L, XL, XXL, XXXL (shown as 3XL; GraphQL names cannot start with a digit). Prices on the product with optional per-variant override (choice A). Colours have a colour group (`ColourFamily`) for the storefront filter. Old slugs kept in `product_slugs` and keep opening the product. Only OWNER and MANAGER see cost (separate public types have no cost field). Publishing needs active category, active variant, photo. Variants live in their own collection so Feature 6 can update stock atomically. Stock fields and an in-stock filter come in Feature 6.                                                                                                                                                                                                                                                                           |
| 6   | Online stock                | 2026-12-23   | No new env variables. New setting `lowStockThreshold` (default 3) with an optional per-variant override. Storefront shows only `inStock` / `fewLeft`, never numbers; staff (all roles) see onHand, reserved, available. Receive, adjust and write-off: OWNER and MANAGER, audited, OTHER needs a note. Stock movements are insert-only (shared `makeInsertOnly` with the audit log). Reservations have no API: `reserveStock`, `confirmReservation`, `commitReservation`, `releaseReservation` take the caller's session. A HELD reservation past its expiry can still be confirmed until the job releases it. Expiry job `release-expired-holds` runs every minute, safe on several servers. Fixed in review: settings saved before a field existed broke updates. SeaweedFS Newman run skipped (Docker was not running; this feature does not touch storage).                |

## Build order

- [x] 1. Project setup
- [x] 2. Admin login and roles
- [x] 3. Audit log and shop settings
- [x] 4. Uploads
- [x] 5. Catalogue
- [x] 6. Online stock
- [ ] 7. Customer records and phone confirmation
- [ ] 8. Delivery
- [ ] 9. Cart
- [ ] 10. Checkout and orders
- [ ] 11. Online payments
- [ ] 12. Order processing
- [ ] 13. Notifications
- [ ] 14. TikTok live sessions
- [ ] 18. Security and deployment (launch point)
- [ ] 15. Custom DTF orders
- [ ] 16. Discount codes
- [ ] 17. Reports
- [ ] 18. Security and deployment (repeat checks)

## Follow-ups

- Upgrade to TypeScript 7 once typescript-eslint supports it.
- Feature 10: call `reserveStock` inside `placeOrder`'s transaction; the expiry job must mark the order `EXPIRED` in the same transaction (marked in `releaseExpiredHolds`); live quantity (Feature 14) is counted in that same transaction.
- Feature 12: commit plain-shirt reservations at SHIPPED / PICKED_UP; release on cancel; returned shirts go back through `receiveStock` (reason RETURNED) once staff mark them sellable.
- Feature 15: attaching a customer design must check its `uploadKey`.
- Feature 7: phone normalisation for shop contact phones too.
- Feature 18: `trust proxy` for real client IPs (login rate limit); CSRF protection for cookie requests; insert/find-only DB permissions on `audit_log`; real R2 buckets (public bucket with a custom domain, private bucket with no public access); graceful shutdown must stop the job scheduler.
