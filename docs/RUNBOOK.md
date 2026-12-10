# Runbook

قاعدة: **العَرَض → الفحص → الإجراء**. لا خطوات عشوائية.
وكل إجراء في هذا الملف مُنفَّذ فعلياً مرة على الأقل، والأرقام المذكورة مأخوذة من
`docs/evidence/` لا من التوقّع.

---

## 1. نشر إصدار جديد (بالـ digest)

الترتيب ليس اختيارياً: كل خطوة تنتج شيئاً تستهلكه التي بعدها.

```powershell
# 1) الإصدار: CI يبني الصور ويثبت الـ digests في release.json
git tag v0.3.4; git push origin v0.3.4
gh run watch --repo MahmoudSaudi/release-platform
gh run download <run-id> -n release-manifest -D .

# 2) الـ desired state: انسخ الـ digests حرفياً إلى values-local.yaml
#    (tag هنا خطأ: نفس الـ tag يمكن أن يشير إلى bytes مختلفة غداً)

# 3) الترقية
.\scripts\dev.ps1 k8s-deploy          # أو: make k8s-deploy

# 4) التحقق: العملية نفسها تعلن هويتها
curl http://localhost:8090/api/version
```

التحقق الناجح = `imageDigest` في الاستجابة يساوي الـ digest في `values-local.yaml`،
و`kubectl get pods` يُظهر `RESTARTS 0`.

> **لا تثق بالـ `version` وحده.** في تمرين الـ rollback (v0.3.2) أعلن الـ chart إصداراً
> والـ image كان إصداراً آخر؛ الـ digest قال الحقيقة. منذ ADR-021 الإصدار مخبوز في
> الصورة، لكن الـ digest يبقى المرجع النهائي.

### النشر مع تمرين إثبات (موصى به لكل تغيير في مسار الطلبات)

```powershell
node scripts/zero-downtime-drill.mjs --url http://localhost:8090 `
  --duration 100 --concurrency 8 --action upgrade `
  --values deploy/helm/platform/values-local.yaml `
  --out docs/evidence/drill-promotion-<tag>.json
```

التمرين يرفض النجاح إذا رأى العميل خطأً، أو رأت حافة nginx خطأً، أو لم يتغيّر الـ digest.

---

## 2. Rollback

### أ. تلقائي (المسار الافتراضي عند الفشل)

```powershell
helm upgrade platform deploy/helm/platform -n release-platform `
  -f deploy/helm/platform/values-local.yaml --wait --timeout 90s --rollback-on-failure
```

Helm 4 يعيد تسمية `--atomic` إلى `--rollback-on-failure`. الأمر القديم على Helm 4
يفشل على مستوى الـ flag **دون أن يحاول النشر** — وهذا أخطر من الفشل نفسه لأنه يبدو
كأنه نجح. سكربت التمرين يكتشف إصدار Helm ويختار الـ flag الصحيح.

الدليل المطلوب بعد أي rollback: إدخال `failed` في `helm history` **ثم** إدخال
`Rollback to N`، وعودة الـ digest السابق. `docs/evidence/drill-bad-digest.json`
و`docs/evidence/rollback-by-digest.txt` يوثّقان الحالتين.

### ب. يدوي (إصدار سابق سليم)

```powershell
helm history platform -n release-platform
helm rollback platform <revision> -n release-platform --wait --timeout 300s
curl http://localhost:8090/api/version    # يجب أن يعود الـ digest القديم
```

الـ rollback يعمل لأن **الترحيلات إضافية**: الكود القديم يعمل على السكيمّا الجديدة.
لو كانت الترحيلات تحذف أعمدة، لفشل الـ rollback بعد ثوانٍ. هذه هي الفائدة العملية
لقاعدة expand/contract، وليست نظرية.

---

## 3. سياسة الترحيلات (migrations)

### القاعدة الواحدة

**الترحيل إضافي. الحذف مرحلة لاحقة. لا استثناء.**

أثناء أي ترقية يوجد كودَان يعملان في نفس اللحظة: القديم يخدم، والجديد يُقلع ويطبّق
الترحيل. لذلك:

| مسموح في نفس الإصدار | ممنوع في نفس الإصدار |
|---|---|
| `ADD COLUMN` nullable | `DROP COLUMN` |
| `CREATE INDEX` (يفضّل `CONCURRENTLY` على الجداول الكبيرة) | `RENAME` |
| جدول جديد | `NOT NULL` على جدول قائم بدون default |
| تغيير default لقيمة أوسع | تغيير نوع عمود |

### إضافة ترحيل

```sql
-- db/migrations/0003_example.sql
ALTER TABLE items ADD COLUMN IF NOT EXISTS owner TEXT;
```

```powershell
.\scripts\dev.ps1 migrate      # يطبّق المعلّق فقط
.\scripts\dev.ps1 test         # الاختبارات تفترض السكيمّا الحالية
```

ثم ارفع رقم الإصدار المطلوب في `apps/api/src/schema.js`:

```js
export const REQUIRED_SCHEMA_VERSION = '0003_example';
```

هذا السطر هو ما يمنع pod من استقبال حركة قبل أن يكون قادراً على خدمتها:
`/readyz` يتحقق من وجود هذا الإصدار في `schema_migrations`، لا من الاتصال فقط.

### كيف يعمل المُشغِّل

`apps/api/src/migrate.js` يعمل كـ `initContainer` قبل حاوية الـ api:

1. ينتظر قاعدة البيانات حتى 120 ثانية (كلاستر بارد) بدل أن يموت.
2. يأخذ `pg_advisory_lock` واحداً على مستوى الكلاستر → نُسخ متعددة لا تتسابق.
3. كل ملف داخل معاملة واحدة: نجاح كامل أو لا شيء.
4. يسجّل `version + checksum + duration` في `schema_migrations`.
5. **يرفض** ملفاً تغيّر بعد تطبيقه (checksum drift).

### لماذا ليس Helm hook

جرّبنا المنطق على الورق: `post-install` + `helm --wait` = **deadlock** على تركيب جديد.
الـ pods لا تصبح ready قبل وجود السكيمّا، والـ hook لا يعمل قبل أن ينتهي `--wait`.
و`pre-install` أسوأ: قاعدة البيانات نفسها لم تُنشأ بعد. القرار موثّق في ADR-017.

### أعطال الترحيل وكيف تُقرأ

| العَرَض | المعنى | الإجراء |
|---|---|---|
| `pod` عالق في `Init:CrashLoopBackOff` على `migrate` | ملف SQL فاشل | `kubectl logs <pod> -c migrate` — الرسالة تحدد الملف |
| `migration_edited_after_apply` | عُدّل ملف سبق تطبيقه | أرجِع الملف كما كان، وأضف ملفاً جديداً |
| `lock_timeout` بعد 30 ثانية | مُشغِّل آخر معلّق | `select * from pg_stat_activity where query like '%advisory%'` |
| `database_unreachable` بعد 120 ثانية | postgres لم يقلع | `kubectl get pods -l app.kubernetes.io/component=postgres` |
| الـ api `Running` لكن غير `Ready` والسبب `migrating` | السكيمّا أقدم من الصورة | راجع الـ initContainer؛ لا تُجبر الجاهزية |

**قاعدة الطوارئ:** لا تحذف صفاً من `schema_migrations` لـ "إصلاح" ترحيل. أضف ترحيلاً
جديداً يعالج الأثر. حذف الصف يجعل السجل يكذب.

---

## 4. ما يجعل النشر بلا توقف (وليس مجرد إعدادات)

| الميكانيزم | ما يمنعه | مكانه |
|---|---|---|
| `maxUnavailable: 0` + `maxSurge: 1` | إزالة pod قبل جهوزية بديله | `api-deployment.yaml` |
| readiness يتحقق من السكيمّا | pod يخدم قبل migrations | `routes.js` + `schema.js` |
| `minReadySeconds: 5` | pod يقلع ويسقط ثم يُعتمد | `*-deployment.yaml` |
| `preStop: sleep 5` | طلب يُوجَّه إلى pod بدأ الإطفاء | `api-deployment.yaml` |
| `server.closeIdleConnections()` | proxy يكتب في اتصال keep-alive ميت | `server.js` (ADR-019) |
| لا upstream keepalive في nginx | كتابة POST في اتصال مجمَّع إلى pod اختفى | `nginx.conf` (ADR-020) |
| `--rollback-on-failure` | إصدار فاشل يبقى نصف منشور | أمر النشر |

قياس هذه القائمة ليس رأياً: `docs/evidence/` فيه تمرين فاشل (392 خطأ)، ثم تمرين
بخطأ واحد، ثم ثلاثة تمارين بصفر خطأ.

---

## 5. قياس "صفر توقف"

```powershell
node scripts/load.mjs --url http://localhost:8090 --duration 30 --concurrency 8
node scripts/zero-downtime-drill.mjs --action restart --duration 100 --concurrency 8
```

- `load.mjs`: يولّد حركة (70% قراءة items، 20% version، 5% jobs، 5% كتابة) ويطبع
  توزيع أكواد الحالة وp50/p95/p99. الذاكرة ثابتة (histogram بميلي ثانية).
- التمرين يقيس مصدرين مستقلين ويشترط اتفاقهما: العميل، وسجل nginx الفعلي.
- سجل nginx يُجمع **أثناء** التمرين لكل pod على حدة، لأن الـ rolling update يستبدل
  pod الـ web نفسه. قراءة السجل في النهاية تقيس الـ pod الجديد وتفوّت النافذة.
- العدّ يبدأ من خط أساس لحظة بدء التمرين، ويُعرَّف الطلب بمعرّفه (`$request_id`)
  حتى لا يُحسب مرتين عند إعادة قراءة السجل.
- الفشل في أي فحص = `DRILL FAILED` ورمز خروج `1` (صالح للاستخدام في CI).

---

## 6. جدول التشخيص السريع

| العَرَض | الفحص | الإجراء |
|---|---|---|
| `ImagePullBackOff` | `kubectl describe pod` → الحدث | digest خاطئ أو الصورة خاصة: تحقق من `release.json` و`imagePullSecret` |
| rollout عالق | `kubectl rollout status deploy/platform-api` | pod جديد لا يصبح Ready: `kubectl logs -c migrate` ثم `-c api` |
| 502 على الطلبات | `kubectl logs deploy/platform-web` → `urt=` | `urt=-` يعني لم يصل للـ api: راجع endpoints والجاهزية |
| 503 مع `Retry-After` | سجل الـ api: `dependency_unavailable` | قاعدة البيانات غير متاحة: أعد تشغيل postgres لا التطبيق |
| كل الـ pods `Unknown` بعد إعادة تشغيل Docker Desktop | `kubectl get nodes` | انتظر `Ready`، ثم `kubectl delete pod <unknown>` ليُعاد إنشاؤه |
| `RESTARTS > 0` على الـ api فقط | `kubectl describe pod` → Last State | إن كان `Completed` و`SIGTERM` فهو إطفاء نظيف (نشر أو eviction) لا عطل |
| worker لا يستهلك | `select count(*) from jobs where status='queued'` | تحقق من `DATABASE_URL` وسجل worker |
| `web` لا يفتح | `kubectl logs deploy/platform-web` | `nginx -t` داخل الصورة إن كان التغيير في `nginx.conf` |
| `Jenkins is not reachable` | `docker compose -f jenkins/docker-compose.yml ps` | `make jenkins-up`؛ أول إقلاع 60–90ث |
| `403` عند trigger | crumb مربوط بـ session | أعد المحاولة؛ إن استمر `make jenkins-reset` |
| `PARITY_RESULT` غير موجود | سطر مقطوع أو بادئة timestamper | الـ parser يبحث عن العلامة في أي موضع؛ راجع `parity-result.json` المؤرشف |
| `deployed.match.*` فاشل | `values-local` يتأخر عن الإصدار | طبيعي لغير المنشور؛ لا تستخدم `--require-deployed` |

---

## 7. تكافؤ Jenkins / التقاعد

الأمر الواحد (يبدأ Jenkins إن لم يكن يعمل):

```powershell
.\scripts\dev.ps1 jenkins-parity
```

أو `make jenkins-parity`. يشغّل نفس تعريف التحقق على Actions وJenkins، يقارن
الـ digests وحالة كل فحص، ويكتب `docs/evidence/jenkins-parity-<tag>.json`.
النجاح = `agree=true` و`outcome=pass`. التفاصيل في [`JENKINS.md`](JENKINS.md).

| الحالة | الإجراء |
|---|---|
| `agree=false` | لا تُعد القراءة. المحرّكان يريان شيئاً مختلفاً. افتح الدليل وقارن `engines.actions.checks` بـ `engines.jenkins.checks`. هذا فشل هجرة حقيقي. |
| `wouldBlock=true` في shadow | القطعة/الـ manifest غير سليمة. shadow لا يوقف الإصدار، لكنه يقول الحقيقة. أصلح السبب قبل `enforce`. |
| Jenkins `FAILURE` في enforce | الترقية ممنوعة إجرائياً (المرحلة 1) حتى ينجح المحرّكان. |
| فشل `deployed.match.*` | `values-local` لم يُحدَّث بعد؛ طبيعي خارج الإصدار المنشور. |

التمرين السلبي — يجب أن يفشل:

```powershell
.\scripts\dev.ps1 jenkins-negative
```

النتيجة المتوقعة: `negative-pass`، build `FAILURE` على Jenkins، وكلا المحرّكين
يفشلان في `expected.match.api`. إن نجح التمرين السلبي، فالبوابة لا تفحص شيئاً.

### التقاعد (المرحلة 3)

1. تأكد أن آخر إصدارين مرّا بـ `agree=true`، وأن `release-verify` يراقبهما.
2. `gh variable set PARITY_GATE --body enforce` (إن لم يكن مفروضاً).
3. في المرحلة 2: أضف `verify` إلى `release.yml` واجعله required. هذا هو الفرض
   الميكانيكي الوحيد؛ ما قبله إجرائي وموثّق.
4. `make jenkins-down && make jenkins-reset`، وأبقِ `jenkins/` في git للرجوع.
5. Rollback: `git revert <commit>` لتعديل `release.yml`، و`make jenkins-up`.
   الـ artifacts المنشورة لا تتغير في أي خطوة.

---

## 8. خارج النطاق (بقرار)

- **لا HA**: نسخة واحدة من كل خدمة. تعطّل pod = تعطّل خدمة حتى يُعاد إنشاؤه.
  لذلك كل الأرقام هنا تقيس **النشر** لا التوفّر الشهري.
- **لا failover لقاعدة البيانات**: تغيير في قالب postgres يعيد تشغيلها ويوقف الكتابة
  ثوانٍ. حدث فعلاً في تمرين v0.3.0 وسجّلناه بدل إخفائه.
- **لا خدمة mesh ولا ArgoCD**: لا مشكلة واقعية هنا تبرر تعقيدهما.
