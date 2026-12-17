# السكربتات (`scripts/` و`deploy/`)

لكل سكربت: ماذا يفعل، من يشغّله، هل هو خطير. **خطير** = يغيّر بيانات أو يدفع إلى Git أو يمس سيرفرًا حيًّا؛ لا يُشغَّل دون قراءة رأسه وموافقة المالك.

## `scripts/` (من جهاز المطوّر أو CI)
| الملف | يفعل | يشغّله | خطير؟ |
|---|---|---|---|
| `export-openapi.ts` | يولّد `openapi.json` من الـ controllers (`npm run export:openapi`) | مطوّر/CI | لا |
| `generate-api-contract.cjs` | يولّد `contracts/api-routes.contract.json` (`npm run export:contracts`) | مطوّر | لا |
| `seed.js` | نقطة دخول `prisma db seed` (`npm run seed`) | عند إعداد قاعدة | يكتب بيانات أولية؛ لا يعيد البذر على قاعدة غير فارغة بلا `SEED_FORCE` |
| `reset-admin.js` ← `reset-admin-password.ts` | يعيد تعيين كلمة مرور الأدمن (`npm run reset-admin`) | المالك عند الحاجة | **نعم** (يغيّر حسابًا) |
| `disable-2fa.js` ← `disable-2fa.ts` | يعطّل المصادقة الثنائية لحساب (`npm run disable-2fa`) | المالك عند فقدان الجهاز | **نعم** |
| `backup-db.sh` | نسخة احتياطية لقاعدة البيانات | cron/المالك | يقرأ القاعدة فقط |
| `run-db-tests-local.sh` | يشغّل اختبارات قاعدة البيانات على Postgres مؤقت محلي (`npm run test:db`) | مطوّر | لا (قاعدة مؤقتة تُحذف) |
| `test-migrations-local.sh` | يثبت الـ migrations وrollbacks على Postgres مؤقت (`npm run test:migrations`) | مطوّر | لا |
| `run-f07-report.sh` | تقرير F-07 للقراءة فقط على قاعدة حقيقية | المالك بعد موافقة صريحة | يقرأ فقط، لكنه يتصل بقاعدة حقيقية |
| `check-doc-links.mjs`, `check-env-drift.cjs` | حرّاس CI (إن وُجدا بعد دمج PRs الأرشفة/الإعدادات) | CI/مطوّر | لا |

## `deploy/` (على السيرفر كـ root، إلا إن ذُكر غير ذلك)
| الملف | يفعل | خطير؟ |
|---|---|---|
| `setup.sh` / `setup-lite.sh` | إعداد أولي لخادم واحد كامل / خفيف (ينشئ `deploy/.env` بأسرار مولَّدة) | نعم: يثبّت ويشغّل خدمات |
| `add-web.sh` | إضافة المتجر والأدمن لخادم lite؛ نشر صفحات السياسات (`replace` يكتب فوق الموجود) | نعم |
| `update.sh` | يسحب آخر كود للريبوهات الثلاثة ويعيد البناء | نعم |
| `backup.sh`, `backup-n8n.sh`, `backup-crypto.sh` | نسخ احتياطي يومي لقاعدتي المتجر وn8n؛ مكتبة التشفير | لا |
| `check-offsite-backup.sh` | يثبت أن نسخة خارج السيرفر تُفتح وحديثة | لا (يحذف نسخته المؤقتة) |
| `cron-job.sh` | استدعاء مجدول للـ backend بفشل غير صامت | لا |
| `import-db.sh`, `move-database.sh` | نسخ/نقل البيانات إلى قاعدة جديدة (بصمة مقارنة قبل/بعد) | **نعم** |
| `wipe-database.sh` | يمسح كل بيانات المتجر بعد نسخة احتياطية | **نعم، الأخطر**؛ انظر `docs/WIPE_DATABASE_POLICY.md` |
| `live-check.sh` + `live-check/db.cjs` | فحص حي للوحة والباك إند (ينشئ حسابات مؤقتة ويحذفها) | يكتب بيانات مؤقتة على الإنتاج |
| `db-fingerprint.sql` | استعلام بصمة قاعدة للمقارنة | لا |
