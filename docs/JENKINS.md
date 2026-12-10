# Jenkins → GitHub Actions: التكافؤ والهجرة

المرحلة 4 لا تسأل "هل يعمل Jenkins؟" بل تسأل سؤالاً أصعب:

> هل يصل النظامان إلى **نفس الحكم على نفس الـ artifact**، وهل يمكن نقل السلطة
> من أحدهما إلى الآخر **دون إيقاف CI**؟

الجواب هنا مقيس، لا مُعلن: **26 فحصاً** على محرّكين مختلفين، نفس الـ digests،
ونفس الحالة لكل فحص. والدليل في `docs/evidence/`.

---

## 1. لماذا لا يبني Jenkins

البديهي في أي هجرة هو تشغيل البناء نفسه في النظامين ثم مقارنة الناتج. هذا مرفوض
لسببين:

1. **يكسر ADR-004** ("ابنِ مرة واحدة، وانشر الـ digest"). وجود بانيين يعني أن
   هناك نسختين محتملتين لما يُنشر.
2. **لا ينتج نفس البايتات أصلاً.** بناء Docker ليس حتمياً: توقيت الطبقات، ترتيب
   تنزيل الحزم، وmetadata الملفات تختلف. مقارنة "نفس الـ digest من بناءين مستقلين"
   هدف لا يمكن تحقيقه، ومحاولة تحقيقه تُنتج ادعاءً لا دليلاً.

لذلك Jenkins في هذا المشروع **يتحقق ولا يبني**:

- يقرأ الـ tag المنشور من GHCR ويحوّله إلى **digest**.
- يسحب الصورة **بالـ digest**، لا بالـ tag.
- يفحص ما هو مخبوز داخلها، ويشغّلها، ويفحصها.
- يقارن النتيجة بما أعلنه GitHub Actions وما هو منشور فعلاً.

النتيجة: "نفس الـ digest من النظامين" تعني **نفس الهوية لنفس القطعة**، لا نفس
البايتات من بناءين. هذا هو التعريف الوحيد القابل للإثبات.

---

## 2. تعريف التكافؤ

التكافؤ = ثلاث مصالح مستقلة تتفق على الهوية:

```
                     tag: sha-6456113
                            │
              ┌─────────────┼─────────────┐
              ▼             ▼             ▼
        GHCR (anon)    release.json   values-local.yaml
        digest         (Actions)      (deployed)
              │             │             │
              └─────────────┼─────────────┘
                            ▼
                  نفس الـ digest لكل مكوّن
                            │
              ┌─────────────┴─────────────┐
              ▼                           ▼
      engine=actions              engine=jenkins
      (host / CI runner)          (controller in Docker)
              │                           │
              └─────────────┬─────────────┘
                            ▼
              PARITY_RESULT (JSON واحد)
                            │
                            ▼
              compare → docs/evidence/
```

القاعدة الحاكمة: **الـ digest هو الهوية الوحيدة**. الـ tag قابل لإعادة التسمية،
و`latest` ممنوع أصلاً (ADR-010). إذا اختلفت المصالح الثلاث، الفحص يفشل حتى لو
كانت الصورة "تعمل".

---

## 3. ما يفحصه التعريف

التعريف الوحيد هو `scripts/verify-release.mjs`. لا يوجد تعريف ثانٍ في Jenkinsfile؛
الـ Jenkinsfile غلاف رفيع حول نفس الملف.

| المجموعة | الفحوص | ماذا تثبت |
|---|---|---|
| `docker.daemon` | 1 | المحرّك يرى daemon حقيقياً |
| `registry.resolve.*` | 3 | الـ tag يشير إلى digest صالح (لا tag عائم) |
| `release.*` | 6 | الـ manifest يطابق digest + version + commit |
| `deployed.*` | 4 | ما هو منشور فعلاً يطابق ما نُشر (اختياري) |
| `pull.*` + `inspect.*` | 6 | الصورة المسحوبة بالـ digest تحمل نفس labels/env المخبوزة |
| `boot.*` | 3 | api يعلن digest الصحيح عبر `/api/version`، worker يقلع، nginx يخدم `/healthz` |
| `scan.*` | 3 | لا ثغرة CRITICAL **قابلة للإصلاح** في أي صورة |

المجموع: **26 فحصاً**. أي `fail` يعني نتيجة `fail`؛ وضع `shadow` يغيّر رمز الخروج
فقط، ولا يغيّر الحقيقة المكتوبة في الدليل.

نقاط تصميم مقصودة:

- **بدون قاعدة بيانات**: الـ api يقلع ويعلن هويته قبل الاتصال بـ Postgres.
  الفحص يثبت أن القطعة **تعمل**، لا أن الكلاستر مهيأ.
- **بدون بناء**: كل شيء يبدأ من `repo@sha256:...`.
- **Trivy بنسخة مثبّتة بالـ digest**، وكاش مشترك `release-parity-trivy-cache`
  حتى لا يُنزّل كل محرّك قاعدة الثغرات من جديد.
- **مخرَج واحد آلي**: سطر `PARITY_RESULT {json}`. الـ Jenkinsfile لا "يخبر"
  المُشغِّل بالنتيجة؛ المُشغِّل يقرأها من السجل. لا ادعاء بلا دليل.

---

## 4. كيف يعمل محلياً

### 4.1 تشغيل

```powershell
# ويندوز
.\scripts\dev.ps1 jenkins-up        # يبني ويشغّل المتحكّم (127.0.0.1:8081)
.\scripts\dev.ps1 verify-release    # محرّك واحد: Actions-side
.\scripts\dev.ps1 jenkins-parity    # المحرّكان + المقارنة + الدليل
.\scripts\dev.ps1 jenkins-negative  # إثبات أن البوابة ترفض digest خاطئاً
.\scripts\dev.ps1 jenkins-down
```

```bash
# لينكس / macOS / CI
make jenkins-up
make verify-release
make jenkins-parity
make jenkins-negative
make jenkins-down
```

`make jenkins-parity` يشغّل `jenkins-up` أولاً. الـ tag الافتراضي هو آخر إصدار
مسجّل في `docs/evidence/actions-release-v0.3.3.json`، لا HEAD (لأن HEAD قد لا
تكون له صورة بعد). لتغيير الموضوع:

```bash
make jenkins-parity PARITY_TAG=sha-<7> PARITY_RELEASE=release.json
```

### 4.2 المتحكّم

| خاصية | القيمة | السبب |
|---|---|---|
| العنوان | `127.0.0.1:8081` | لا يُعرض على الشبكة |
| المستخدم | `admin` / `parity-local-only` | راحة محلية؛ ليست حدود ثقة |
| الصورة | `jenkins/jenkins:lts-jdk21` **بالـ digest** | لا tag عائم |
| الإضافات | `workflow-aggregator:608.v67378e9d3db_1` · `timestamper:1.32` · `pipeline-stage-view:2.41` | لا أكثر، وبنسخ مثبّتة |
| الـ workspace | `../:/workspace:ro` | Jenkins لا يكتب في المستودع |
| Docker | socket فقط | لا بناء، لا push، لا اعتماديات registry |
| الـ job | `release-platform-parity` | يُنشأ من `init.groovy.d` |

مهم: تعريف الـ job هو **loader** يقرأ `jenkins/Jenkinsfile` من الـ workspace عند
كل بناء. تغيير البوابة يُراجع في git ويُطبَّق بلا إعادة تهيئة المتحكّم.

بعد تغيير `plugins.txt` أو `init.groovy.d` استخدم `make jenkins-reset` (يحذف
الـ home volume)؛ الصورة تنسخ الإضافات إلى الـ home عند أول إقلاع فقط.

### 4.3 الجهات

| الجهة | الأمر | ماذا ينتج |
|---|---|---|
| Actions-side | `verify-release.mjs` على المضيف | `release.json` + registry + deployed |
| Jenkins-side | نفس الملف داخل المتحكّم | نفس الفحوص، `engine=jenkins` |
| المقارنة | `jenkins-parity.mjs` | `docs/evidence/jenkins-parity-<tag>.json` |

المُشغِّل يقرأ `PARITY_RESULT` من سجل Jenkins. الـ `timestamper` يضيف بادئة
`[ISO]` لكل سطر، لذا الـ parser يبحث عن العلامة في أي موضع، لا في بداية السطر.

---

## 5. الدليل المقيس (v0.3.3)

الموضوع: `sha-6456113` · version `0.3.3` · commit `64561135e9dc…`

| القياس | Actions | Jenkins |
|---|---|---|
| النتيجة | `pass` | `pass` |
| الفحوص الناجحة | 26 / 26 | 26 / 26 |
| digest الـ api | `sha256:df1a5841…` | `sha256:df1a5841…` |
| digest الـ worker | `sha256:68290d9d…` | `sha256:68290d9d…` |
| digest الـ web | `sha256:5e84e31d…` | `sha256:5e84e31d…` |
| الزمن | 50.0s | 32.4s |

التمرين الكامل (host ثم Jenkins ثم مقارنة): **98.2 ثانية**، build **#4**،
`agree=true`، `outcome=pass`.

التمرين السلبي: digest متعمّد `sha256:0000…`، وضع `enforce`:

- Actions: `fail`، الفحص الفاشل `expected.match.api`.
- Jenkins: build **#5** بحالة `FAILURE`، نفس الفحص الفاشل ونفس السبب.
- `agree=true`، `outcome=negative-pass`، **81.8 ثانية**.
- التمرين شغّل 23 فحصاً (بلا `--deployed`)؛ الفحص الفاشل واحد فقط، والباقي يمرّ.

هذا هو الفرق بين بوابة حقيقية وبوابة ديكورية: البوابة أُثبت أنها **ترفض**.

الأدلة:

- `docs/evidence/actions-release-v0.3.3.json` — إعلان Actions.
- `docs/evidence/jenkins-parity-sha-6456113.json` — التكافؤ الإيجابي.
- `docs/evidence/jenkins-parity-negative.json` — التكافؤ السلبي.

> أرقام الـ builds أعلاه تخصّ الجلسة التي أنتجت الأدلة. `make jenkins-reset` يمسح
> سجل المتحكِّم ويعيد الترقيم، لكن ملفات `docs/evidence/` لا تتغير: هي سجل التمرين،
> ولا يسجل حالة الخدمة. الـ runner evidence (`jenkins-parity-runner-*.json`) تُنشأ من
> GitHub Actions لكل تشغيل، وتختلف أرقامها عن الأدلة المحلية (runner engine=actions
> vs local engine=jenkins).

---

## 6. الهجرة التدريجية (لا big bang)

التبديل **متغيّر**، لا تعديل كود: `PARITY_GATE=shadow|enforce`.
`release-verify.yml` يعمل على `workflow_run` بعد الإصدار، **ولا يعدّل
`release.yml` ولا `_build.yml`**. لذلك لا يمكنه إيقاف الإصدار في المرحلة 0.

| المرحلة | Actions | Jenkins | هل يوقف الإصدار؟ | شرط الخروج |
|---|---|---|---|---|
| **0. Shadow** (الآن) | `PARITY_GATE=shadow` | `GATE_MODE=shadow` | لا. كلاهما يبلّغ فقط | 3 تمارين متتالية `agree=true` |
| **1. فرض متوازٍ** | `PARITY_GATE=enforce` | `GATE_MODE=enforce` | نعم، قبل الترقية: كلاهما يجب أن ينجح (إجراء Runbook) | إصداران مرّا من المحرّكين بلا فرق |
| **2. Actions فقط** | `verify` يصبح job مطلوباً في مسار الإصدار | shadow أو معطّل | نعم، عبر Actions | إصداران بلا Jenkins في القرار |
| **3. التقاعد** | Actions فقط | يُؤرشف، `make jenkins-reset` | نعم، عبر Actions | نافذة محددة (إصداران) + إعادة التمكين موثّقة |

### الفرق بين "مراقب" و"بوابة"

- في المرحلة 0 `release-verify` **مراقب**: يعمل بعد الإصدار، وأي فشل يظهر كـ run
  أحمر، لكنه لا يغيّر نتيجة `release`.
- في المرحلة 1 الفرض **إجرائي**: الـ Runbook يمنع الترقية قبل نجاح المحرّكين.
  هذا صادق ومقصود؛ لا ندّعي فرضاً ميكانيكياً لم نبنه.
- في المرحلة 2 يُضاف `verify` إلى `release.yml` كـ job يعتمد على البناء، ويصبح
  فشله يمنع الإصدار فعلاً. هذا PR صغير ومقصود، ويُطبق فقط بعد إثبات التكافؤ.

### Rollback

| المستوى | الأمر | الأثر |
|---|---|---|
| إيقاف الفرض فوراً | `gh variable set PARITY_GATE --body shadow` | `release-verify` يبلّغ فقط |
| إيقاف Jenkins | `make jenkins-down` | لا بناء، لا أثر على الـ artifacts |
| مسح حالة Jenkins | `make jenkins-reset` | يعيد الـ home volume |
| التراجع عن المرحلة 2 | `git revert <commit>` | يعيد `release.yml` كما كان |

كل هذه العمليات **لا تلمس الـ digest المنشور**. الهجرة تدور حول من يتحقق، لا حول
ما يُنشر.

---

## 7. المرفوض

- **بناء مستقل في Jenkins**: باني ثانٍ، digest مختلف، وكسر ADR-004/007.
- **مقارنة الـ tags**: tag قابل لإعادة التسمية؛ المقارنة الصحيحة على digest.
- **الاعتماد على حالة build في Jenkins**: الحالة الخضراء لا تعني أن الـ artifact
  صحيح. الدليل هو `PARITY_RESULT`، لا الأيقونة.
- **نسخ منطق البوابة في Jenkinsfile**: أي تعريفين ينحرفان. التعريف واحد،
  والغلاف رفيع.
- **منح Jenkins `write:packages`**: لا يحتاج أن يكتب. التحقق يحتاج القراءة فقط
  (وهي متاحة anonymously لأن الصور public).
- **تشغيل Jenkins على الشبكة**: `127.0.0.1` فقط؛ لا حساب إنتاجي ولا أسرار.

---

## 8. التشخيص

| العَرَض | السبب المحتمل | الإجراء |
|---|---|---|
| `Jenkins is not reachable` | لم يُقلع بعد، أو المنفذ مشغول | `make jenkins-up`؛ أول إقلاع 60–90ث؛ `docker compose logs` |
| `403` عند trigger | crumb مربوط بـ session، والكوكي لم يُرسل | المُشغِّل يرسل `JSESSIONID`؛ إن استمر، `make jenkins-reset` |
| `node: libatomic.so.1` | صورة قديمة بلا `libatomic1` | `make jenkins-up --build` أو `make jenkins-reset` |
| `permission denied` على socket | gid الـ socket لا يطابق gid المتحكّم | لينكس: `DOCKER_GID=$(stat -c %g /var/run/docker.sock) make jenkins-up` |
| إضافة غير موجودة بعد تعديل `plugins.txt` | الـ home volume يحتفظ بالقديم | `make jenkins-reset` |
| `PARITY_RESULT` غير موجود | سطر مقطوع أو بادئة timestamp | parser يبحث عن العلامة في أي موضع ويتجاهل السطر المقطوع |
| Trivy يعيد تنزيل القاعدة | لا كاش | الـ volume `release-parity-trivy-cache` مشترك |
| فحص `deployed` فاشل | `values-local` يتأخر عن الإصدار | طبيعي لغير الإصدار المنشور؛ لا تستخدم `--require-deployed` |
| `agree=false` | المحرّكان يريان شيئاً مختلفاً | لا تُصلح السجل؛ أصلح السبب. هذا فشل هجرة حقيقي |

---

## 9. الحدود

- **متحكّم محلي فقط**: بلا agents، بلا HA، بلا مصادقة مركزية. هذا تمرين هجرة،
  لا منصة Jenkins إنتاجية.
- **لا ينشر**: لا Kubernetes، لا Helm، لا registry push. Jenkins هنا يتحقق فقط.
- **الفرض الميكانيكي يبدأ في المرحلة 2**: حتى ذلك الحين `release-verify` مراقب
  و`PARITY_GATE` يتحكم في رمز الخروج لا في مسار الإصدار.
- **زمن التمرين**: ~1.5–2 دقيقة بعد أن تبرد الصور والكاش. أول تشغيل أبطأ
  (تنزيل قواعد Trivy والصور).
- **الأسرار**: المرحلة 6. هنا لا يوجد سوى كلمة مرور محلية لمتحكّم معزول.
