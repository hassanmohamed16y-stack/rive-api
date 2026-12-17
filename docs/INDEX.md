# فهرس وثائق rive-backend

> الغرض: صفحة واحدة تقول لك **ماذا تقرأ ومتى**. الوثائق هنا تصف الحالة الحالية فقط.

## 1) المالك (Hassan): ما تحتاجه لاتخاذ قرار أو تنفيذ خطوة بنفسك
| الملف | ما فيه |
|---|---|
| [OWNER_BRANCH_PROTECTION.md](OWNER_BRANCH_PROTECTION.md) | خطوات حماية الفرع `main` من الموبايل |
| [SUPPLY_CHAIN.md](SUPPLY_CHAIN.md) | SBOM، فحص التراخيص، فحص الحاوية |
| [AUDIT_TRAIL_REVIEW.md](AUDIT_TRAIL_REVIEW.md) | مراجعة تغطية سجل التدقيق للإجراءات الإدارية |
| [STAFF_POLICY.md](STAFF_POLICY.md) | الأدوار الافتراضية للموظفين كـ code واختباراتها |
| [SECRETS_ROTATION.md](SECRETS_ROTATION.md) | تدوير الأسرار بأمان (deploy/rotate-secret.sh) |
| [OWNER_REVIEW_TEMPLATES.md](OWNER_REVIEW_TEMPLATES.md) | صفحة مراجعة نصوص رسائل واتساب الجاهزة (للمالك) |
| [GITHUB_SECURITY_SETUP.md](GITHUB_SECURITY_SETUP.md) | إعدادات أمان GitHub (فحص الأسرار، Dependabot) |
| [CI_CONTRACT_SETUP.md](CI_CONTRACT_SETUP.md) | جعل فحص العقد بين الريبوهات إلزاميًا (يحتاج Token منك) |
| [EXTERNAL_VERIFICATION_CHECKLIST.md](EXTERNAL_VERIFICATION_CHECKLIST.md) | فحوص لا يمكن إجراؤها محليًا (Paymob، السيرفر، قاعدة الإنتاج) |
| [FINAL_VERIFICATION.md](FINAL_VERIFICATION.md) | الأوامر الدقيقة للتحقق النهائي بعد الدمج |
| [PRODUCTION_READINESS_CHECKLIST.md](PRODUCTION_READINESS_CHECKLIST.md) | حالة كل بند قبل الإطلاق وما يحجبه |
| [GUEST_TOKEN_LEGACY_DECISION.md](GUEST_TOKEN_LEGACY_DECISION.md) | قرار مفتوح: رموز الضيوف القديمة بلا انتهاء |
| [MIGRATION_F07_DECISION.md](MIGRATION_F07_DECISION.md) | قرار مفتوح: نسختان من migration واحدة (لا شيء نُفِّذ) |
| [CLOUDFLARE_EMAIL_STAGING.md](CLOUDFLARE_EMAIL_STAGING.md) | البريد (SPF/DKIM/DMARC) وبيئة الاختبار |
| [PRIVACY_AND_RETENTION.md](PRIVACY_AND_RETENTION.md) | الخصوصية والاحتفاظ بالبيانات |

## 2) مهندس جديد: ابدأ من هنا بالترتيب
1. [../README.md](../README.md) ثم [../ARCHITECTURE.md](../ARCHITECTURE.md) ثم [../CONTRIBUTING.md](../CONTRIBUTING.md).
2. [frontend-integration.md](frontend-integration.md) وملف [../PRODUCT_API.md](../PRODUCT_API.md): كيف يتكامل الفرونت مع الـ API. المرجع الكامل: `openapi.json` (مولَّد، لا يُعدَّل يدويًا) و`contracts/`.
3. [PAYMOB_ORDER_ASSOCIATION.md](PAYMOB_ORDER_ASSOCIATION.md): كيف تُربط الدفعة بالطلب.
4. [AGENT_API.md](AGENT_API.md) و[AGENT_EVENTS.md](AGENT_EVENTS.md): بوابة وكيل الذكاء الاصطناعي وأحداثه.
5. [GUEST_TOKEN_EXPIRY.md](GUEST_TOKEN_EXPIRY.md): انتهاء صلاحية رمز الضيف.
6. متغيرات البيئة: `.env.example`.

## 3) عند النشر والتشغيل
| الملف | متى |
|---|---|
| [RELEASE_RUNBOOK.md](RELEASE_RUNBOOK.md) | الإطلاق (COD / InstaPay / Vodafone Cash) |
| [OPERATIONS_RUNBOOK.md](OPERATIONS_RUNBOOK.md) | نشر، تراجع، حوادث، أسرار |
| [BACKUP.md](BACKUP.md) | النسخ الاحتياطي والاسترجاع |
| [N8N_HARDENING.md](N8N_HARDENING.md) | تأمين n8n وتثبيت نسخته |
| [OUTBOX_ACTIVATION.md](OUTBOX_ACTIVATION.md) | تفعيل إرسال واتساب لاحقًا (غير مفعَّل الآن) |
| [TELEGRAM.md](TELEGRAM.md) | إشعارات المالك على Telegram |
| [WIPE_DATABASE_POLICY.md](WIPE_DATABASE_POLICY.md) | سياسة مسح قاعدة البيانات (الإجراء معطَّل عمدًا) |
| [HANDOVER.md](HANDOVER.md) | تسليم المشروع: المعمارية، الأوامر، جدول الـPRs (يتحدّث بعد كل مهمة) |
| [DEPLOY_STAGING.md](DEPLOY_STAGING.md) | ملف النشر الوحيد: التثبيت، عزل الشبكات، Caddy، `TRUST_PROXY_HOPS` |
| [SERVER_HARDENING.md](SERVER_HARDENING.md) | تأمين السيرفر نفسه (سكربت idempotent، dry-run افتراضي) |
| [RUNBOOK_BACKUP_RESTORE.md](RUNBOOK_BACKUP_RESTORE.md) | النسخ الاحتياطي المشفّر، فحص السلامة، تمرين الاستعادة |
| [RUNBOOK_LOCAL_STACK.md](RUNBOOK_LOCAL_STACK.md) | تشغيل المتجر كله محليًا بأوامر مثبتة |
| [ENV_VARIABLES.md](ENV_VARIABLES.md) | كل متغيرات البيئة (ملف مولَّد من السجل، لا يُعدَّل يدويًا) |
| [META_CAPI.md](META_CAPI.md) | أحداث Meta من الخادم (مغلقة افتراضيًا): ما يُرسل ومتى |
| [CLEANUP_CANDIDATES.md](CLEANUP_CANDIDATES.md) | مرشّحو حذف لم يُؤكَّدوا بعد |
| [MONITORING.md](MONITORING.md) | ملفات مراقبة السيرفر (غير مفعّلة) وحدود التنبيه |
| [CAPACITY_BASELINE.md](CAPACITY_BASELINE.md) | أرقام السعة المقاسة محليًا |
| [INCIDENT_PLAYBOOK.md](INCIDENT_PLAYBOOK.md) | ماذا تفعل عند حادث (موقع واقع، اختراق حساب، تسريب، سر مكشوف) |
| [LAUNCH_PLAN.md](LAUNCH_PLAN.md) | مراحل الإطلاق وشروط دخول كل مرحلة |
| [OWNER_TODO.md](OWNER_TODO.md) | What only the owner can do, in plain language |
| [DAY_ONE_SERVER_CHECKLIST.md](DAY_ONE_SERVER_CHECKLIST.md) | Server day one: ordered commands with expected output |
| [OWNER_CHECKLIST.md](OWNER_CHECKLIST.md) | قايمة المالك بالبلدي: حسابات، مفاتيح، قرارات، قانوني |
| [../deploy/README.md](../deploy/README.md) | تشغيل كل شيء على سيرفر واحد |
| [../prisma/rollback/README.md](../prisma/rollback/README.md) | التراجع اليدوي عن migrations |

`migration-originals/` ليست توثيقًا: هي نسخ حرفية مقارَنة بـ checksum (لا تُلمَس).

## للتأكد من سلامة الروابط
`npm run check:docs` يفشل إن وُجد رابط مكسور أو إشارة إلى ملف `docs/...` غير موجود (ويعمل في CI).
