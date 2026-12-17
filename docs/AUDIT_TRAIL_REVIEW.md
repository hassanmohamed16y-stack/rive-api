# Admin audit trail review (B6)

`node scripts/audit-coverage.cjs` lists every mutating route (POST/PUT/PATCH/DELETE: 165 found) and whether the service method it calls writes an audit entry (directly, or through a helper in the same file). `src/security/audit-coverage.spec.ts` fails when a **new** mutating route is neither audited nor listed with a written reason in `scripts/audit-coverage.exempt.json`.

It is a review aid, not proof: it follows one call level, and an audit call says nothing about what is written. Roles, permissions, users, refunds, card settlement, order status/shipping, products, prices, coupons, settings, imports, deletion requests and 2FA changes were seen as audited.

## Result

- 165 mutating routes: 119 audited by the check, 46 listed with a reason (customer-side actions on own data, provider webhooks, cron-secret housekeeping, owner test messages, and three where the audit is inside a wrapper the check cannot see: agent status/shipment/note).
- **Fixed in this PR:** the five Google Sheets bulk exports (orders, customers, products, inventory, sales report) wrote no audit entry. They now record who ran them (`google-sheets.export-*`).
- **Left as is, owner decision:** `POST /upload/image` and `/upload/video` (admin file uploads) are not audited. A file only becomes visible when an audited save (product, banner, page) references it.

## Limits

Reading the audit log, its retention, and whether entries can be edited were not reviewed here.
