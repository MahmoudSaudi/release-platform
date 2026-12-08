# release-platform

مشروع مرجعي واحد يربط: **Docker · Nginx · GitHub Actions · Linux Admin · Kubernetes · Helm · Jenkins**،
حول أربع مشاكل واقعية تحدث في معظم مشاريع DevOps.

> القاعدة الحاكمة: **لا تدخل أداة إلا بأمر إثبات يفشل بدونها.** كل وحدة لها تمرين يُشغَّل ويُنتج دليلاً مكتوباً.

## الحالة

| المرحلة | المحتوى | الحالة |
|---|---|---|
| 0 | الهيكل + Docker + Nginx + Postgres + Worker + smoke | ✅ مكتملة |
| 1 | CI: build/test/scan/push by digest | ⏳ |
| 2 | k3d + Helm + probes + resources | ⏳ |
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

## الهيكل

```
apps/api      خدمة HTTP: هوية البناء، الصحة، وCRUD
apps/worker   عامل خلفي: FOR UPDATE SKIP LOCKED
apps/web      Nginx: static + reverse proxy (سجل بـ rt/urt)
db/init       سكيمّا أولية + seed
scripts       smoke.sh (bash) · dev.ps1 (ويندوز)
docs          ARCHITECTURE · DECISIONS · RUNBOOK · SLO · DEMO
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
