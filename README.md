# release-platform

[![ci](https://github.com/MahmoudSaudi/release-platform/actions/workflows/ci.yml/badge.svg)](https://github.com/MahmoudSaudi/release-platform/actions/workflows/ci.yml)
[![release](https://github.com/MahmoudSaudi/release-platform/actions/workflows/release.yml/badge.svg)](https://github.com/MahmoudSaudi/release-platform/actions/workflows/release.yml)

مشروع مرجعي واحد يربط: **Docker · Nginx · GitHub Actions · Linux Admin · Kubernetes · Helm · Jenkins**،
حول أربع مشاكل واقعية تحدث في معظم مشاريع DevOps.

> القاعدة الحاكمة: **لا تدخل أداة إلا بأمر إثبات يفشل بدونها.** كل وحدة لها تمرين يُشغَّل ويُنتج دليلاً مكتوباً.

## الحالة

| المرحلة | المحتوى | الحالة |
|---|---|---|
| 0 | الهيكل + Docker + Nginx + Postgres + Worker + smoke | ✅ مكتملة |
| 1 | CI: lint + tests + scan + push by digest | ✅ مكتملة |
| 2 | k3d + Helm + probes + resources | ✅ مكتملة |
| 3 | نشر بلا توقف + سياسة migrations + تمرين فشل | ✅ مكتملة |
| 4 | تكافؤ Jenkins → Actions والهجرة | ✅ مكتملة |
| 5 | k3s على VPS + Linux hardening + SLO | ⏳ |
| 6 | تثبيت الـ digest + الأسرار | ⏳ |
| 7 | العرض: DEMO + CV | ⏳ |

## التشغيل السريع

**ويندوز (بدون make):**
```powershell
.\scripts\dev.ps1 up
.\scripts\dev.ps1 smoke
```

**لينكس / macOS / CI:**
```bash
make up
make smoke
```

| الخدمة | العنوان | ملاحظات |
|---|---|---|
| web (Nginx) | http://localhost:8080 | البوابة: static + proxy إلى `/api` |
| api | http://localhost:3000 | `/healthz`, `/readyz`, `/api/version`, `/metrics` |
| postgres | localhost:5433 | مستخدم `app` / قاعدة `app` |
| worker | — | بلا منفذ، يسحب المهام من قاعدة البيانات |

إعادة بناء من الصفر (السكيمّا تُبنى بالترحيلات، لا بسكربتات تُنسخ مرة واحدة):
```powershell
.\scripts\dev.ps1 reset     # يمسح الـ volume ثم يعيد الترحيل
.\scripts\dev.ps1 migrate   # تطبيق الترحيلات المعلّقة فقط
.\scripts\dev.ps1 seed      # بيانات عرض (ليست ترحيلاً)
```

> قاعدة الترحيلات: **إضافي فقط**. القديم يخدم والجديد يُقلع ويطبّق الترحيل في نفس اللحظة،
> لذا `DROP`/`RENAME` ممنوعة في نفس الإصدار. التفاصيل في [`docs/RUNBOOK.md`](docs/RUNBOOK.md).

## Kubernetes (k3d + Helm)

نفس الـ images التي أنتجها CI، منشورة **بالـ digest** لا بالـ tag. الـ chart نفسه يرفض أي مرجع آخر.

```powershell
.\scripts\dev.ps1 k8s-up      # ينشئ الكلاستر إن لم يكن موجوداً ثم ينشر
.\scripts\dev.ps1 k8s-smoke   # يثبت: digest صحيح + ingress + قاعدة بيانات + worker
.\scripts\dev.ps1 k8s-down
```

الموقع: http://localhost:8090 · التفاصيل والتفكير وراء كل قرار: [`docs/KUBERNETES.md`](docs/KUBERNETES.md).

```
deploy/helm/platform   chart واحد: api · worker · web · postgres · ingress
```

### إثبات النشر بلا توقف

```powershell
.\scripts\dev.ps1 load     # حركة مستمرة + توزيع أكواد الحالة + p50/p95/p99
.\scripts\dev.ps1 drill    # إعادة تشغيل متدحرج أثناء الحمل، والحكم على النتيجة
```

التمرين يقيس مصدرين مستقلين ويشترط اتفاقهما: العميل، وسجل nginx الفعلي.
كل صف في `docs/evidence/` كان تمريناً حقيقياً، وأحدها فشل فعلاً وكشف عيبين
في هذا المشروع (انظر [`docs/SLO.md`](docs/SLO.md)).

## الهيكل

```
apps/api      خدمة HTTP: هوية البناء، الصحة، CRUD، وmigration runner
apps/worker   عامل خلفي: FOR UPDATE SKIP LOCKED
apps/web      Nginx: static + reverse proxy (سجل بـ rt/urt)
db/migrations ترحيلات SQL مرقّمة (المصدر الوحيد للسكيمّا)
db/seed.sql   بيانات عرض للتطوير فقط — ليست ترحيلاً
deploy/helm   chart الـ platform (k3d محلياً، k3s لاحقاً بنفس الـ chart)
jenkins       متحكّم التحقق: Dockerfile · compose · init · Jenkinsfile (غلاف رفيع)
scripts       smoke.sh · k8s-smoke.sh · load.mjs · zero-downtime-drill.mjs · verify-release.mjs · jenkins-parity.mjs · dev.ps1
docs          ARCHITECTURE · DECISIONS · JENKINS · KUBERNETES · RUNBOOK · SLO · CI · evidence/
```

## ما تثبته المرحلة 0

- صورة **واحدة** لكل خدمة، مبنية بـ multi-stage وnon-root.
- فصل **liveness عن readiness**: `/healthz` لا يلمس قاعدة البيانات، `/readyz` يلمسها.
- **إطفاء رشيق** (SIGTERM → سحب الجاهزية → تفريغ الطلبات → إغلاق الـ pool) بنافذة 15 ثانية،
  مطابقة لـ `stop_grace_period: 30s` هنا و`terminationGracePeriodSeconds` لاحقاً في Kubernetes.
- Nginx يسجّل `$request_time` و`$upstream_response_time` — هذه هي **المادة الخام** لدليل "صفر توقف" في المرحلة 3.
- Worker يستخدم `SKIP LOCKED` حتى يعمل أكثر من نسخة بأمان.
- `smoke` يثبت المسار كاملاً: Nginx → API → Postgres → Worker.

## قرارات معمارية

تُسجَّل في [`docs/DECISIONS.md`](docs/DECISIONS.md) مع سبب وبديل مرفوض لكل قرار.

## CI/CD

```powershell
.\scripts\dev.ps1 verify   # lint + اختبارات التطبيق + 11 اختباراً عقدياً للبوابة
.\scripts\dev.ps1 scan     # trivy على الصور المحلية
```
```bash
make verify && make scan   # على لينكس
git tag v0.1.0 && git push origin v0.1.0   # إصدار: ثلاث صور + release.json
```

| البوابة | تفشل عندما |
|---|---|
| `quality` | lint أو اختبار فاشل |
| `image-*` | بناء فاشل، أو ثغرة CRITICAL قابلة للإصلاح |
| `stack` | الحزمة لا تعمل معاً (`compose up --wait` + smoke) |
| `verify` (بعد الإصدار) | الـ artifact المنشور لا يطابق `release.json` / `values-local` / فحص Trivy |
| `jenkins-parity` | المحرّكان لا يتفقان (يدوي/أسبوعي؛ لا يوقف الإصدار) |

التفاصيل والسياسة الكاملة في [`docs/CI.md`](docs/CI.md).

## ما تثبته المرحلة 1

- **تعريف بناء واحد** (`_build.yml`) يستخدمه CI والإصدار — لا ازدواج، لا انحراف.
- كل صورة تُوسم بـ `sha-<short>` ويُطبع **digest**، والنشر لاحقاً سيعتمد عليه لا على `latest`.
- **بوابة أمنية حقيقية**: أول تشغيل كشف `cross-spawn 7.0.6` (CRITICAL) داخل `npm` في صورة Node،
  فأُزيل npm من صورة التشغيل — الإصلاح في السبب، لا في ملف تجاهل.
- `stack` job يثبت أن `clone → compose up --wait → smoke` يعمل على نظافة.
- ملفات الـ workflow تُفحص بـ `actionlint` قبل الدفع.

## ما تثبته المرحلة 3

- **الترحيلات تحلّ محل `db/init`**: `db/migrations` + جدول `schema_migrations` (version + checksum)،
  قفل `pg_advisory_lock` واحد على مستوى الكلاستر، معاملة واحدة لكل ملف، ورفض أي ملف عُدّل بعد تطبيقه.
  المحرّك يعمل كـ `initContainer` قبل الـ api، والجاهزية تتحقق من إصدار السكيمّا المطلوب
  (ADR-017).
- **قاعدة expand/contract مُبرهَنة**: ترقية v0.3.1 → v0.3.2 تمت والكود القديم يخدم، لأن الترحيل
  إضافي. الـ rollback عاد بنفس الـ digest، وهذا مستحيل لو كان الترحيل يحذف.
- **"صفر توقف" صار رقماً**: 50,940 طلباً عبر ثلاثة تمارين (ترقية، إعادة تشغيل، فشل متعمَّد + rollback
  تلقائي) بصفر 5xx من العميل **ومن** سجل nginx. كل ملف في `docs/evidence/`.
- **القياس كشف عيبين حقيقيين في هذا المشروع**، لا في المشاريع الأخرى:
  1. تغيير الـ chart أعاد إنشاء postgres → 392 خطأ 500 في 100 ثانية، والـ api كان يحوّل انقطاع
     القاعدة إلى `500` بدل `503`.
  2. طلب `POST` واحد من 18,681 ضاع في اتصال keep-alive مجمَّع في nginx أثناء التبديل → أُلغي
     الـ upstream keepalive بتكلفة صفر في p95 (ADR-020).
- **الفشل له مسار محسوب**: digest خاطئ + `--rollback-on-failure` → القديم يظل يخدم، Helm يتراجع
  تلقائياً، والتمرين يتحقق من حدوث تراجع فعلي في `helm history` لا من مجرد عودة الاسم.
- **نقد ذاتي موثّق**: أثناء تمرين الـ rollback أعلن التطبيق إصداراً غير إصداره لأن الـ chart كان
  يكتب فوق `APP_VERSION`؛ الـ digest وحده قال الحقيقة، وهو سبب ADR-021.

## ما تثبته المرحلة 4

- **نفس الـ digest من النظامين، بلا بناء ثانٍ**: Jenkins لا يبني. يحوّل الـ tag إلى
  digest، يسحب `repo@sha256:…`، ويشغّل **نفس** تعريف التحقق (`scripts/verify-release.mjs`)
  الذي يعمل في Actions. النتيجة: 26/26 فحصاً على المحرّكين، نفس الـ digests الثلاثة،
  `agree=true` (ADR-022).
- **البوابة ترفض فعلاً**: تمرين سلبي بـ digest متعمّد → المحرّكان يفشلان في نفس الفحص
  (`expected.match.api`)، Jenkins build `FAILURE`، والحكم `negative-pass`. البوابة ليست ديكوراً.
- **الهجرة ليست big bang**: `PARITY_GATE=shadow|enforce` متغيّر واحد، و`release-verify`
  يعمل على `workflow_run` **دون تعديل** `release.yml`. المرحلة 0 مراقبة فقط، والفرض
  الميكانيكي في المرحلة 2 بعد إثبات التكافؤ. خطوات التقاعد والـ rollback في
  [`docs/JENKINS.md`](docs/JENKINS.md).
- **Jenkins بلا امتيازات**: لا registry credentials، الـ workspace للقراءة فقط، ولا يلمس
  Kubernetes. هو شاهد على القطعة، لا بانيها.
- **الأدلة**: `docs/evidence/jenkins-parity-sha-6456113.json` (local drill),
  `docs/evidence/jenkins-parity-negative.json`, و
  `docs/evidence/jenkins-parity-runner-sha-6456113.json` (GitHub Actions runner).

```powershell
.\scripts\dev.ps1 jenkins-parity     # المحرّكان + المقارنة + كتابة الدليل
.\scripts\dev.ps1 jenkins-negative   # إثبات أن البوابة ترفض digest خاطئاً
```
