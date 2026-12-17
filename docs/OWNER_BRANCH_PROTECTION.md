# حماية الفرع main — خطوات المالك (من الموبايل)

> الريبو: `hassanmohamed16y-stack/rive-api` — اسم الـ CI job المطلوب: **`test`**

## لماذا لم تُفعَّل تلقائيًا
جرّبنا تفعيل الحماية عبر GitHub API (قراءة `branches/main/protection` وقراءة `rulesets`) فرفض GitHub بالرسالة:
**"Upgrade to GitHub Pro or make this repository public to enable this feature."**
أي أن الريبو **خاص** والحساب على الخطة المجانية، والخطة المجانية لا تدعم حماية الفروع ولا الـ rulesets على الريبوهات الخاصة.
لم نحاول أي التفاف. الخيارات (القرار لك يا Hassan):

1. **ترقية الحساب إلى GitHub Pro** (تكلفة شهرية صغيرة) ثم اتباع الخطوات أدناه. هذا هو الخيار الموصى به.
2. جعل الريبو عامًا: **لا ننصح به** (الكود فيه تفاصيل بنية وأمان).
3. البقاء على الخطة المجانية: لا توجد حماية تقنية، وتبقى الحماية بالقاعدة فقط (كل عمل في فرع + PR، ولا يُكتب على main). هذا ما حصل في 72 commit ولا يكفي.

## الخطوات بعد الترقية (متصفح الموبايل، فعّل «Desktop site»؛ تطبيق GitHub لا يعرض إعدادات الفروع)
1. افتح `github.com/hassanmohamed16y-stack/rive-api` ← تبويب **Settings**.
2. من القائمة الجانبية: **Branches** ← زر **Add branch protection rule** (أو **Add classic branch protection rule**).
3. **Branch name pattern**: اكتب `main`.
4. فعّل **Require a pull request before merging**.
   - **اترك** «Require approvals» بلا تفعيل (أو 0): أنت المالك الوحيد ولا يوجد مراجع آخر.
5. فعّل **Require status checks to pass before merging**.
   - فعّل **Require branches to be up to date before merging**.
   - في خانة البحث اكتب `test` واخترها من النتائج (تظهر فقط بعد أن تعمل مرة واحدة على الأقل).
6. فعّل **Require conversation resolution before merging**.
7. تأكد أن **Allow force pushes** و**Allow deletions** **غير مفعّلين**.
8. اضغط **Create** (أو **Save changes**).
9. **لاحقًا فقط، بعد أن تتأكد أن كل شيء يعمل:** عدّل القاعدة وفعّل **Do not allow bypassing the above settings** (ويسمى أيضًا «Include administrators»). بعدها لا تستطيع حتى أنت الدفع على main مباشرة. لا نفعّله الآن حتى لا تُقفل نفسك.

## التحقق بعد التفعيل
- تحقق من حماية main بقراءة `GET /repos/.../branches/main/protection` وتجربة push على فرع **غير** main فقط. لا يُجرَّب الكتابة على main.
- إجراء مؤقت لحين التفعيل: أي تغيير يجب أن يتم في فرع ويُفتح له PR draft، ولا يُدمج إلا بموافقة المالك.

## ملحق (الدفعة 3.5 — P2-G-001): بيئة `production`
- اسم الـ job المطلوب ما زال **`test`** (ملف `.github/workflows/test.yml`) — تم التحقق.
- سير العمل `migrate-production` و`setup-new-database` و`add-governorates` صارت تستخدم `environment: production`. على الخطة المجانية لا تعمل «Required reviewers» للريبو الخاص، فالموافقة اليدوية على الترحيل تحتاج **GitHub Pro أيضًا**؛ أنشئ البيئة `production` (Settings ← Environments) وضع فيها `DATABASE_URL` كـ environment secret وفعّل Required reviewers بعد الترقية.
