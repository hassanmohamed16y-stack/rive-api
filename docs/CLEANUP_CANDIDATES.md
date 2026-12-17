# مرشّحو الحذف غير المؤكَّدين (rive-backend)

> أدوات الاكتشاف (knip, depcheck) **تعطي مرشّحين لا أحكامًا**. هذه القائمة لما لم يثبت أنه ميت. لا يُحذف شيء منها إلا بدليل (بحث في src والاختبارات وCI وdeploy وpackage.json والوثائق، والاستعمال الديناميكي).
> آخر فحص: المرحلة 1، على `f9251b8`.

## تم حذفه في هذه الجولة (بدليل في PR الحذف)
- `src/payment/testing/reconciliation-state.fake.testing.ts`: لا ملف ولا وثيقة ولا CI يذكر اسم الملف أو الدالة `makeReconciliationStateFake`؛ حلّ محله `reconcile-lease.fake.testing.ts`.

## ليست ميتة (إيجابيات كاذبة من الأدوات: لا تُحذف)
| المرشّح | لماذا ظهر | لماذا يبقى |
|---|---|---|
| `multer`, `@types/multer` | knip/depcheck: لا `import` مباشر | يُستعمل عبر `FileInterceptor` من `@nestjs/platform-express`، و`multer` مثبّت في `overrides` كإصلاح أمني |
| `@nestjs/schematics` | depcheck: غير مستعمل | `nest-cli.json` → `"collection": "@nestjs/schematics"` |
| `openssl` (binary) | knip | أداة نظام يشغّلها `backup-script.spec.ts` |

## مرشّحون غير مؤكَّدين
| المرشّح | سبب الشك | ما ينقص للتأكيد |
|---|---|---|
| متغير `PAYMOB_IFRAME_ID` | `deploy/setup*.sh` تسأل عنه ولا يقرؤه أي كود | قرار المالك: هل نخرجه من الـ setup؟ |
| `GOOGLE_SERVICE_ACCOUNT`, `WHATSAPP_TOKEN` | أسماء قديمة مقابل `GOOGLE_SERVICE_ACCOUNT_JSON` / `WHATSAPP_ACCESS_TOKEN` | التأكد أن لا بيئة منشورة تعتمد على الاسم القديم |
| exports: `Permissions` (alias في `auth/permissions.decorator.ts`)، `PAYMOB_UNAVAILABLE`، إعادة تصدير `RECONCILE_LOCK_ID` من `paymob.service.ts`، `isKnownKind` في `push/push.kinds.ts` | غير مستورَدة خارج ملفاتها | لا تُلمس جماعيًا؛ تُسحب فقط عند تعديل الملف لسبب آخر |
| `scripts/disable-2fa.ts` و`reset-admin-password.ts` | نسخ TypeScript بجانب `disable-2fa.js` و`reset-admin.js` الذي تشغّله `npm run` | هل الـ `.js` يستدعي الـ `.ts` فعلًا؟ (الفحص يقول: `disable-2fa.js` يذكر `disable-2fa.ts`؛ يحتاج تتبعًا قبل أي حذف) |
| `docs/migration-originals/` | ليست توثيقًا بل نسخ حرفية للمقارنة بـ checksum | ترتبط بقرار F-07؛ لا تُحذف قبله |

## إعادة فحص F7 (17 ديسمبر 2026)
- `TODO/FIXME/HACK` في الأكواد الثلاثة: لا شيء (النتائج الوحيدة أنماط مثل `01XXXXXXXXX`).
- depcheck على المستودعات الثلاثة: لا يوجد شيء مؤكَّد الحذف. المرشّحون (`multer`، `@nestjs/schematics`، `tailwindcss` في الأدمن، `@tailwindcss/postcss` في المتجر) كلها يستعملها الـ build بشكل غير مباشر (كوليكشن Nest، إضافة Tailwind/PostCSS، تثبيت أمني عبر overrides) فتبقى. التحذيرات "Missing" (`js-yaml`، `autocannon`، `playwright`) لسكربتات اختيارية أو اختبارات.
- ts-prune: نفس قائمة الـ exports غير المؤكَّدة أعلاه (أنواع وتصديرات افتراضية في الغالب). لم يُحذف شيء؛ الحذف يحتاج مراجعة بصرية ولا يعود بفائدة.
- متغيرات البيئة: `npm run check:env` يربط السجل و`.env.example` والـ compose والتوثيق، وهو أخضر؛ المتغيران الغامضان أعلاه ما زالا بانتظار قرار المالك.
- الاختبارات الحارسة (`check:docs`, `check:env`, route-protection, permission coverage) كلها خضراء بعد الفحص.
