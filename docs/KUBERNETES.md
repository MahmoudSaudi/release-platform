# Kubernetes (k3d + Helm) — المرحلة 2

الهدف من هذه المرحلة ليس "تشغيل شيء على Kubernetes"، بل إثبات أن **نفس الـ artifact** الذي أعده CI
هو ما يعمل في الكلاستر، وأن الـ chart نفسه يرفض أي شيء آخر.

## من صفر إلى يعمل

```powershell
.\scripts\dev.ps1 k8s-up      # ينشئ كلاستر k3d إن لم يكن موجوداً، ثم helm upgrade --install
.\scripts\dev.ps1 k8s-status  # pods, services, ingress
.\scripts\dev.ps1 k8s-smoke   # يثبت أن ما يعمل هو الـ digest، وأن المسار الكامل يعمل
.\scripts\dev.ps1 k8s-down    # يحذف الكلاستر
```

على Linux/macOS نفس الشيء عبر `make k8s-up` · `make k8s-status` · `make k8s-smoke` · `make k8s-down`.

المتطلبات: `docker`, `k3d`, `kubectl`, `helm`. على ويندوز:

```powershell
winget install -e --id k3d.k3d
winget install -e --id Helm.Helm
```

الـ endpoint المحلي: `http://localhost:8090` (منفذ 8080 محجوز للـ docker compose، وكلاهما يمكن أن يعمل معاً).

## ما الذي أُنشئ فعلاً

```
deploy/helm/platform/
  Chart.yaml
  values.yaml               # الافتراضيات — لا يوجد حقل tag إطلاقاً
  values-local.yaml         # digests الإصدار v0.2.2 + كلمة سر محلية
  templates/
    _helpers.tpl            # platform.image: يرفض أي مرجع ليس sha256:<digest>
    api-deployment.yaml     # probes الثلاثة + preStop + maxUnavailable: 0
    api-service.yaml        # اسم ثابت: api  (لأن nginx يوجّه إلى api:3000)
    worker-deployment.yaml  # بلا Service: لا يستقبل حركة
    web-deployment.yaml     # nginx-unprivileged، uid 101، منفذ 8080
    web-service.yaml        # المنفذ 80 -> 8080
    postgres-statefulset.yaml
    postgres-service.yaml
    postgres-secret.yaml
    migrations-configmap.yaml    # مولَّد من db/migrations
    ingress.yaml            # Traefik المدمج في k3d، بلا host rule
  files/migrations/         # مولَّد، غير مُلتزَم في git
```

### لماذا الـ chart يرفض الـ tag

لا يوجد حقل `tag` في `values.yaml`. المسار الوحيد لبناء اسم الصورة هو:

```yaml
image: {{ include "platform.image" (dict "name" "api" "image" .Values.images.api) | quote }}
```

و`platform.image` في `_helpers.tpl`:

1. يفشل إن كان `digest` فارغاً (`required`).
2. يفشل إن لم يبدأ بـ `sha256:`.
3. يُنتج `repository@sha256:...` فقط.

النتيجة عملية:

```text
$ helm template platform deploy/helm/platform
Error: execution error at (...worker-deployment.yaml:34:20):
images.worker.digest is empty: this chart deploys by digest, never by tag
```

وهذا مُختبَر في CI (خطوة `Refuse a mutable tag`) — أي تعديل يفتح الباب لـ tag سيجعل الـ pipeline أحمر.

### لماذا ثلاثة probes لا probe واحد

| probe | المسار | يلمس قاعدة البيانات؟ | الغرض |
|---|---|---|---|
| `startupProbe` | `/healthz` | لا | يعطي الإقلاع وقتاً دون أن يقتله liveness |
| `readinessProbe` | `/readyz` | **نعم** | لا يصل ترافيك قبل أن يستطيع التطبيق الخدمة فعلاً |
| `livenessProbe` | `/healthz` | لا | يعيد تشغيل عملية معلّقة، لا يعاقب قاعدة بيانات بطيئة |

لو كان liveness يلمس قاعدة البيانات، لأدى انقطاع DB لحظي إلى إعادة تشغيل كل الـ pods — وهو أسوأ من المشكلة الأصلية.

الإطفاء الرشيق: `preStop: sleep 5` يعمل **قبل** `SIGTERM`، فيمنح إزالة الـ endpoint وقتاً للانتشار،
ثم يستقبل التطبيق `SIGTERM` ويُغلق الـ pool (المنطق موجود في `apps/api/src/server.js`).
مع `maxUnavailable: 0` يصبح `kubectl rollout restart` بلا فقدان طلبات — وهو ما ستقيسه المرحلة 3.

### الموارد

كل حاوية لها `requests` و`limits` صريحة. القيم صغيرة لأن الكلاستر المحلي يعيش داخل Docker Desktop
بحدود ~3.5GB، ولا معنى لادعاء أرقام إنتاجية. الأرقام موجودة لأن غيابها هو المشكلة، لا لأنها نهائية.

### قاعدة البيانات

`StatefulSet` بـ `volumeClaimTemplates` على storage class `local-path` (المدمج في k3s).
لا يوجد أي سكربت `initdb`: قاعدة البيانات تُقلع فارغة، والسكيمّا تُبنى بالترحيلات.

`db/migrations/*.sql` تُنسخ إلى الـ chart بـ `scripts/sync-chart-files.mjs` وتُركَّب كـ ConfigMap،
ويشغّلها **initContainer** داخل pod الـ api قبل الحاوية نفسها (`node src/migrate.js`).
أي أن **مصدر الحقيقة واحد** بين compose والكلاستر: نفس الملفات، نفس المُشغِّل، نفس جدول
`schema_migrations`. الفرق الوحيد هو من يستدعيه.

سبب اختيار `initContainer` بدل Helm hook موثّق في ADR-017: الـ hook مع `--wait` يخلق deadlock
على تركيب جديد. الثمن المقبول أن كل pod جديد يشغّل المُشغِّل (no-op بعد أول مرة، محمي بقفل).

> درس مدفوع الثمن: تغيير قالب pod الـ postgres (مثل إزالة mount القديم) **يعيد تشغيل قاعدة
> البيانات**، فتتوقف الكتابة ثوانٍ. حدث فعلاً في تمرين v0.3.0 وأنتج 392 خطأ `500`. لهذا
> لا يُلمس قالب postgres في إصدارات التطبيق، ولذلك الأرقام النهائية (v0.3.3) بلا أي خطأ.

## ما هو مقصود ألا يكون موجوداً

- **HA**: عقدة واحدة، replica واحدة لقاعدة البيانات. ادعاء غير قابل للإثبات.
- **Ingress بدومين حقيقي و TLS**: المرحلة 5 (k3s على VPS + cert-manager).
- **NetworkPolicy / PodSecurityAdmission الصارم**: لاحقاً، لكن الأساس (non-root + readOnlyRootFilesystem) موجود.
- **Secrets مُدارة**: كلمة السر في `values-local.yaml` محلياً وبوعي؛ المرحلة 6 تنقلها إلى Sealed Secrets/SOPS.
- **ArgoCD**: قرار مرفوض (ADR في `DECISIONS.md`) — النشر هنا صريح وقابل للقراءة.

## التحقق اليدوي

```bash
kubectl -n release-platform get pods -o wide
kubectl -n release-platform get pod -l app.kubernetes.io/component=api \
  -o jsonpath='{.items[0].spec.containers[0].image}'
# ghcr.io/mahmoudsaudi/release-platform/api@sha256:...
```

```bash
curl -s http://localhost:8090/api/version
# {"version":"0.2.1","commit":"...","imageDigest":"sha256:..."}
```

## المشاكل الحقيقية التي واجهتها هذه المرحلة

1. **`runAsNonRoot` مع مستخدم نصي**: Kubernetes لا يستطيع التحقق من أن `USER app` غير جذري.
   الحل: `uid/gid 10001` مثبَّت في الـ Dockerfile (ADR-014).
2. **`nginx` كـ root**: الحل هو `nginx-unprivileged` + منفذ 8080 + كل المسارات القابلة للكتابة تحت `/tmp`.
3. **`helm --wait` ينتهي بـ `context deadline exceeded`**: السبب الحقيقي لم يكن Helm، بل
   `CreateContainerConfigError` في الثلاثة. الدرس: اقرأ `kubectl get events` قبل أن تلوم الأداة.
4. **التطبيق كان يموت إذا تأخرت قاعدة البيانات**: `waitForDb` كان يحاول 30 مرة ثم `process.exit(1)`.
   على كلاستر بارد أخذت Postgres ~45 ثانية، فدخل الـ pod في `CrashLoop` بلا سبب حقيقي.
   الحل: إعادة محاولة أبدية بـ backoff، والاستماع يبدأ فوراً، والـ readiness هي التي تمنع الحركة (ADR-015).
5. **Nginx كان يموت لأن `api` غير قابل للحلّ**: nginx يحلّ أسماء الـ upstream مرة واحدة عند الإقلاع،
   وكان CoreDNS ما زال يقلع. الحل: `initContainer` ينتظر `nslookup api` قبل أن يبدأ nginx (ADR-016).
6. **`nslookup` في busybox يكذب**: بعد إضافة الـ initContainer بقي `web` في `Init:0/1` رغم أن
   `nslookup api` يطبع العنوان الصحيح. السبب: busybox يُرجع exit code 1 لأن أول اسم في search path
   (`api.cluster.local`) ردّ NXDOMAIN، رغم نجاحه في الاسم الرابع. الحل: اسم مؤهَّل بالكامل بنقطة نهائية
   (`api.<ns>.svc.cluster.local.`) لتجاوز search path. الدرس: `exit code` هو الحكم، لا وجود السطر في المخرجات.
