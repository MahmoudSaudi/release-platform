# Architecture

## الغاية

منصة إصدار مصغّرة لكن **حقيقية**: تطبيق واحد، مسار نشر واحد، وأربع مشاكل تشغيلية مُعالجة بأدلة.
الهدف ليس تشغيل أكبر عدد من الأدوات، بل إثبات الحُكم الهندسي: ماذا نضيف، وماذا نرفض، ولماذا.

## المكوّنات

```
                    ┌─────────────────────────────────────────┐
  browser ────────► │  web (nginx:1.27-alpine)                │
                    │  · static assets + immutable caching    │
                    │  · /api/* → upstream keepalive          │
                    │  · access log: rt= / urt=               │
                    └───────────────┬─────────────────────────┘
                                    │ http/1.1 keepalive
                                    ▼
                    ┌─────────────────────────────────────────┐
                    │  api (node:22-alpine, non-root)         │
                    │  /healthz  liveness  (no DB)            │
                    │  /readyz   readiness (DB ping)          │
                    │  /api/version  build identity           │
                    │  /metrics  prometheus text              │
                    └───────────────┬─────────────────────────┘
                                    │ pg pool (max 10)
                    ┌───────────────▼─────────────────────────┐
                    │  postgres:16-alpine                     │
                    │  items · jobs(status, id index)         │
                    └───────────────▲─────────────────────────┘
                                    │ claim: FOR UPDATE SKIP LOCKED
                    ┌───────────────┴─────────────────────────┐
                    │  worker (node:22-alpine, non-root)      │
                    │  graceful drain of the in-flight job    │
                    └─────────────────────────────────────────┘
```

## تدفق الطلب

1. المتصفح يطلب `/` → Nginx يخدم `index.html` بـ `Cache-Control: no-store`.
2. `app.js` يطلب `/api/version` → Nginx يمرر إلى `api` مع `X-Request-Id`.
3. الـ API يكتب سطر JSON واحد فيه `id, method, path, status, duration_ms`.
4. عند `POST /api/jobs` يُدرج صف `queued`، ويستلمه الـ worker خلال ثانية.

## الثوابت التصميمية

| الثابت | كيف يُفرض هنا |
|---|---|
| هوية الـ artifact | `/api/version` يعرض `version`, `gitSha`, `imageDigest` |
| فصل liveness/readiness | `/healthz` لا يلمس DB؛ `/readyz` يلمسها |
| الإطفاء الآمن | `SIGTERM` → `setReady(false)` → `server.close()` → `pool.end()` |
| نافذة التفريغ | 15 ثانية داخلياً < 30 ثانية في orchestrator |
| منع المعالجة المزدوجة | `FOR UPDATE SKIP LOCKED` |
| الأدلة لا الادعاءات | `rt=` و`urt=` في سجل Nginx |

## غير أهداف (مقصودة)

- لا microservices، لا service mesh، لا GitOps controller، لا Vault، لا ELK.
- لا ادعاء High Availability: النشر النهائي على عقدة واحدة.
- لا HPA "إنتاجي": التوسيع الأفقي هنا تمرين تعليمي فقط.

الأسباب مسجلة في `DECISIONS.md`.
