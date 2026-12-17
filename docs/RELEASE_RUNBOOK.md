# RIVÉ — دليل الإطلاق (COD / InstaPay / Vodafone Cash)

الدفع بالبطاقة **مقفول** في هذا الإطلاق: `PAYMOB_CARD_PAYMENTS_ENABLED` غير مضبوط (أو أي قيمة غير `true`).
لا تضبطه إلا بقرار مستقل بعد التحقق الخارجي من Paymob (`docs/PAYMOB_ORDER_ASSOCIATION.md`).

كل ما في هذا الدليل مأخوذ من ملفات المستودع. ما يحتاج قراءة من السيرفر أو قاعدة البيانات الحقيقية
مكتوب عليه **«يُتحقق منه على السيرفر»**، ولم يتحقق منه أحد بعد.

## 1. كيف يتم النشر فعليًا

- السيرفر: `deploy/docker-compose.lite.yml` (backend + n8n + Caddy + cron)، وقاعدة البيانات على Neon.
- التحديث: `bash /opt/rive/rive-backend/deploy/update.sh`. يسحب `main` للمستودعات الثلاثة ثم يبني ويشغّل
  الحاويات. **يعني: لا شيء يُنشر قبل دمج الفروع في `main`**، والمستودعات الثلاثة تتحدث في نفس التشغيل.
- عند بدء حاوية الـ backend ينفّذ `entrypoint.sh` الأمر `npx prisma migrate deploy` ثم يشغّل التطبيق.
  **أي migration لم تُطبَّق ستُطبَّق تلقائيًا عند أول تشغيل.**

## 2. الـ migrations في هذا الإطلاق

| Migration | ماذا تفعل | ملاحظات |
|---|---|---|
| `20261106120000_order_paymob_order_id` | عمود `Order.paymobOrderId` (nullable) + فهرس فريد | إضافة فقط |
| `20261106130000_refund_lifecycle` | جدول `Refund` + فهرس «استرداد نشط واحد لكل طلب» | إضافة + backfill للطلبات المستردة |
| `20261111000000_return_inspection_refund_link` | أعمدة استلام/فحص/قرار في `ReturnRequest`، `Refund.returnRequestId`، قيود CHECK (قيد الحالة `NOT VALID`: لا يفشل على بيانات قديمة) | إضافة فقط؛ معها `rollback.sql`. **شغّل قبلها** `prisma/preflight/20261111000000_return_request_status.preflight.sql` (قراءة فقط) |
| `20261115000000_reconciliation_state` | جدول `ReconciliationState`: قفل التسوية ونقطة استئناف الفحص (F-09 / F-03) | إضافة فقط؛ `prisma/rollback/20261115000000_reconciliation_state.down.sql` |

ما ثبت محليًا على PostgreSQL 16 مؤقت (ليس قاعدة حقيقية):

- قاعدة فارغة: كل الـ migrations (78 الآن) تُطبَّق كلها، و`prisma migrate diff` مقابل `schema.prisma` يعطي «empty migration» (لا drift).
- قاعدة عند الحالة السابقة (43 migration) وفيها طلبات ومرتجعات قديمة: الثلاث الأخيرة تُطبَّق بنجاح،
  لا يتغير أي صف قديم، و`paymobOrderId` يبقى `NULL`.
- القيد `ReturnRequest_approved_after_inspection` مضاف `NOT VALID`: الصفوف القديمة المعتمدة قبل الاستلام
  لا تُفحص ولا تمنع التطبيق.
- كل migration تبدأ بـ `SET lock_timeout = '5s'`: لو الجدول مقفول تفشل بسرعة بلا تغيير، والحاوية لا تبدأ.
  العلاج: `prisma migrate resolve --rolled-back <name>` ثم إعادة التشغيل (مكتوب في رأس كل ملف).

ما **لا يمكن** إثباته من المستودع (يُتحقق منه على السيرفر):

- أي migrations مطبّقة فعلًا على قاعدة الإنتاج.
- وجود نسخة احتياطية حديثة قابلة للاستعادة.
- عدد الصفوف في `Order` و`ReturnRequest` (يؤثر على مدة القفل؛ التغييرات catalog-only فالمتوقع ثوانٍ).

### أوامر تحقق آمنة (قراءة فقط) قبل النشر

```bash
# على السيرفر، من مجلد deploy. لا تغيّر شيئًا.
docker compose -f docker-compose.lite.yml exec backend npx prisma migrate status
# أو مباشرة على قاعدة البيانات:
#   select migration_name, finished_at, rolled_back_at from "_prisma_migrations" order by started_at desc limit 5;
#   select count(*) from "ReturnRequest" where status = 'APPROVED' and "receivedAt" is null;   -- بعد الترقية فقط
```

النتيجة المتوقعة قبل النشر: آخر migration مطبّقة واحدة من `20261106010000_meta_pixel` أو أحدث، ولا يوجد صف
`finished_at IS NULL` (migration فاشلة عالقة).

## 3. ترتيب الإطلاق

1. **نسخة احتياطية:** خذ نسخة الآن (Neon branch/snapshot أو `pg_dump`) وتأكد أنها اكتملت. لا تكمل بدونها.
2. **حالة الـ migrations:** نفّذ أمر التحقق أعلاه.
3. **الإعدادات:** تأكد أن `PAYMOB_CARD_PAYMENTS_ENABLED` غير موجود في `deploy/.env` (أو ليس `true`).
   من لوحة التحكم ← طرق الدفع: الكارت مقفول، وCOD / InstaPay / Vodafone Cash حسب المطلوب.
4. **الدمج:** ادمج فروع الإطلاق في `main` في المستودعات الثلاثة بعد نجاح CI (backend: `test.yml`، admin: `ci.yml`).
5. **النشر:** `bash deploy/update.sh` في وقت هادئ. الـ backend يطبّق الـ migrations ثم يبدأ.
   - لو الـ store والـ admin على Vercel: انشر **backend أولًا**، ثم store، ثم admin.
6. **Health:** `curl -fsS https://api.<domain>/api/v1/health` يجب أن يرجع 200، و`docker compose ps` يظهر
   `backend` و`cron` و`caddy` في حالة Up.
7. **Smoke (يدوي، 10 دقائق):**
   - `GET /api/v1/settings/site/public` فيه `cardPaymentAvailable: false`.
   - صفحة الدفع في المتجر: لا يظهر خيار البطاقة؛ يظهر COD والتحويلات المفعّلة.
   - طلب COD حقيقي صغير، ثم تتبّعه برقم الطلب والموبايل، ثم ظهوره في لوحة التحكم.
   - طلب InstaPay أو Vodafone Cash: رفع صورة التحويل ثم تأكيده من لوحة التحكم.
   - لوحة التحكم: الإعدادات ← طرق الدفع تعرض «الدفع بالبطاقة غير متاح للزباين»؛ صفحات الاستردادات والمرتجعات تفتح.
   - بعد 5–10 دقائق: `docker compose logs --since 15m cron backend | grep -i "expire\|dispatch"` يظهر استدعاءات ناجحة.

### توافق الإصدارات أثناء النشر

| الحالة | النتيجة |
|---|---|
| store جديد + backend قديم | الحقل `cardPaymentAvailable` غير موجود ⇒ خيار البطاقة يختفي. آمن. |
| store قديم + backend جديد | لو مفتاح البطاقة في اللوحة مفعّل: المتجر القديم يعرض البطاقة والـ backend يرفض الطلب برسالة إنجليزية. لا طلب ولا حجز مخزون. تجنّبه بإبقاء المفتاح مقفولًا (الخطوة 3). |
| admin جديد + backend قديم | صفحات الاستردادات والمرتجعات الجديدة تفشل (endpoints غير موجودة). لا تنشر الـ admin قبل الـ backend. |
| admin قديم + backend جديد | يعمل، لكن «اعتماد مرتجع» بالطريقة القديمة يُرفض (مطلوب استلام وفحص أولًا). |

## 4. التراجع (Rollback)

- **الكود:** ارجع `main` للـ commit السابق (revert) وشغّل `update.sh`. الـ migrations الثلاث إضافية، فالكود القديم
  يعمل فوقها **عدا**: اعتماد مرتجع قبل استلامه يُرفض من قاعدة البيانات (القيد الجديد)، وتعديل صف مرتجع قديم
  معتمد دون تغيير حالته يُرفض كذلك. باقي الوظائف (الطلبات، الدفع عند الاستلام، التحويلات) لا تتأثر.
- **لو لزم إزالة قيود المرتجعات** (قرار منك، ويحذف بيانات الاستلام والفحص المسجلة بعد الإطلاق):
  `psql -1 -f prisma/migrations/20261111000000_return_inspection_refund_link/rollback.sql`
  (مُجرَّب محليًا: يزيل القيود والأعمدة وسجل الـ migration). لا يوجد rollback آلي للأخريين؛ هما عمود وجدول
  إضافيان لا يضرّان الكود القديم، فاتركهما.
- **البيانات:** الاستعادة من النسخة الاحتياطية هي الملاذ الأخير فقط، لأنها تمحو الطلبات التي دخلت بعد النسخة.

## 5. المهام المجدولة

- المسؤول الوحيد (RIV-REV-078) هو حاوية `cron` في `docker-compose.lite.yml` (و`docker-compose.yml`): `expire-reservations`
  و`agent-events/dispatch` و`notifications/dispatch` والتقرير اليومي. الفواصل الزمنية الفعلية مكتوبة في ملف الـ compose نفسه
  (راجعه، لا تعتمد على رقم في هذا المستند). تنادي `http://backend:3000` من داخل الشبكة بـ `INTERNAL_CRON_SECRET`.
- Caddy يردّ 404 على `/api/v1/internal/*` من الإنترنت، فـ workflow `expire-reservations.yml` في GitHub Actions
  لا يصل للسيرفر؛ لذلك صار **يدويًا فقط** (بدون جدول زمني) وبمهلة 5 دقائق و`curl --max-time`. البديل لو الـ cron واقف:
  شغّل حاوية cron (`docker compose ps` / `docker compose logs cron`)؛ ولا تفتح `/api/v1/internal/*` للإنترنت أبدًا.
  تأكيد قيمة `API_BASE_URL` وسجل التشغيلات القديمة بند تحقق خارجي منفصل.
- الـ endpoints آمنة للتكرار والتشغيل المتوازي (اختبار `SMOKE-C2`): الطلب المنتهي يُلغى مرة واحدة ومخزونه يرجع مرة واحدة.
- مخرجات `curl` في الحاوية تُرمى (`>/dev/null 2>&1`): فشل الاستدعاء لا يظهر في أي مكان. **يُتحقق منه على السيرفر**
  من لوجات الـ backend (الخطوة 7)، وراقب عدد الطلبات PENDING القديمة في لوحة التحكم.

## 6. متغيرات البيئة

بدون قيم. «إلزامي» = التطبيق لا يبدأ في الإنتاج بدونه (`src/config/environment.validation.ts`).

| المتغير | المستودع | إلزامي؟ | افتراضي آمن؟ | أثره | يبقى مع تعطيل Paymob؟ |
|---|---|---|---|---|---|
| `DATABASE_URL` / `DIRECT_DATABASE_URL` | backend | نعم | لا | الاتصال بالقاعدة والـ migrations | — |
| `JWT_SECRET` (32+ حرفًا) | backend | نعم | لا | أمان الجلسات | — |
| `JWT_EXPIRATION` | backend | نعم | لا | مدة الجلسة | — |
| `TWO_FACTOR_ENCRYPTION_KEY` | backend | نعم عند استخدام 2FA | لا | تغييره يعطّل 2FA المسجّل | — |
| `INTERNAL_CRON_SECRET` (32+) | backend + حاوية cron | نعم | لا | بدونه المهام المجدولة تُرفض (403) | — |
| `ADMIN_INITIAL_PASSWORD` (12+) | backend | نعم | لا | أول حساب أدمن | — |
| `FRONTEND_URL` / `ADMIN_FRONTEND_URL` | backend | نعم | لا | CORS وروابط الرسائل | — |
| `CLOUDINARY_*` (3) | backend | نعم | لا | رفع الصور وصور التحويل | — |
| `EMAIL_PROVIDER_API_KEY` / `EMAIL_FROM_ADDRESS` | backend | نعم | لا | البريد | — |
| `PAYMOB_API_KEY` / `PAYMOB_HMAC_SECRET` / `PAYMOB_INTEGRATION_ID_CARD` | backend | **نعم** (فحص البدء) | لا | التطبيق لا يبدأ بدونها | **نعم، اتركها كما هي** |
| `PAYMOB_PUBLIC_KEY` / `PAYMOB_IFRAME_ID` | backend | لا | نعم | تُستخدم فقط عند فتح البوابة | اتركها |
| `PAYMOB_CARD_PAYMENTS_ENABLED` | backend | لا | **نعم: مقفول** | `true` بالضبط يفتح الدفع بالبطاقة | **لا تضبطه** |
| `TRUST_PROXY_HOPS` / `THROTTLE_SKIP_INTERNAL` | backend | لا | نعم | تحديد المعدل خلف Caddy | — |
| `AGENT_*` / `RIVE_AGENT_WEBHOOK_SECRET` / `TELEGRAM_*` / `WEB_PUSH_*` / `META_*` / `SENTRY_DSN` | backend | لا | نعم (الخدمة تتعطل بهدوء) | إشعارات وتكاملات | — |
| `VITE_API_URL` | admin (وقت الـ build) | نعم | لا | عنوان الـ API، ويدخل في الـ CSP؛ قيمة خاطئة تعطّل اللوحة | — |
| `VITE_CSP_EXTRA_IMG_ORIGINS` | admin (وقت الـ build) | لا | نعم (فارغ) | أصول صور إضافية في الـ CSP | — |
| `VITE_*_ENDPOINT` | admin | لا | نعم (المسارات القياسية) | تجاوز مسارات قديمة | — |
| `NEXT_PUBLIC_API_URL` | store (build + تشغيل) | نعم | لا | بدونه تفشل كل الطلبات؛ الـ build نفسه يطلب الـ API | — |
| `API_INTERNAL_URL` | store (السيرفر) | لا | نعم | عنوان داخلي للـ SSR | — |
| `NEXT_PUBLIC_SITE_URL` / `NEXT_PUBLIC_SEND_UTM` | store | لا | نعم | SEO وتتبع الحملات | — |

لا تطبع قيم هذه المتغيرات في اللوجات أو التقارير.

## 7. ما لم يُغلق (مؤجل بقرار العمل)

التحقق الخارجي من C-01، وPAY-N1، وPAY-N2، وE1–E9. الدفع بالبطاقة **ليس جاهزًا للإنتاج**.


## ملحق (F-03 / F-07 / F-08 / F-09 / F-10): التسوية، قفلها، وترحيل المرتجعات

**قبل نشر الـ migrations (قراءة فقط، يحتاج موافقتك):**
`psql "$DATABASE_URL" -f prisma/preflight/20261111000000_return_request_status.preflight.sql` — يعرض حالات `ReturnRequest` الموجودة والصفوف التي حالتها خارج القائمة المسموحة والصفوف `APPROVED` القديمة. لا يغيّر شيئًا. قيد الحالة يُضاف `NOT VALID`، فلا يفشل الـ migration على بيانات قديمة، لكنه يمنع أي حالة جديدة غير مسموحة. بعد معالجة أي صف مخالف **بقرار منك** شغّل `prisma/preflight/20261111000000_return_request_status.validate.sql`.

**التسوية (`/payments/reconcile` و`/internal/reconcile-paymob`):**
* تعمل تسوية واحدة فقط في أي وقت (جدول `ReconciliationState`، عقد إيجار 90 ثانية يُجدَّد قبل كل صفحة/دفعة ويُفرَج عنه تلقائيًا إذا انهار التشغيل). التشغيل المتزامن يرد `409 RECONCILE_ALREADY_RUNNING` ولا يفعل شيئًا. غياب الجدول (migration لم يُطبَّق) يرد `503 RECONCILE_LOCK_UNAVAILABLE` ولا تبدأ التسوية بلا قفل.
* الفحص يقرأ المرشحين بصفحات (200) بمؤشر ثابت `(createdAt, id)`، حتى 5 صفحات أو 4 دقائق لكل تشغيل، ويرد `scan.hasMore` و`scan.nextCursor`. التشغيل الذي توقف مبكرًا **لا يُعتبر مكتملًا** (`complete: false`)، والتشغيل التالي (بلا `cursor`) يكمل من حيث توقف السابق، ثم يعود الفحص للبداية بعد انتهائه (لإعادة محاولة ما لم يُحسم).
* **الجدولة:** ما زالت معطّلة في `reconcile-paymob.yml`. قبل تفعيلها: تحقق يدويًا من تشغيل واحد كامل في Staging/Sandbox، وراقب `scan.hasMore` و`invalidRecords` و`refundRecovery.failed`. مهلة 10 دقائق للـ workflow أطول من أقصى تشغيل (4 دقائق + آخر دفعة).
* رسالة واتساب "تم التحقق من الدفع" التي ترسلها التسوية تُرسل مرة واحدة لكل طلب (سجل `notification.payment_completed`) بنص يقول إن الدفع **تم التحقق منه** وإن التأكيد متأخر.

**لا تنفّذ أي شيء من هذا على قاعدة دائمة دون موافقتك.** كل الأوامر أعلاه جرّبتها `scripts/test-migrations-local.sh` و`scripts/run-db-tests-local.sh` على PostgreSQL مؤقتة تُحذف بعد التشغيل.


## ملحق 2 (حملة الإصلاح الثانية)
* **migrations الجديدة** (كلها إضافة فقط، كل منها له rollback في `prisma/rollback/`): `20261116000000_reconciliation_lease_scope`، `20261117000000_notification_outbox`، `20261118000000_guest_token_expiry`. تُطبَّق بموافقتك فقط.
* **التسوية:** القفل بتوقيت قاعدة البيانات مع رقم تحقق (fencing)، يُجدَّد قبل كل دفعة من 5 طلبات، وكل نطاق نافذة (`days`) له نقطة استئناف مستقلة. 404 من Paymob = حالة مراجعة لا فشل شبكة؛ 401/403 = توقف مع 502 `PAYMOB_AUTH_FAILED`؛ 429 = توقف هادئ؛ مهلة/5xx = فحص مؤجَّل (النتيجة غير مكتملة). مهلة الـ workflow (10 دقائق) أطول من ميزانية التشغيل (4 دقائق).
* **إشعارات واتساب:** تُكتب في جدول `NotificationOutbox` ضمن نفس معاملة إصلاح الدفع، ويرسلها عامل بإيجار. الحالة غير المحسومة تصبح `UNKNOWN` ولا تُعاد تلقائيًا. خارج نافذة 24 ساعة يلزم **قالب معتمد** من Meta (`WHATSAPP_TEMPLATE_PAYMENT_VERIFIED` و`WHATSAPP_TEMPLATE_LANGUAGE`)، وإلا تصبح `FAILED: TEMPLATE_NOT_CONFIGURED`. **الإرسال الدوري يحتاج استدعاء** `POST /api/v1/internal/notifications/dispatch` من cron (مثل `agent-events/dispatch`): هذا تعديل تشغيلي مطلوب منك ولم يُنفَّذ. حتى ذلك الحين يُرسَل ما يُنشئه كل تشغيل للتسوية فقط.
* **توكن الضيف:** صلاحية 90 يومًا للطلبات الجديدة؛ القديمة بلا صلاحية حتى backfill متعمد (`docs/GUEST_TOKEN_EXPIRY.md`).
* **حالة migration رقم 3:** `docs/MIGRATION_F07_DECISION.md`؛ لا تنشر قبل حسمها.
