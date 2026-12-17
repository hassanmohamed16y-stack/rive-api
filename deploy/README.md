# تشغيل RIVÉ كله على سيرفر واحد

المتجر + الأدمن + الباك اند + قاعدة البيانات + n8n على VPS واحد (Contabo Cloud VPS 4).
كل حاجة بتشتغل بـ Docker، وشهادات https أوتوماتيك.

## 1) اشتري السيرفر
- Contabo > Cloud VPS 4، النظام **Ubuntu 24.04**، المكان **Germany**.
- هيبعتلك على الإيميل: **عنوان IP** وكلمة سر `root`.

## 2) وجّه الدومين (egyhosting.com > إدارة DNS لـ riveeg.com)
اعمل 5 سجلات من نوع **A** كلهم بنفس الـ IP بتاع السيرفر:

| الاسم (Host) | النوع | القيمة |
|---|---|---|
| `@` | A | IP السيرفر |
| `www` | A | IP السيرفر |
| `admin` | A | IP السيرفر |
| `api` | A | IP السيرفر |
| `n8n` | A | IP السيرفر |

لو فيه سجلات A قديمة لنفس الأسماء (Vercel مثلًا) امسحها. التغيير ممكن ياخد من دقايق لساعات.

## 3) مفتاح قراءة من GitHub
الأدمن والمتجر ريبوهات خاصة، فالسيرفر محتاج مفتاح قراءة بس:
1. GitHub > Settings > Developer settings > Personal access tokens > **Fine-grained tokens** > Generate.
2. Repository access: اختار الثلاث ريبوهات (`rive-api`, `rive-dashboard`, `rive-storefront`).
3. Permissions > Repository > **Contents: Read-only**.
4. انسخ المفتاح (بيظهر مرة واحدة).

## 4) ادخل على السيرفر
من الموبايل: حمّل **Termius**، New Host، حط الـ IP، المستخدم `root`، وكلمة السر.

## 5) شغّل التثبيت
```
curl -fsSL https://raw.githubusercontent.com/hassanmohamed16y-stack/rive-api/main/deploy/setup.sh -o setup.sh && bash setup.sh
```
- هيسألك عن المفتاح من الخطوة 3، وبعدين على قيم الخدمات (Paymob / Cloudinary / Resend ...). انسخها من Vercel (مشروع rive-backend > Settings > Environment Variables).
- أول بناء ياخد 10-20 دقيقة. في الآخر هيطبعلك الروابط وبيانات دخول الأدمن (الإيميل اللي كتبته (`SEED_ADMIN_EMAIL`) + كلمة سر مولّدة). احفظها.

> لو الدومين لسه ما شاورش على السيرفر، شهادات https هتتأخر لحد ما يشاور. مفيش ضرر.

## 6) انقل البيانات الحالية (اختياري)
لو عاوز بياناتك القديمة من Prisma Postgres:
```
bash /opt/rive/rive-backend/deploy/import-db.sh 'postgres://USER:PASS@HOST:5432/DB?sslmode=require'
```
(الرابط المباشر من Prisma Console، مش اللي بيبدأ بـ prisma+postgres). لو فيه 2FA مفعّل، حط `TWO_FACTOR_ENCRYPTION_KEY` القديم في `deploy/.env` وشغّل `update.sh`.

## 7) فعّل ربط الـ AI agent (n8n)
1. افتح `https://n8n.riveeg.com` واعمل حساب صاحب السيرفر.
2. استورد/اعمل الـ workflow P1-01. المفتاح السري بيتقري من `$env.RIVE_AGENT_WEBHOOK_SECRET` (موجود جاهز في n8n).
3. على السيرفر: `nano /opt/rive/rive-backend/deploy/.env` وغيّر `AGENT_EVENTS_ENABLED=false` إلى `true`، وبعدين:
   `cd /opt/rive/rive-backend/deploy && docker compose up -d backend`

## 8) حدّث الروابط عند الخدمات الخارجية
غيّر عنوان الـ webhook عندهم لـ `https://api.riveeg.com/...` بدل رابط Vercel القديم:
- Paymob (callback)
- WhatsApp / Meta (webhook + verify token)

## 9) نسخة احتياطية خارج السيرفر (مهم)
النسخة اليومية على السيرفر نفسه لوحدها مش كفاية: لو السيرفر اتمسح بتضيع معاه. اربطها بمكان خارجي مرة واحدة (مثلًا Backblaze B2، فيه 10 جيجا مجانًا):
1. اعمل حساب B2 وBucket خاص (Private) اسمه مثلًا `rive-backups`، وبعدها App Key جديد وانسخ `keyID` و`applicationKey`.
2. على السيرفر:
   ```
   cd /opt/rive/rive-backend/deploy
   mkdir -p rclone
   docker compose run --rm --entrypoint sh backup -c "apk add --no-cache rclone >/dev/null && rclone config"
   ```
   اختار `n` (New remote)، الاسم `b2`، النوع `Backblaze B2`، وحط `keyID` و`applicationKey`.
3. فعّل الرفع:
   ```
   echo 'BACKUP_RCLONE_REMOTE=b2:rive-backups' >> .env
   docker compose up -d backup
   docker compose exec backup sh /usr/local/bin/backup.sh
   ```
   لازم تلاقي السطر `off-server copy ok`. (ملف `deploy/rclone` فيه مفاتيحك، مش بيترفع على GitHub.)

## بعد كده
- **تحديث بعد أي تعديل:** `bash /opt/rive/rive-backend/deploy/update.sh`
- **نسخ احتياطي:** أوتوماتيك كل يوم 3:30 الصبح في `deploy/backups` (آخر 14 يوم). حمّل نسخة بعيدة من وقت للتاني.
- **حالة الخدمات:** `cd /opt/rive/rive-backend/deploy && docker compose ps`
- **لوج خدمة:** `docker compose logs --tail 100 backend`
- **ملف الإعدادات السري:** `deploy/.env` (مش في git، ماتبعتوش لحد).

---

## نسخة خفيفة للسيرفر الصغير (2 جيجا رام): `setup-lite.sh`
- على السيرفر: الباك اند + n8n + Caddy + cron بس.
- المتجر والأدمن يفضلوا على Vercel، وقاعدة البيانات على Neon.
- مفيش GitHub token (الباك اند ريبو عام). الأسرار بتتلصق على السيرفر نفسه ومش بتظهر.
```
curl -fsSL https://raw.githubusercontent.com/hassanmohamed16y-stack/rive-api/main/deploy/setup-lite.sh -o setup-lite.sh && bash setup-lite.sh
```
- سجلات A المطلوبة: `api` و`n8n` بس (DNS only).
- أوامر التشغيل: `docker compose -f docker-compose.lite.yml ps | logs | up -d`.
- التحديث: `git -C /opt/rive/rive-backend pull && cd /opt/rive/rive-backend/deploy && docker compose -f docker-compose.lite.yml build && docker compose -f docker-compose.lite.yml up -d`.
- النسخ الاحتياطي للقاعدة من لوحة Neon، مش من السيرفر.

### نقل المتجر والأدمن للسيرفر الخفيف
بعد `setup-lite.sh`: `bash /opt/rive/rive-backend/deploy/add-web.sh` (بيعمل مفتاح قراءة لكل ريبو خاص ويستناك تضيفه في GitHub). بعده تشغّل بـ:
`docker compose -f docker-compose.lite.yml -f docker-compose.web.yml ps | logs | up -d`.

## إصدار قاعدة البيانات: Postgres 16 فقط
كل الملفات (compose للـ VPS والـ lite والـ root، الـ CI، النسخ الاحتياطي والاستعادة، `wipe`/`live-check`/`move-database`) على **Postgres 16** (P2-G-002). مجلد بيانات أنشأه Postgres 17 أو 18 **لا يشتغل** تحت 16: على سيرفر قديم قبل أول `update.sh` خُد نسخة بـ`backup.sh` ثم أعد بناء الحجم واستعد النسخة، أو أبقِ الصورة القديمة مؤقتًا. التركيبات الجديدة لا تتأثر.

## بيئة `production` على GitHub
workflows الإنتاج (`migrate-production`, `setup-new-database`, `add-governorates`) تعمل داخل Environment اسمه `production`. أنشئه من Settings → Environments → New environment، وفعّل **Required reviewers** (أنت)، وضع `PRODUCTION_DATABASE_URL` وغيرها كـ Environment secrets بدل Repository secrets. بدون reviewers تعمل لكن بلا موافقة يدوية.

## n8n: قاعدة بيانات محدودة، واجهة مقفولة، توكن مقيّد
- **دور قاعدة بيانات خاص:** n8n يتصل بدور `n8n` (ليس superuser ولا يملك قاعدة المتجر). السيرفر الجديد يأخذه من `setup.sh`؛ **السيرفر القديم:** ضع `N8N_DB_PASSWORD=<كلمة سر>` في `deploy/.env` ثم `bash deploy/n8n-db-role.sh` (آمن للتكرار)، و`update.sh` يعيد تشغيله تلقائيًا.
- **الواجهة:** `n8n.<domain>` يعرض المحرّر فقط للعناوين في `N8N_UI_ALLOWED_IPS` (مثال: `203.0.113.7 198.51.100.0/24`). فارغ = لا أحد (آمن). الـwebhooks (`/webhook/*`) تبقى مفتوحة لأنها موقّعة وتستدعيها Bosta والباك اند. افتح الواجهة قبل إنشاء حساب المالك من IP أنت تتحكم فيه فقط.
- **Cloudflare أمام السيرفر:** القفل بيقارن بـ`client_ip` (مش `remote_ip`)، فبيشوف عنوان الزائر الحقيقي من `CF-Connecting-IP` **بس لو الاتصال جاي من نطاقات Cloudflare** (`trusted_proxies` في أول كل Caddyfile). من غير Cloudflare مفيش تغيير. القائمة منسوخة من النطاقات المنشورة، **راجعها دوريًا** على https://www.cloudflare.com/ips/ وحدّثها في الملفات التلاتة (اختبار بيتأكد إنها متطابقة). لو استخدمت Cloudflare Tunnel (cloudflared على نفس السيرفر) الاتصال بييجي من عنوان محلي مش من نطاق Cloudflare: ضيف عنوان الـtunnel في `trusted_proxies` وإلا هيظهر عنوانه هو.
- **Agent API:** لم يعد مكشوفًا من الإنترنت (Caddy يرجّع 404 لـ`/api/v1/agent/*`؛ n8n يناديه داخليًا على `http://backend:3000`)، وفي الإنتاج لا يقبل إلا توكن مقيّد `AGENT_SERVICE_TOKENS` (يولّده `setup.sh` باسم `n8n`)، والتوكن القديم كلي الصلاحية يُتجاهل. سيرفر قديم: ضع `AGENT_N8N_TOKEN=<توكن 32+>` و`AGENT_SERVICE_TOKENS=n8n|read+orders:write+alerts:write|<نفس التوكن>` في `.env`.
- **لم يُنفَّذ بعد (3.10):** `N8N_BLOCK_ENV_ACCESS_IN_NODE=false` ما زال مضبوطًا لأن الـ workflows الحالية تقرأ أسرارها من `$env`؛ نقلها لـ n8n Credentials ضمن إعادة كتابة الـ workflows.
