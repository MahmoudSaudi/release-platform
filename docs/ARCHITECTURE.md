# Architecture

## الغاية

منصة إصدار مصغّرة لكن **حقيقية**: تطبيق واحد، مسار نشر واحد، وأربع مشاكل تشغيلية مُعالجة بأدلة.
الهدف ليس تشغيل أكبر عدد من الأدوات، بل إثبات الحُكم الهندسي: ماذا نضيف، وماذا نرفض، ولماذا.

## المكوّنات

```
                    ┌─────────────────────────────────────────┐
  browser ────────► │  web (nginx:1.31-alpine, uid 101)       │
                    │  · static assets + immutable caching    │
                    │  · /api/* → upstream (no keepalive)     │
                    │  · access log: rt= / urt=               │
                    └───────────────┬─────────────────────────┘
                                    │ http/1.1, connection per request
                                    ▼
                    ┌─────────────────────────────────────────┐
                    │  api (node:26-alpine, non-root)         │
                    │  initContainer: migrate (advisory lock) │
                    │  /healthz  liveness  (no DB)            │
                    │  /readyz   readiness (DB + schema level)│
                    │  /api/version  build identity           │
                    │  /metrics  prometheus text              │
                    └───────────────┬─────────────────────────┘
                                    │ pg pool (max 10)
                    ┌───────────────▼─────────────────────────┐
                    │  postgres:16-alpine                     │
                    │  items · jobs · schema_migrations       │
                    └───────────────▲─────────────────────────┘
                                    │ claim: FOR UPDATE SKIP LOCKED
                    ┌───────────────┴─────────────────────────┐
                    │  worker (node:26-alpine, non-root)      │
                    │  graceful drain of the in-flight job    │
                    └─────────────────────────────────────────┘
```

## تدفق الطلب

1. المتصفح يطلب `/` → Nginx يخدم `index.html` بـ `Cache-Control: no-store`.
2. `app.js` يطلب `/api/version` → Nginx يمرر إلى `api` مع `X-Request-Id`.
3. الـ API يكتب سطر JSON واحد فيه `id, method, path, status, duration_ms`.
4. عند `POST /api/jobs` يُدرج صف `queued`، ويستلمه الـ worker خلال ثانية.

## تدفق الترحيل (migrations)

1. صورة الـ api تحتوي `src/migrate.js`، والـ chart يركّب `db/migrations` كـ ConfigMap.
2. قبل أن تبدأ حاوية الـ api، يعمل الـ initContainer ويتصل بقاعدة البيانات (ينتظرها حتى 120ث).
3. يأخذ `pg_advisory_lock` → نُسخ متعددة لا تتسابق.
4. يطبّق الملفات المعلّقة فقط، كل ملف في معاملة واحدة، ويسجّل `version + checksum`.
5. أي ملف تغيّر بعد تطبيقه = فشل صريح، لا تخطي صامت.
6. فقط بعد ذلك تُقلع الـ api، و`/readyz` لا ينجح إلا إذا كان إصدار السكيمّا المطلوب موجوداً.

النتيجة العملية: لا pod يخدم سكيمّا لا يفهمها، ويمكن الرجوع لإصدار سابق لأن الترحيلات إضافية.

## الثوابت التصميمية

| الثابت | كيف يُفرض هنا |
|---|---|
| هوية الـ artifact | `/api/version` يعرض `version`, `gitSha`, `imageDigest`؛ الإصدار مخبوز في الصورة (ADR-021) |
| فصل liveness/readiness | `/healthz` لا يلمس DB؛ `/readyz` يلمسها **ويتحقق من السكيمّا** |
| الإطفاء الآمن | `SIGTERM` → `setReady(false)` → `closeIdleConnections()` → `server.close()` → `pool.end()` |
| نافذة التفريغ | 15 ثانية داخلياً < 30 ثانية في orchestrator |
| منع المعالجة المزدوجة | `FOR UPDATE SKIP LOCKED` |
| الأدلة لا الادعاءات | `rt=` و`urt=` في سجل Nginx + تقرير كل تمرين في `docs/evidence/` |
| تكافؤ المحرّكين | تعريف تحقق واحد (`verify-release.mjs`) على Actions وJenkins، والهوية digest من ثلاث مصادر (ADR-022) |
| الترحيلات إضافية | expand/contract: القديم يخدم والجديد يطبّق الترحيل في نفس اللحظة |
| صفر توقف | `maxUnavailable: 0` + readiness gate + preStop + لا upstream keepalive |

## غير أهداف (مقصودة)

- لا microservices، لا service mesh، لا GitOps controller، لا Vault، لا ELK.
- لا ادعاء High Availability: النشر النهائي على عقدة واحدة.
- لا HPA "إنتاجي": التوسيع الأفقي هنا تمرين تعليمي فقط.

الأسباب مسجلة في `DECISIONS.md`.
