# Staff roles as code (B8)


The default roles live in `prisma/staff-policy.ts` (the seed reads it). `src/security/staff-policy.spec.ts` holds them to: only `full_admin` gets the whole catalog; every named permission exists; no staff role holds an owner-only permission (money out, exports/imports, deletes, staff, settings, audit log); support cannot touch products/coupons; sales cannot edit customers. The seed never changes these roles after the first run, so a change here affects new stores only.
