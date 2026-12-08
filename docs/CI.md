# CI/CD

## خط الأنابيب

```
pull_request / push(main)                    tag v*  |  workflow_dispatch
        │                                            │
        ▼                                            ▼
┌───────────────────┐                        ┌───────────────────┐
│ quality           │                        │ release           │
│  install → lint   │                        │  api/worker/web   │
│  schema → tests   │                        │  push: true       │
└─────────┬─────────┘                        │  → digest         │
          │                                  └─────────┬─────────┘
          ├──────────────┬──────────────┐              │
          ▼              ▼              ▼              ▼
   ┌────────────┐ ┌────────────┐ ┌────────────┐ ┌──────────────┐
   │ image api  │ │image worker│ │ image web  │ │ release.json │
   │ build+scan │ │ build+scan │ │ build+scan │ │ + summary    │
   └────────────┘ └────────────┘ └────────────┘ └──────────────┘
          │
          ▼
   ┌─────────────────────────┐
   │ stack smoke             │
   │ compose up --wait       │
   │ scripts/smoke.sh        │
   └─────────────────────────┘
```

`_build.yml` هو **التعريف الوحيد** لبناء أي صورة. CI يناديه بـ `push: false`، والإصدار بـ `push: true`.
لو اختلف المساران، تكون ضمانة "ابنِ مرة واحدة" قد انكسرت بصمت.

## البوابات بالترتيب

| # | البوابة | تفشل عندما | لماذا هنا |
|---|---|---|---|
| 1 | `lint` | خطأ أسلوبي/متغير غير مستخدم | أرخص فشل ممكن، وأسرعه |
| 2 | `test` | سلوك خاطئ (9 اختبارات API + 2 للـ worker) | قبل إنفاق وقت على بناء صورة |
| 3 | `scan` | ثغرة **CRITICAL قابلة للإصلاح** | بعد البناء، قبل أن تصل الصورة لأي مكان |
| 4 | `stack smoke` | الحزمة لا تعمل فعلياً معاً | لا يكفي أن الصورة "تُبنى" |

### سياسة الفحص

- نفشل على `CRITICAL` **القابلة للإصلاح فقط** (`ignore-unfixed: true`).
- `HIGH` تُسجَّل في SARIF وتُرفع لتبويب Security، ولا توقف التسليم.
- السبب: معظم صور الأساس تحمل ثغرات بلا إصلاح؛ بوابة تفشل دائماً تُعلَّم كضجيج ثم تُعطَّل.

هذه السياسة أثبتت قيمتها فوراً: أول تشغيل كشف `cross-spawn 7.0.6` (CRITICAL، مُصلَح) داخل
`npm` المرفق بصورة Node. الحل لم يكن تجاهلاً، بل **إزالة npm من صورة التشغيل**.

## التشغيل محلياً (نفس الأوامر)

```powershell
.\scripts\dev.ps1 verify   # lint + tests  (يحتاج postgres شغالاً)
.\scripts\dev.ps1 build
.\scripts\dev.ps1 scan     # trivy على الصور المحلية
.\scripts\dev.ps1 smoke
```
أو على لينكس: `make verify`, `make build`, `make scan`, `make ci`.

## كيف تصدر نسخة

```bash
git tag v0.1.0
git push origin v0.1.0
```

النتيجة: ثلاث صور على GHCR + `release.json` يحتوي `image@sha256:...` لكل مكوّن.
**النشر لاحقاً يستخدم الـ digest، لا الـ tag.**

## التحقق من ملفات الـ workflow نفسها

```bash
docker run --rm -v "$PWD:/repo" -w /repo rhysd/actionlint:latest
```

يُشغَّل قبل كل تعديل على `.github/workflows/`، لأن خطأ YAML هنا لا يظهر إلا على GitHub.

## ما لا يفعله هذا الخط بعد

- لا ينشر إلى Kubernetes (المرحلة 2).
- لا يوقّع الصور (cosign) — مرشح للمرحلة 6.
- لا يقيس زمن الخط أو معدل فشله — بيانات DORA تأتي بعد الاستقرار.
