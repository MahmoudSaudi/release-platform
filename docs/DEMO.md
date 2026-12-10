# Demo (90 ثانية)

الهدف: يخرج المشاهد بجملة واحدة — «هذا الشخص يعرف كيف يُنشر بأمان ويُثبت ذلك».

| الوقت | اللحظة | ماذا يُرى |
|---|---|---|
| 0–15s | التعريف | `web` يعمل، وبطاقة الإصدار تُظهر `version + gitSha + digest` |
| 15–40s | نشر بلا توقف | نسخة جديدة تظهر في البطاقة بينما `curl` متواصل يسجل **0 أخطاء 5xx** |
| 40–60s | رجوع آمن | حقن نسخة معطوبة → الـ rollout يتوقف → `helm rollback` → الإصدار القديم يعود |
| 60–75s | تكافؤ Jenkins | `make jenkins-parity`: نفس الـ digest، 26/26 فحصاً، `agree=true` |
| 75–90s | التشغيل | لقطة من SLO + تنبيه واحد + سطر من الـ Runbook |

> القاعدة: كل رقم يُعرض يجب أن يكون **قابلاً لإعادة التشغيل بأمر واحد** (`make demo`).

الأوامر وراء السطور أعلاه موجودة الآن: `scripts/load.mjs` و`scripts/zero-downtime-drill.mjs`
و`make k8s-deploy`. المرحلة 4 أضافت سطر Jenkins كأمر واحد: `make jenkins-parity`
(أو `.\scripts\dev.ps1 jenkins-parity`) يشغّل نفس الـ 26 فحصاً على Actions وJenkins
ويطبع `agree: true`. والتمرين السلبي `make jenkins-negative` يثبت أن البوابة ترفض.
المرحلة 7 تجمعها في `make demo`.
