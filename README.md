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
| 3 | نشر بلا توقف + سياسة migrations + تمرين فشل | ⏳ |
| 4 | تكافؤ Jenkins → Actions والهجرة | ⏳ |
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

إعادة بناء من الصفر بعد تغيير السكيمّا:
```powershell
.\scripts\dev.ps1 reset     # أو: make reset
```

> سكربتات `db/init` تعمل **فقط** على volume فارغ.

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

## الهيكل

```
apps/api      خدمة HTTP: هوية البناء، الصحة، وCRUD
apps/worker   عامل خلفي: FOR UPDATE SKIP LOCKED
apps/web      Nginx: static + reverse proxy (سجل بـ rt/urt)
db/init       سكيمّا أولية + seed
deploy/helm   chart الـ platform (k3d محلياً، k3s لاحقاً بنفس الـ chart)
scripts       smoke.sh · k8s-smoke.sh · sync-chart-files.mjs · dev.ps1 (ويندوز)
docs          ARCHITECTURE · DECISIONS · KUBERNETES · RUNBOOK · SLO · DEMO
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
.\scripts\dev.ps1 verify   # lint + 11 اختباراً — نفس ما يفعله CI أولاً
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

التفاصيل والسياسة الكاملة في [`docs/CI.md`](docs/CI.md).

## ما تثبته المرحلة 1

- **تعريف بناء واحد** (`_build.yml`) يستخدمه CI والإصدار — لا ازدواج، لا انحراف.
- كل صورة تُوسم بـ `sha-<short>` ويُطبع **digest**، والنشر لاحقاً سيعتمد عليه لا على `latest`.
- **بوابة أمنية حقيقية**: أول تشغيل كشف `cross-spawn 7.0.6` (CRITICAL) داخل `npm` في صورة Node،
  فأُزيل npm من صورة التشغيل — الإصلاح في السبب، لا في ملف تجاهل.
- `stack` job يثبت أن `clone → compose up --wait → smoke` يعمل على نظافة.
- ملفات الـ workflow تُفحص بـ `actionlint` قبل الدفع.
