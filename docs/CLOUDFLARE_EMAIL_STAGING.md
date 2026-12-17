# Cloudflare، البريد (SPF/DKIM/DMARC)، وبيئة الاختبار (staging)

كل ما هنا إعدادات خارج الكود تُنفَّذ من لوحات Cloudflare ومزوّد البريد. **لم يُنفَّذ شيء منها** (لا وصول لحساباتك)؛ هذا دليل خطوة بخطوة.

## 1. Cloudflare أمام المتجر (الأثر الأكبر على الحمل: صفحات المنتج تخرج من الحافة)
1. أضف النطاق إلى Cloudflare (الخطة المجانية تكفي) وغيّر الـ nameservers عند المسجّل. 2. DNS: سجلات `A` للنطاق و`www` و`admin` و`api` و`n8n` تشير إلى عنوان السيرفر، **Proxied (سحابة برتقالية)** للمتجر والأدمن؛ لـ`api` كذلك (ثم راجع البند 6). 3. **SSL/TLS > Overview**: الوضع **Full (strict)** (Caddy يملك شهادة صحيحة).
4. **SSL/TLS > Edge Certificates**: فعّل **Always Use HTTPS** و**Automatic HTTPS Rewrites**، و**HSTS** (max-age 6 أشهر ثم 12، includeSubDomains، **بعد** التأكد أن كل النطاقات الفرعية تعمل بـ HTTPS). حد أدنى TLS 1.2.
5. **DNS > Settings**: فعّل **DNSSEC** ثم انسخ سجل DS إلى المسجّل.

### الكاش (Rules > Cache Rules)
| القاعدة | الشرط | الإعداد |
|---|---|---|
| ملفات ثابتة | المسار يبدأ بـ `/_next/static/` | Eligible, Edge TTL سنة (الملفات بأسماء بصمة) |
| صور المتجر | المسار يبدأ بـ `/_next/image` | Eligible, Edge TTL يوم |
| صفحات المتجر | النطاق = نطاق المتجر وNOT مسار يبدأ بـ `/api/`, `/cart`, `/checkout`, `/orders`, `/track` | Eligible, **Respect origin** (المتجر يرسل `s-maxage=60, stale-while-revalidate`) |
| كتالوج الـ API | نطاق `api` والمسار يبدأ بـ `/api/v1/products` أو `/categories` أو `/collections` أو `/banners` أو `/shipping-zones` أو `/settings/site/public` | Eligible, **Respect origin** (الباك يرسل `s-maxage` 15–120 ث) |
| **كل ما عدا ذلك في الـ API** | نطاق `api` وNOT ما سبق | **Bypass cache** |
| الأدمن | نطاق `admin` | Bypass cache (ما عدا `/assets/*`) |
**لا تخزّن أبدًا:** أي رد عليه `Authorization` أو `Cookie` (الباك يرسل له `private, no-store`)، `/api/v1/auth/*`, `/api/v1/orders*`, `/api/guest/*`, `/api/v1/payments/*`. أقصى تأخر للسعر/المخزون بعد تعديل الأدمن: ثوانٍ (إبطال تلقائي إن ضُبط `STORE_REVALIDATE_URL`)، وفي أسوأ حال `s-maxage + stale-while-revalidate` ≈ 90 ثانية للمنتجات. السعر المحاسَب دائمًا من قاعدة البيانات.

### قواعد الأمان (Security > WAF)
- **Managed rules**: فعّل Cloudflare Managed Ruleset و OWASP Core (Sensitivity: Medium، Action: Managed Challenge أولًا ثم Block بعد أسبوع مراقبة).
- **Rate limiting rules** (تكملة لما في الباك، لا بديل عنه):
  - `POST /api/v1/auth/login` و`/api/v1/auth/session/refresh`: 10 طلبات/دقيقة لكل IP → Block 10 دقائق.
  - `POST /api/v1/orders` : 20/دقيقة لكل IP → Managed Challenge.
  - `POST /api/v1/orders/track` و`/coupons/validate`: 20/دقيقة → Managed Challenge.
- **Bot Fight Mode**: on. **Browser Integrity Check**: on.
- **Custom rule**: Block إذا `http.request.uri.path contains "/api/v1/internal/"` (المهام الداخلية لا يجب أن تُرى من الإنترنت؛ Caddy يمنعها أصلًا).
- **Turnstile** (بديل CAPTCHA مجاني): أنشئ Site key و Secret، ضع `TURNSTILE_SECRET` في `.env` للباك. **لا تفعّله قبل أن يعرض المتجر الـ widget** (الحارس جاهز في `common/guards/turnstile.guard.ts` والـ widget لم يُربط بعد).
- **عنوان الزائر الحقيقي:** خلف Cloudflare يصل الباك عبر `Cloudflare → Caddy → backend`، أي قفزتان. اضبط `TRUST_PROXY_HOPS=2` في `.env` وتأكد أن Caddy يقبل `X-Forwarded-For` من نطاقات Cloudflare فقط (`servers { trusted_proxies static <نطاقات Cloudflare من https://www.cloudflare.com/ips/> }` في الكتلة العامة لـ Caddyfile). وإلا ستُحسب كل الطلبات على عنوان Cloudflare وتنهار حدود المعدل. **اختبره بعد التفعيل:** `curl https://api.<DOMAIN>/api/v1/health/live -H 'X-Forwarded-For: 1.2.3.4'` ثم راجع `ip` في اللوج: يجب أن يكون عنوانك أنت لا `1.2.3.4`.
- **Authenticated Origin Pulls** (اختياري): يمنع الوصول للسيرفر إلا من Cloudflare.

## 2. فتح الفهرسة عند الإطلاق (الآن مقفولة)
القفل في موضعين: (1) `Caddyfile.web` يضيف `X-Robots-Tag: noindex` للمتجر عبر `import noindex`: احذف هذا السطر من كتلة المتجر فقط، ثم `docker compose ... up -d --force-recreate caddy`. (2) في المتجر `SEARCH_INDEXING_ENABLED` في `lib/seo.ts` (راجع التعليق هناك) وكذلك `robots.txt`. افتح الاثنين معًا، ثم أرسل `sitemap.xml` إلى Google Search Console. الأدمن والـ API يبقيان `noindex` دائمًا.

## 3. البريد: SPF / DKIM / DMARC (Resend)
المزوّد الحالي Resend (`EMAIL_PROVIDER_API_KEY`, `EMAIL_FROM_ADDRESS`).
1. في Resend > Domains أضف النطاق (يفضّل نطاق فرعي مثل `mail.<DOMAIN>`)، فيعرض 3 سجلات DNS. أضفها في Cloudflare **بحالة DNS only (سحابة رمادية)**:
   - **SPF**: `TXT` على `send.mail.<DOMAIN>` (أو الاسم الذي يعطيه) بقيمة `v=spf1 include:amazonses.com ~all`.
   - **DKIM**: `TXT` بالاسم `resend._domainkey.mail.<DOMAIN>` بالقيمة الطويلة التي يعطيها.
   - **MX** للـ bounces كما يعرض Resend.
2. **DMARC** (أنت تضيفه، Resend لا يضيفه): `TXT` بالاسم `_dmarc.<DOMAIN>`:
   - البداية (مراقبة فقط، أسبوعان): `v=DMARC1; p=none; rua=mailto:dmarc@<DOMAIN>; fo=1`
   - ثم: `v=DMARC1; p=quarantine; pct=100; rua=mailto:dmarc@<DOMAIN>` وبعد شهر `p=reject`.
3. `EMAIL_FROM_ADDRESS=no-reply@mail.<DOMAIN>` (نفس النطاق الموثّق).
4. **التحقق:** أرسل رسالة اختبار من لوحة الأدمن (تنبيه الاختبار) إلى Gmail: "Show original" يجب أن يعرض `SPF: PASS` و`DKIM: PASS` و`DMARC: PASS`. أو استخدم mail-tester.com (**NEEDS EXTERNAL VERIFICATION**).
5. فشل الإرسال لا يكسر الطلب: إشعارات العملاء تمر عبر outbox بإعادة محاولة، وهذا مغطى باختبارات (`notification-outbox`).

## 4. تصميم بيئة staging (بلا مشتريات حقيقية)
الهدف: اختبار Paymob sandbox و E2E الحي دون المساس بالإنتاج.
- **سيرفر/نطاق منفصل:** `staging.<DOMAIN>` + `api.staging.<DOMAIN>` + `admin.staging.<DOMAIN>` (نفس compose بملف `.env` مختلف). **كله `noindex` وخلف Cloudflare Access أو Basic Auth.**
- **قاعدة منفصلة:** فرع Neon جديد من نسخة الإنتاج **بعد إخفاء البيانات** (anonymise: أسماء وهواتف وعناوين وإيميلات إلى قيم وهمية) أو قاعدة فارغة + `prisma migrate deploy` + بيانات ملف seed للاختبار. **لا نسخ حرفي لبيانات العملاء إلى staging.**
- **Paymob:** حساب/إعداد **اختبار (sandbox)**: مفاتيح `PAYMOB_*` الخاصة به، و`PUBLIC_API_URL=https://api.staging.<DOMAIN>` ليصل الـ webhook. `PAYMOB_CARD_PAYMENTS_ENABLED=true` **في staging فقط**. بطاقات الاختبار من وثائق Paymob؛ لا أموال حقيقية.
- **خدمات أخرى:** Cloudinary: cloud منفصل أو مجلد `staging-`؛ Resend: نطاق اختبار أو `EMAIL_PROVIDER_API_URL` موجّه إلى MailHog؛ Telegram/Meta/WhatsApp: بوتات/تطبيقات اختبار، أو اتركها فارغة (تتعطل بأمان).
- **E2E الحي:** متجر `tests-e2e` يعمل بـ `E2E_TARGET_ENV=staging` ومتغيرات `STORE_URL`, `API_URL`, `ADMIN_URL` (انظر `scripts/e2e-preflight.mjs`: يرفض الإنتاج صراحة). يشغَّل من GitHub Actions `e2e.yml` يدويًا بأسرار staging فقط (Environment باسم `staging`).
- **قبل كل إطلاق:** (1) نشر على staging، (2) تجربة طلب COD + InstaPay + استرجاع + مرتجع، (3) فتح الأدمن وتجربة تسجيل الدخول والخروج وتعدد التابات.
- **التكلفة التقريبية:** فرع Neon مجاني، سيرفر 2 vCPU/2 GB حوالي 5–10 دولار/شهر (راجع الأسعار الحالية).
