# n8n workflows

52 workflow files (P1-P4). Import on the server (one script: settings go into the workflow text, secrets become n8n credentials, workflows stay INACTIVE):

    cd /opt/rive/rive-backend/deploy
    bash n8n/import.sh            # lite: COMPOSE_FILES="-f docker-compose.lite.yml" bash n8n/import.sh

Then publish by hand, in this order: `wfp001` (P0-01 backend gateway), `wfp108`'s dependencies `wfp105`, then `wfp108`, then the rest. Full details and the credential table: `docs/DEPLOY_STAGING.md` section 6.

Notes:
- Active now: P1-01 (webhook inbox). P1-02 (new order), P1-03 (payment watch) and P1-04 (orders store) are sub-workflows called by P1-01. They must be published too (`n8n publish:workflow --id=wfp102`, `--id=wfp103`, `--id=wfp104`), otherwise n8n says "Workflow is not active".
- Importing replaces a workflow and turns it off, so after re-importing P1-01 publish it again (n8n UI, or `n8n publish:workflow --id=wfp101`).
- Telegram messages for orders/payments/stock/admin come from the backend. The workflows here must not send a second copy of them.
- P1-01 and P4-08 do not hold the signing secret: they ask the backend (`POST /api/v1/agent/webhook-signature/verify`, through P0-01).
- P1-05 and P1-06 use Telegram credentials (create them in n8n > Credentials).
- No secrets or hostnames are stored in these files. The owner's Telegram id is never written in the repository files: `n8n/import.sh` writes `TELEGRAM_OWNER_CHAT_ID` from `deploy/.env` into the imported copy (empty = nobody counts as owner). `$env` is closed to workflows (N8N_BLOCK_ENV_ACCESS_IN_NODE=true).

## payment_method in events (RIV-REV-055)
`order.payment_method` is one of `CARD` (online card), `COD`, `INSTAPAY`, `VODAFONE_CASH`. Transfers are never reported as `CARD`: they are confirmed by a person from the customer's screenshot. A consumer must treat any value other than `COD` / `INSTAPAY` / `VODAFONE_CASH` as card only as a last resort.

## Data tables used by P1-04
P1-04 stores orders and customers in two n8n data tables (n8n > Data tables). They are looked up by name, so create them once on a new server:
- `rive_orders`: order_id, order_number, created_at, channel, payment_method, order_state, customer_name, phone, governorate, coupon_code, utm_source, utm_campaign, profit_status, status_updated_at (string); is_test (boolean); items_count, subtotal, discount, shipping, cod_fee, total, profit (number).
- `rive_customers`: phone, customer_name, first_order_at, last_order_at, last_order_number (string); orders_count, total_spent (number).
Profit stays empty (`INCOMPLETE_NO_COST`) until product costs are recorded; no number is invented.


## P1-05 موزّع التنبيهات (sub-workflow، لازم Published: `n8n publish:workflow --id=wfp105`)

- بيستقبل `alert_source / alert_code / alert_ref` (واختياري `text`) من باقي الـ workflows.
- 🔴 بيتبعت فورًا على تليجرام (نفس بوت الباك اند) ومايتكررش قبل 60 دقيقة. 🟡 ملخص كل ساعتين. 🟢 بيتسجّل للتقرير اليومي. 🛍️ مبيعات بتتتخطى (الباك اند بيبعتها).
- الإرسال بـ HTTP على Telegram API بـ credential اسمه `Rive Telegram bot` بيتعمل من `TELEGRAM_BOT_TOKEN` في `.env` عن طريق `n8n/import.sh`، و`TELEGRAM_OWNER_CHAT_ID` بيتكتب في الـ workflow وقت الاستيراد (مفيش أسرار في الملف ولا في بيئة n8n).
- جدول `rive_events` (P1-01، منع التكرار الدائم): dedup_key (المصدر:event_id:النوع)، event_type، received_at (نصوص). لازم يتعمل قبل تفعيل P1-01. كل حدث حقيقي جديد بيتسجّل فيه قبل التوجيه، وأي وصول تاني لنفس المفتاح بيتحسب DUPLICATE حتى بعد إعادة تشغيل n8n. لو وصل نفس الحدث مرتين في نفس اللحظة الصف الأقدم بس هو اللي بيكمّل. الجدول بيكبر صف لكل حدث: نظّفه كل فترة (مثلاً صفوف أقدم من 90 يوم) من واجهة Data Tables.
- جدول `rive_alerts` في n8n Data Tables: alert_key, level, source, code, ref, message, status (SENT / PENDING / DIGESTED / UNSENT), last_at (string)، count (number).

## P1-07 المطابقة الليلية (published workflow مجدول، id: wfp107)

- كل ليلة 3 الفجر (القاهرة) بيقرا `GET /api/v1/agent/payments` (آخر 72 ساعة) ويدوّر على عدم اتساق بين الدفع والطلب، وكل ملاحظة تتحول لتنبيه عبر P1-05 (لازم wfp105 يكون Published).
- ده فحص اتساق داخلي مش مقارنة مع Paymob نفسه (محتاجة مفاتيح Paymob، مع P1-10). مفيش ملاحظات = مفيش رسالة.

## P1-08 تنبيه فشل الـ workflows (Error workflow، id: wfp108، لازم Published)

- أي workflow فشل (P1-01/02/03/04/05/07 متظبط عليهم `settings.errorWorkflow = wfp108`) بيوصل تنبيه 🔴 WORKFLOW_FAILED عن طريق P1-05، ولو P1-05 نفسه وقع بيتبعت تليجرام مباشر. التوكنات بتتشال من نص الخطأ.
- الترتيب عند التحديث: استيراد P1-08 ونشره **الأول**، وبعدين باقي الـ workflows (P1-01/02/03/04/05/07) ونشرهم، وبعدين ريستارت.
- مؤجّل: صرف Claude/واتساب وسقف التكلفة، رصد المجدول اللي ماشتغلش (مفيش مصدر بيانات حقيقي لسه).

## P1-09 التقارير الأسبوعية والشهرية (workflow مجدول، id: wfp109)

- أسبوعي كل سبت 9 الصبح، شهري أول الشهر 9 الصبح (توقيت القاهرة)، بيقرا `GET /api/v1/agent/orders` صفحة صفحة ويبعت التقرير لتليجرام (نفس بوت الباك اند). الربح مش متاح لأن مفيش تكلفة منتجات. Sheets وواتساب مؤجلين.
- بيستخدم `this.helpers.httpRequest` جوه Code node (لو فشل بيوصل تنبيه من P1-08).

## P1-10 أرقام الإعلانات (workflow مجدول، id: wfp110)

- كل يوم 10 الصبح: مصروف امبارح (من جدول n8n `rive_ad_spend`: date `YYYY-MM-DD`، spend بالجنيه، note) + طلبات الباك اند = تكلفة الطلب وROAS، على تليجرام. جدول فاضي = مفيش رسالة؛ يوم ناقص = تنبيه 🟡 ADS_SPEND_MISSING عبر P1-05.
- `ROAS_ALERT_BELOW` فاضي لحد ما يتحدد. تسوية Paymob/البنك والربح بعد الإعلانات مؤجلين.

## P1-11 فحص الطلب الجديد (sub-workflow، id: wfp111، لازم Published)

- P1-02 بيسلّمه كل طلب جديد (بالتوازي مع P1-04). بيفحص العنوان (🟡) ورقم العميلة في جدول `rive_blacklist` (🔴 BLACKLISTED_CUSTOMER_ORDER). الطلب مابيتغيّرش: بيتكتب عليه ملاحظة في الأدمن وبيتبعت تنبيه عبر P1-05.
- المحافظة مش بتتفحص (بتتختار من مناطق الشحن). أوامر القائمة السوداء من تليجرام ومنع الطلب في الباك اند مؤجلين.
- ترتيب التحديث: استيراد ونشر P1-11 **و**P1-02 **و**P1-05، وبعدين ريستارت.

## P1-12 الأمان والتحكم (sub-workflow، id: wfp112، لازم Published)

- P1-01 بيوجّه حدث `admin.login` ليه. بيفحص: أدمن مش معروف 🔴، 3 محاولات فاشلة+ من نفس الـIP خلال 30 دقيقة 🔴 (POSSIBLE_ATTACK)، أدمن معروف من IP جديد 🟡. أول أدمن بيدخل بيتسجّل تلقائي في `rive_known_admins` (لما الجدول فاضي) وبيجيلك 🟡.
- كل يوم 9 الصبح: جدول `rive_tokens` (name، expires_at بصيغة YYYY-MM-DD، note): منتهي 🔴، باقي 7 أيام أو أقل 🟡. جدول فاضي = مفيش حاجة.
- جداول: `rive_known_admins` (admin_id، label)، `rive_admin_logins` (بيتملي لوحده)، `rive_tokens`.
- مؤجّل: أوامر تليجرام (اوقف/شغل المتجر والبوت) ومفتاح الغياب: محتاجين إضافة في الباك إند وقرارات منك.
- ترتيب التحديث: استيراد ونشر P1-12 **و**P1-01، وبعدين ريستارت.

## P1-13 الحماية التشغيلية

- **بوابة الإرسال** (sub-workflow، id: wfp113، لازم Published): أي workflow يبعت لعميلة يستدعيها الأول ويبعت بس لو `allowed = true`. `SEND_MODE` فاضي = ممنوع، `SANDBOX` = أرقام `ALLOWED_TEST_RECIPIENTS` بس، `LIVE` = حقيقي. التسويق محتاج opt-in (لسه مش موجود في الباك إند = ممنوع فعليًا). المتغيرات في `.env` على السيرفر ثم `docker compose up -d n8n`.
- **الطلبات التجريبية:** P1-09 وP1-10 بيستبعدوا الطلبات المعلّمة `is_test` في `rive_orders` (الباك إند بيعلّم الأحداث تجريبية لما `AGENT_EVENTS_TEST=true`).
- **نسخة احتياطية يومية:** `deploy/backup-n8n.sh` من cron على السيرفر (workflows + لقطة قاعدة n8n)، 14 يوم، مفيش مفاتيح مطلوبة. السطر: `30 3 * * * /opt/rive/rive-backend/deploy/backup-n8n.sh >> /var/log/rive-n8n-backup.log 2>&1`.
- ترتيب التحديث: استيراد ونشر P1-13 **و**P1-09 **و**P1-10، وبعدين ريستارت.

## P4-07 صحة الموقع (id: wfp407، لازم Published)

- كل 5 دقايق: بيفحص المتجر ولوحة الأدمن والـ API. فشل مرتين ورا بعض = 🔴 SITE_DOWN (بيتكرر كل ساعة لحد ما يرجع)، ولما يرجع 🟢 SITE_RECOVERED. أي رد 5xx أو مفيش رد يتحسب فشل.
- كل يوم 9 الصبح (القاهرة): شهادة SSL لكل دومين (14 يوم أو أقل 🔴)، وانتهاء الدومين `.com` من RDAP (30 يوم 🟡، 7 أيام 🔴). لو الفحص نفسه مقدرش يشتغل 🟡 SITE_CHECK_UNAVAILABLE.
- جدول الحالة: `rive_site_state` (target، down، fails، since، detail). الدومين من `SITE_DOMAIN` أو من `N8N_HOST`.
- محتاج `NODE_FUNCTION_ALLOW_BUILTIN=crypto,tls` (اتضاف في الـ compose، يحتاج `docker compose up -d n8n`).
- مؤجّل: معدل أخطاء 5xx (محتاج مصدر لوجات).
- ترتيب التحديث: استيراد ونشر P4-07 **و**P1-05، وبعدين ريستارت.

## P4-08 سلامة الموقع: النسخ الاحتياطية (id: wfp408، لازم Published)

- `deploy/backup-n8n.sh` بعد كل تشغيل بيبعت النتيجة (OK أو FAILED) لـ `/webhook/rive-backup` موقّعة بنفس `RIVE_AGENT_WEBHOOK_SECRET` (السكريبت بيقراه من `deploy/.env` وبيمرّره للأمر ده بس؛ n8n نفسه مش بيحتفظ بيه، والتحقق بيتم في الباك إند). لو التبليغ فشل السكريبت مش بيتأثر.
- FAILED = 🔴 BACKUP_FAILED فورًا (ومنها خروج السكريبت بخطأ لو لقى سر جوه workflow). توقيع غلط = 🔴 REJECTED_SIGNATURE.
- كل يوم 10 الصبح: مفيش نسخة ناجحة من 48 ساعة = 🔴. لو مفيش أي تسجيل لسه = 🟡 BACKUP_NOT_REPORTED.
- جدول `rive_backups` (name، last_status، last_at، last_ok_at، last_detail).
- مؤجّل: فشل النشر (محتاج ربط GitHub Actions) وسجل تغييرات الأدمن. قاعدة المتجر على Neon ولها نسخها هناك.
- ترتيب التحديث: `git pull` ثم استيراد ونشر P4-08 **و**P1-05، وبعدين ريستارت. بعد كده شغّلي `deploy/backup-n8n.sh` مرة يدوي وتأكدي إن الجدول اتملى.

## P2-15 تأكيد طلبات COD (id: wfp215، لازم Published)

- وضع "تنبيه ليكي تتصلي" + إلغاء تلقائي (من غير واتساب). كل نص ساعة بيقرا طلبات `PENDING` من الباك إند: طلب COD مستني تأكيد بعد ساعتين = 🟡 COD_CALL_CUSTOMER (فيه الرقم والمبلغ).
- بعد 24 ساعة من غير تأكيد: بيتلغى تلقائي عن طريق الباك إند (`POST /agent/orders/:id/status` = CANCELLED، والباك إند بيفك المخزون) + 🔴 COD_CONFIRM_TIMEOUT_CANCELLED. التأكيد بيتم من لوحة الأدمن (الطلب بيبقى CONFIRMED فمابيتلغيش).
- أمان: طلبات أقدم من 7 أيام مابتتلمسش. لو المرشحين للإلغاء أكتر من 5 في مرة واحدة ولا واحد بيتلغى وبيجيلك 🔴 تنبيه واحد.
- مؤجّل: رسالة واتساب للعميلة.

## P4-09 الأمان المتقدم: عمر الأسرار (id: wfp409، لازم Published)

- كل يوم 9:05: جدول `rive_secrets` (name، rotated_at بصيغة YYYY-MM-DD، note). سر عدّى 90 يوم = 🟡 SECRET_ROTATION_DUE. الجدول فاضي = مفيش حاجة.
- مؤجّل: وضع الضغط، نتيجة k6، حد الطلبات.
- ترتيب التحديث: استيراد ونشر P2-15 **و**P4-09 **و**P1-05، وبعدين ريستارت.

## P3-10 العملاء: الشرائح (id: wfp310، لازم Published)

- كل يوم 4 الفجر: بيحسب شريحة كل عميلة من `rive_orders` (من غير الطلبات التجريبية) ويكتبها في `rive_customers` (عمودي `segment` و`segment_at`). بيحدّث بس اللي شريحتها اتغيّرت.
- الشرائح بالترتيب: RISKY (ألغت 3+) > VIP (5+ طلبات) > IDLE (آخر طلب من 60 يوم+) > REPEAT (طلبين+) > NEW (طلب واحد خلال 30 يوم) > REGULAR. الأرقام ثوابت في أول الكود.
- عميلة بقت RISKY = 🟢 CUSTOMER_TAGGED_RISKY (في التقرير اليومي). مابيغيّر أي طلب.
- مؤجّل: الإحالة (الباك إند فيه referrals) و"نبّهني لما يرجع" (محتاجة واتساب).
- ترتيب التحديث: استيراد ونشر P3-10، وبعدين ريستارت.

## P3-01 بوابة Claude + P3-02 مسودة رد واتساب (id: wfp301 و wfp302، لازم Published الاتنين)

- الباك إند بيبعت حدث `whatsapp.inbound` (رسالة نصية جديدة بس، مرة واحدة لكل رسالة) ← P1-01 بيوجّهه لـ P3-02.
- **وضع الظل:** مفيش أي رد بيتبعت للعميلة. المسودة بتوصلك على تليجرام (💬 `BOT_DRAFT_REPLY`) وإنتي بتبعتيها بإيدك من لوحة الأدمن.
- التوجيه: حالة طلب (بيقرا طلبات نفس رقم الواتساب بس، ولو سألت عن طلب مش بتاعها = 🔴 `SECURITY_ORDER_ACCESS_DENIED` ومفيش رد) | سؤال عام (من صفحات السياسات المنشورة عن `/agent/knowledge`) | فلوس/شكوى/إلغاء/إيقاف = 💬 `BOT_NEEDS_OWNER` من غير مسودة | محاولة تلاعب = 🔴 `SECURITY_PROMPT_INJECTION_ATTEMPT`.
- نص العميلة بيتنضف (إيميل، رقم قومي، أرقام) قبل ما يروح لـ Claude. البرومبت بيمنع الأسعار والمخزون والخصومات والوعود.
- P3-01: مفتاح `ANTHROPIC_API_KEY` من `.env` على السيرفر (مش جوه الـ workflow) و`ANTHROPIC_MODEL` اختياري. من غير مفتاح = 🟡 `BOT_NOT_CONFIGURED`، لو Claude وقع = 🔴 `AI_ALL_PROVIDERS_DOWN`.
- P1-05 اتضاف ليه مستوى 💬 (بيتبعت فوري).
- ترتيب التحديث: استيراد ونشر P3-01 و P3-02 و P1-01 و P1-05، ريستارت، وبعدين نشر الباك إند (PR #202).

## ROAS Guard (P4-04) جوه P1-10

- كل يوم 10 الصبح مع تقرير الإعلانات: لو العائد أقل من 2x لمدة 3 أيام ورا بعض (كل يوم لازم يكون له مصروف في `rive_ad_spend`) = 🔴 `ROAS_BELOW_THRESHOLD`. الأرقام ثوابت في أول كود P1-10 (`ROAS_ALERT_BELOW`, `ROAS_ALERT_DAYS`). تنبيه بس.
- التحديث: استيراد ونشر P1-10 وريستارت.

## P2-01 إنشاء شحنة Bosta تلقائيًا (id: wfp201، لازم Published)

- كل 5 دقايق: الطلبات `PROCESSING` (جاهز للشحن) من غير رقم تتبع بتتعمل لها شحنة في Bosta: COD بمبلغ الطلب، والمدفوع أونلاين بصفر. رقم التتبع بيتسجّل على الطلب (`/agent/orders/:id/shipment`).
- **مقفول لحد ما `BOSTA_AUTO_CREATE=true` في `deploy/.env`**. المفتاح `BOSTA_API_KEY` في نفس الملف (ماتبعتهوش في أي شات).
- أمان: شحنة واحدة لكل طلب (لو تسجيل الرقم فشل بيفتكره ومابيكررش الشحنة)، حد أقصى 10 في الجولة، 3 محاولات بس لكل طلب، وأي محافظة مش مطابقة لمدينة Bosta = 🟡 بدل شحنة غلط.
- المحافظة بتتطابق مع مدن Bosta بالاسم العربي بعد توحيد الحروف. Bosta ممكن تطلب المنطقة (zone) لبعض المدن؛ لو رفضت الشحنة هيجيلك 🟡 `BOSTA_CREATE_FAILED` فيه سبب Bosta، ونعدّل بعد أول تجربة حقيقية.
- ترتيب التحديث: نشر الباك إند (PR #206) الأول، بعده `docker compose up -d n8n` (عشان متغيرات BOSTA)، استيراد ونشر P2-01 و P1-05، ريستارت. وبعدها افتحي `BOSTA_AUTO_CREATE=true` لما تكوني جاهزة.

## P2-02 تتبع Bosta (id: wfp202، لازم Published)

- رابط الاستقبال: `https://n8n.riveeg.com/webhook/bosta-events` (من غير أي سر في الرابط). السر بيتبعت في هيدر `Authorization` (أو `x-bosta-secret`) بقيمة `BOSTA_WEBHOOK_SECRET`، وبيتظبط في لوحة Bosta كـ custom header. السر في `deploy/.env` على السيرفر (ماتبعتيهوش في شات ولا تعمليله سكرين شوت). من غير سر صحيح = 🔴 `BOSTA_WEBHOOK_REJECTED` وبيتجاهل.
- بيدوّر على الطلب برقمنا (`businessReference`) وبيتأكد إن رقم التتبع نفس المسجّل. حالة 45 (اتسلّم) = الطلب يبقى "اتسلّم" (🟢). حالة 46 (رجع للتاجر) = 🟡 من غير تغيير حالة. أي حالة تانية = 🟡 مرة واحدة بالرقم والاسم عشان نربطها بعد ما نشوفها.
- مصدر الحالتين 45 و46: مشاريع مفتوحة بتستعمل Bosta. مش توثيق Bosta الرسمي.
