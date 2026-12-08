# Runbook

قاعدة: **العَرَض → الفحص → الإجراء**. لا خطوات عشوائية.

## الحالة: `up` ينتهي لكن الواجهة لا تفتح

```powershell
docker compose ps          # أو: .\scripts\dev.ps1 ps
docker compose logs --tail=50 api web
```

| العَرَض | الفحص | الإجراء |
|---|---|---|
| `web` غير healthy | `docker compose logs web` | تحقق من صحة `apps/web/nginx.conf` (`nginx -t`) |
| `api` يعيد التشغيل | `logs api` فيه `db_not_ready` | انتظر `postgres` healthy أو راجع `DATABASE_URL` |
| `port is already allocated` | `netstat -ano | findstr :8080` | غيّر `WEB_PORT` في `.env` |
| الصفحة تعمل و`/api` يفشل | `curl localhost:3000/readyz` | الـ API لا يرى قاعدة البيانات |

## الحالة: `/readyz` يعيد `draining`

هذا **سلوك مقصود** أثناء `SIGTERM`. إذا استمر بعد الإقلاع فمعناه أن `waitForDb` فشل.

## الحالة: الـ worker لا ينهي المهام

```powershell
docker compose logs -f worker
docker compose exec postgres psql -U app -d app -c "select id,status,attempts from jobs order by id desc limit 10;"
```

- كل الصفوف `queued` → الـ worker لا يعمل أو `DATABASE_URL` خاطئ.
- صفوف `running` عالقة → نسخة worker قُتلت بـ `SIGKILL`؛ تحتاج إعادة تعيين (سياسة الاسترداد تأتي في المرحلة 3).

## الحالة: تغيير السكيمّا لا يظهر

سكربتات `db/init` تُنفَّذ فقط على volume فارغ:
```powershell
.\scripts\dev.ps1 reset
```

## الحالة: أريد البدء من الصفر تماماً

```powershell
docker compose down -v --remove-orphans
docker image prune -f
.\scripts\dev.ps1 up
```
