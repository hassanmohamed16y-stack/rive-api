# Owner to-do (plain language)

Things only you can do. Nobody else can, and the code cannot guess them. Tick them off in any order, except where it says "first".

## A. Do first: safety
1. **Change every key that was ever pasted in a chat, email or screenshot.** Treat it as burnt. Ask for the helper: `bash deploy/rotate-secret.sh --list` shows what can be changed safely.
2. **Turn on 2-step login (2FA)** for: GitHub, Cloudflare, your domain registrar, your email, the RIVÉ admin owner account. Save the recovery codes on paper.
3. **Use a password manager.** The server setup prints passwords once. Save them there.

## B. Settings only you can fill in
4. `GUEST_SESSION_SECRET`: the setup script makes it for you on a new install. Never share it and never change it after launch (everybody's open carts reset if you do). If you have an old install, the update script adds it.
5. `SECURITY_CONTACT` (store): an email or web page where security researchers can write to you, for example `mailto:security@your-domain`. It appears in `/.well-known/security.txt`.
6. Keep `PAYMOB_CARD_PAYMENTS_ENABLED=false` until card payments are tested and you decide to open them.
7. Keep customer accounts closed (`CUSTOMER_REGISTRATION_ENABLED` off). Everyone buys as a guest.

## C. Pages and words to write or read
8. **Static pages with no text yet:** FAQ, return policy, size guide and discreet packaging. Until you write them, the store shows a "coming soon" page (not an error). Write them in the admin (Pages).
9. Check the pages that already have starter text: FAQ, return policy, terms. The starter text is not legal advice.
10. **Read the Arabic WhatsApp message templates** (`docs/OWNER_REVIEW_TEMPLATES.md`). Tick OK or write the change. Wrong words go to real customers.
11. **Privacy page:** add your real company name, address, contact email and commercial registration number. Have it read by a lawyer if you can.

## D. Business decisions (the code works either way)
12. **Returns:** how many days, who pays the return shipping, what the item must look like.
13. **Shipping:** who pays (customer or you), and per-governorate prices.
14. **Free shipping:** yes or no, and from what order total.
15. **Coupons:** are they one use per customer? Without accounts this is only a soft limit (people can use another phone number).
16. **Staff roles:** who gets which role (`docs/STAFF_POLICY.md`). Fewer people with "mark as paid" is safer.

## E. Accounts and keys to get (no one else can)
17. Paymob (sandbox keys first, later live keys), Bosta, Telegram bot for alerts, Cloudinary, Meta pixel and token. Put them only in the server `.env`, never in chat.
18. On GitHub: protect `main` and turn on secret scanning (`docs/OWNER_BRANCH_PROTECTION.md`, `docs/GITHUB_SECURITY_SETUP.md`).

## F. Then
19. Follow `docs/DAY_ONE_SERVER_CHECKLIST.md` with an engineer when the server exists.
20. The open Dependabot pull requests are yours to merge or close. Small updates are usually safe, big version jumps need a test first.
21. **Visit counter:** it is off. Turn it on only after you have read section 7 of `docs/PRIVACY_AND_RETENTION.md` and the cookie banner is live (`VISIT_COUNTER_ENABLED=true` in the store settings).
22. **Staff who confirm payments:** the new permission "confirm payment receipt" goes only to the owner by default. Tick it for any staff role that must confirm bank transfers or cash collected.
23. **Switches to turn on only after the real Paymob sandbox test:** `RETURN_AUTO_CLOSE_ON_REFUND` and `PAYMOB_PARTIAL_REFUND_RECONCILE` (both off now; see section 10 of the day-one checklist).
24. ~~Original audit list (A5)~~ Closed on 17 Dec 2026: the nine items are closed without implementation (see HANDOVER, section 6).
25. **Open the shop:** a new database starts with maintenance mode ON. Turn it off in the dashboard (Settings) once the day-one checks pass.
26. **Search engines:** the site is hidden from search engines until you decide (`SEARCH_INDEXING_ENABLED`, see day-one checklist section 14, item 3).
27. **Campaign tags and the cookie banner:** ad campaign tags (utm) are now saved and attached to orders only for visitors who press "agree". Ad reports will count only those visitors; this is intended.

