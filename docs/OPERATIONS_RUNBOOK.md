# RIVÉ — دليل التشغيل (نشر، تراجع، حوادث، أسرار، استعادة)

مكتوب لشخص غير مبرمج. كل أمر هنا يُنسخ كما هو. ما لم يُجرَّب فعليًا مكتوب عليه **(لم يُجرَّب)**.
دليل الإطلاق الأقدم: `docs/RELEASE_RUNBOOK.md`. إعداد GitHub: `docs/GITHUB_SECURITY_SETUP.md`.

## 0. الأرقام التي تهمك
| | القيمة | من أين |
|---|---|---|
| RPO (أقصى بيانات قد تضيع) | حتى 24 ساعة من النسخ الاحتياطية الليلية؛ ودقائق إن كان الحادث داخل نافذة Neon PITR (24 ساعة في الخطة المجانية، حتى 30 يومًا في المدفوعة) | `.github/workflows/backup-database.yml` (يوميًا 01:17 UTC)، `deploy/backup.sh` (03:30 على السيرفر)، `docs/BACKUP.md` |
| RTO (زمن العودة) | **لم يُقَس.** الهدف المقترح: أقل من ساعتين. يُقاس بتمرين الاستعادة في القسم 6 ويُسجَّل هنا | `restore-drill.yml` (أسبوعيًا) يثبت أن النسخة تُفتح، لا الزمن |

## 1. فحص الصحة (قبل وبعد أي نشر)
```
curl -fsS https://api.<DOMAIN>/api/v1/health/live      # {"status":"ok"} = العملية تعمل
curl -fsS https://api.<DOMAIN>/api/v1/health/ready     # تتأكد من قاعدة البيانات
docker compose -f docker-compose.lite.yml -f docker-compose.web.yml ps        # كل الحاويات Up
docker compose -f docker-compose.lite.yml logs --tail=100 backend | grep -i "error\|CRON FAILED"
```
**مراقبة خارجية (UptimeRobot أو Healthchecks.io، مجاني):** أنشئ مراقبًا لكل من: `https://api.<DOMAIN>/api/v1/health/live` كل دقيقة، `https://<DOMAIN>/` كل دقيقتين، `https://admin.<DOMAIN>/login` كل 5 دقائق. التنبيه على تيليجرام أو الإيميل. **(يحتاج حسابك، لم يُنشأ)**.
**نبض للمهام المجدولة:** في Healthchecks.io أنشئ Check باسم "rive cron" (period 20 دقيقة) وأضف في آخر `deploy/cron-job.sh` استدعاء ping عند النجاح، فيصلك تنبيه حتى لو توقفت حاوية الـ cron كلها (الحالة الوحيدة التي لا يكشفها السكربت نفسه).
تنبيه فشل المهام: `deploy/cron-job.sh` يكتب `CRON FAILED` في اللوج ويرسل تيليجرام (مرة/ساعة/مهمة) إن ضُبط `TELEGRAM_BOT_TOKEN` و`TELEGRAM_OWNER_CHAT_ID` في ملف `.env` على السيرفر.

## 2. النشر
**الترتيب عند وجود migration (مهم):** الباك إند أولًا، ثم المتجر والأدمن.
1. ادمج PR الباك (CI أخضر + إذنك). 2. على السيرفر: `bash /opt/rive/rive-backend/deploy/update.sh` (يسحب main للثلاثة، يبني، يشغّل). عند بدء الباك ينفّذ `prisma migrate deploy` تلقائيًا.
3. تحقق: القسم 1. 4. ادمج المتجر والأدمن ثم كرّر الخطوة 2.
**قبل النشر دائمًا:** خذ نسخة احتياطية يدوية: Actions > "Backup database" > Run workflow. وتأكد من نجاح آخر "Restore drill".
**تغييرات بعينها تنسّق في نفس اللحظة:** (أ) صورة الأدمن الجديدة تستمع على المنفذ 8080 و`Caddyfile` يشير إليه: انشر الاثنين معًا بـ `update.sh` (يعيد إنشاء Caddy). (ب) كوكيز الأدمن: انشر الباك أولًا؛ بعد نشر الأدمن سيُطلب من كل المديرين تسجيل الدخول مرة واحدة. (ج) `cron-job.sh` يُركَّب من ملف: تأكد أنه موجود في `deploy/` قبل `up -d`.

## 3. التراجع (Rollback)
**سكربتات (B10، مجرّبة على git مؤقت وdocker وهمي، لم تُجرَّب على سيرفر حقيقي):** `bash deploy/rollback.sh rive-store <commit> [--dry-run]` يرجّع مستودعًا واحدًا لنسخة سابقة ويعيد بناء خدمته فقط (و`--forward` يرجعه لـ main)؛ `update.sh` يرفض لمس مستودع على نسخة منفصلة عمدًا. `bash deploy/maintenance.sh status|on|off` يشغّل/يطفئ وضع الصيانة من السيرفر لو لوحة الأدمن لا تفتح (`--sql` لطباعة الأمر لقاعدة Neon).
**الكود:** `cd /opt/rive/<repo> && git log --oneline -5` ثم `git checkout <commit-قبل-المشكلة>` ثم `bash deploy/update.sh` **لكن** `update.sh` يسحب `main`: لذلك الأسلم أن تُنشئ على GitHub PR بزر "Revert" على الدمج المعيب وتدمجه (لا force-push)، ثم `update.sh`.
**قاعدة البيانات:** كل migration بعد 20261106 لها ملف تراجع في `prisma/rollback/<الاسم>.down.sql` (يشغَّل يدويًا داخل transaction، ويحذف سطر الـ migration من `_prisma_migrations`). الترتيب: ارجع بالكود أولًا (الإصدار الجديد يقرأ الأعمدة الجديدة)، ثم شغّل ملف التراجع: `psql "$DIRECT_DATABASE_URL" -f prisma/rollback/<الاسم>.down.sql`. اقرأ أول سطرين من الملف: يقول ما الذي سيضيع. الفهارس (20261201000000..200) تراجعها بلا فقد بيانات. migration مخزون الإرجاع (…0300) تراجعها تحذف سجل ما أُعيد للرف فقط.
**فشل migration أثناء النشر:** الباك لن يبدأ. شاهد `docker compose logs backend`. إن كان "timed out" على القفل: `npx prisma migrate resolve --rolled-back <الاسم>` ثم أعد التشغيل.

## 4. حادث أمني (اشتباه اختراق أو تسريب)
1. **أوقف النزيف:** فعّل وضع الصيانة من لوحة الأدمن (الإعدادات)، أو `docker compose stop caddy` لقطع الدخول كله.
2. **اجمع الأدلة قبل التغيير:** `docker compose logs --since 24h backend > incident.log`، وصدّر سجل التدقيق من الأدمن (Audit log).
3. **أنهِ الجلسات:** غيّر `JWT_SECRET` (القسم 5) فتسقط كل الجلسات والتوكنات فورًا؛ وغيّر كلمات سر المديرين.
4. **دوّر الأسرار** التي قد تكون تسرّبت (القسم 5). 5. اجمع قائمة الطلبات/العملاء المتأثرين.
6. **الإبلاغ:** القانون المصري 151 لسنة 2020 (حماية البيانات الشخصية) يتطلب إخطار مركز حماية البيانات الشخصية خلال 72 ساعة من العلم بتسريب بيانات شخصية؛ وأبلغ العملاء المتأثرين. استشر محاميًا لصيغة الإخطار. 7. اكتب ما حدث وما أُصلح هنا في هذا المستودع (ملف جديد في `docs/incidents/`).

## 5. تدوير الأسرار
بعد أي تغيير: عدّل `.env` على السيرفر (أو سر GitHub المقابل) ثم `docker compose ... up -d --force-recreate backend` (أو `cron` للمهام).
| السر | أين | الأثر عند التغيير |
|---|---|---|
| `JWT_SECRET` | `.env` | **كل المستخدمين يسجلون الدخول من جديد** (مقصود في الحوادث) |
| `PAYMOB_API_KEY` / `PAYMOB_HMAC_SECRET` | `.env` + لوحة Paymob | غيّر في Paymob أولًا ثم هنا في نفس الدقيقة؛ البطاقات مقفولة الآن فلا أثر على البيع |
| `INTERNAL_CRON_SECRET` | `.env` (الباك والـ cron) + أسرار GitHub | غيّره في المكانين وإلا فشلت المهام المجدولة (ستنبّهك `CRON FAILED`) |
| `TELEGRAM_BOT_TOKEN` | `.env` | أنشئ توكنًا جديدًا من BotFather (الأمر `/revoke`)؛ الباك يعيد تسجيل الـ webhook عند الإقلاع |
| Meta (`META_APP_SECRET`، رمز التحقق، توكن الواتساب) | `.env` + لوحة Meta | غيّر في Meta أولًا |
| `DATABASE_URL` (كلمة سر Neon/Postgres) | `.env` + سر GitHub `PRODUCTION_DATABASE_URL` | Neon: Roles > Reset password ثم حدّث المكانين |
| `CLOUDINARY_API_SECRET`، `EMAIL_PROVIDER_API_KEY` | `.env` | غيّر من لوحة المزوّد |
| `BACKUP_PASSPHRASE` | سر GitHub + `.env` + **مدير كلمات السر** | النسخ القديمة تحتاج القديمة: احتفظ بالاثنتين حتى تنتهي مدة الاحتفاظ (14 يومًا) |
| `TWO_FACTOR_ENCRYPTION_KEY` | `.env` | **لا تغيّره** دون إعادة تشفير أسرار 2FA (وإلا فقد كل المديرين 2FA): اسأل مطوّرًا |
| `STORE_REVALIDATE_SECRET` / `REVALIDATE_SECRET` | `.env` الباك والمتجر | يجب أن يتطابقا |

## 6. استعادة قاعدة البيانات
**تمرين (أسبوعيًا يفعله `restore-drill.yml`، وبيدك مرة قبل الإطلاق وتسجّل الزمن):**
1. افتح أحدث نسخة (من GitHub artifact أو من التخزين الخارجي). 2. `BACKUP_PASSPHRASE=... sh deploy/check-offsite-backup.sh rive-DATE.dump.enc` يثبت أنها تُفتح وبها جداول وكم عمرها (= RPO الحالي).

**RIV-REV-045 — فشل النسخة الخارجية ليس نجاحاً:** `deploy/backup.sh` يحتفظ دائماً بالنسخة المحلية، لكنه ينتهي بالكود **3** (degraded) إذا فشل أو تخطّى الرفع الخارجي (rclone فشل، أو BACKUP_PASSPHRASE ناقص). يكتب الملف `backups/backup-status` (بدون أسرار): `last_local_ok`، `last_offsite_ok` (آخر نجاح خارجي، يُحفظ حتى لو فشلت الجولات التالية)، `result` = ok / local-only / offsite-skipped / offsite-failed. راقب عمر `last_offsite_ok`؛ إن كان أقدم من 36 ساعة فالنسخة الخارجية متوقفة. (التحقق على السيرفر الحقيقي يبقى خطوة خارجية للمالك.)

3. فك التشفير: `BACKUP_PASSPHRASE=... sh -c ". deploy/backup-crypto.sh && rive_decrypt_backup rive-DATE.dump.enc rive.dump"` (صيغة RIVEBK2 موثّقة ضد التلاعب؛ تفشل مع عدم كتابة أي ملف عند خطأ كلمة السر أو تلف/تعديل الملف؛ الملفات القديمة بصيغة openssl تُفتح مع تحذير).
**استعادة حقيقية (لا تفعلها على الإنتاج مباشرة دون إذنك):** أنشئ قاعدة جديدة فارغة (فرع Neon جديد أو Postgres جديد) ثم
`pg_restore --no-owner --no-acl -d "<URL-الجديد>" rive.dump`، شغّل `npx prisma migrate deploy` عليها، غيّر `DATABASE_URL` إلى الجديد، `up -d --force-recreate backend`، افحص القسم 1، ثم الطلبات الأخيرة في الأدمن.
**الاستعادة داخل نافذة Neon (أسرع):** لوحة Neon > Branches > Restore إلى لحظة قبل الحادث (24 ساعة مجانًا).
سجّل هنا الزمن الفعلي عند أول تمرين: `RTO measured: ____ minutes on ____`.

## 7. سيرفر جديد من الصفر (VPS Ubuntu)
1. اشترِ VPS (4 vCPU / 8 GB موصى به للحملات؛ 2 GB للتشغيل الخفيف فقط). افتح المنافذ 80 و443 فقط (UFW: `ufw allow 80,443/tcp && ufw allow 22/tcp && ufw enable`).
2. ثبّت Docker ثم: `mkdir -p /opt/rive && cd /opt/rive && git clone` للمستودعات الثلاثة تحت `/opt/rive/`.
3. `cd /opt/rive/rive-backend/deploy && bash setup-lite.sh` (أو `setup.sh` للتثبيت الكامل بقاعدة محلية)، ويسألك عن النطاق وملف `.env` (انسخ القيم من مدير كلمات السر، لا من محادثة).
4. وجّه DNS (القسم في `docs/CLOUDFLARE_EMAIL_STAGING.md`). 5. `bash update.sh`. 6. فحص الصحة (القسم 1). 7. أعد تسجيل مراقبي UptimeRobot إن تغيّر العنوان.
**(لم يُجرَّب على سيرفر فارغ: يلزم تمرين مرة واحدة قبل الإطلاق).**

## 8. أعراض شائعة
| العرَض | السبب الأرجح | الإجراء |
|---|---|---|
| المتجر يعرض صفحة قديمة | كاش ISR (60 ث) أو CDN | انتظر دقيقة؛ أو بعد تعديل من الأدمن يتحدّث وحده إن ضُبط `STORE_REVALIDATE_URL` |
| `CRON FAILED job=... http=000` | الباك واقع أو الشبكة | `docker compose ps`، `logs backend` |
| الأدمن يعيدك لتسجيل الدخول | انتهت الجلسة أو تغيّر `JWT_SECRET` | سجّل الدخول من جديد |
| 429 على المتجر عند الذروة | حدود المعدل | راجع `THROTTLE_SKIP_INTERNAL=true` و`PUBLIC_READ_THROTTLE_LIMIT` |
| الذاكرة ممتلئة | الباك يصل 1 GB تحت الحمل | `docker stats`; ارفع الخطة أو أضف `mem_limit` |

## مفاتيح لا تُستعاد النسخة بدونها (P2-G-005 + P2b-S3-025)
النسخة الاحتياطية للقاعدة **لا تحتوي** مفاتيح التشفير: توجد فقط في `deploy/.env` على السيرفر. بدونها تُستعاد البيانات لكن: المديرون يفقدون 2FA، وn8n لا يفتح credentials المحفوظة، والنسخ الخارجية المشفّرة لا تُفتح. انسخ هذه القيم الآن في مدير كلمات سر **خارج السيرفر وخارج GitHub**، وحدّثها عند أي تغيير:
| القيمة | تفقدها = تفقد |
|---|---|
| `TWO_FACTOR_ENCRYPTION_KEY` | أسرار 2FA لكل المديرين، ومفاتيح Web Push |
| `N8N_ENCRYPTION_KEY` | كل credentials المخزّنة في n8n |
| `BACKUP_PASSPHRASE` | فتح أي نسخة خارجية مشفّرة |
| `POSTGRES_PASSWORD`, `N8N_DB_PASSWORD` | الدخول لقاعدة البيانات (يمكن إعادة ضبطهما، لكن سجّلهما) |
إجراء الاستعادة: ① أنشئ `deploy/.env` بنفس هذه القيم ② استعد `rive-*.dump` و`n8n-*.dump` بـ`pg_restore` ③ شغّل `docker compose up -d` ④ تأكد من تسجيل دخول مدير بـ2FA وفتح workflow في n8n. `backup.sh` ينتهي بالكود 3 (degraded) إذا لم تُضبط نسخة خارجية، والـdumps التي تُؤخذ قبل wipe/import لا تُحذف تلقائيًا.
