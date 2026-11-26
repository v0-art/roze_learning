# ROZEPHYR LEARNING — PRODUCTION RELEASE & RECOVERY RUNBOOK

Документ определяет минимальную проверенную эксплуатационную процедуру выпуска серверного релиза (переход схемы PostgreSQL `025 → 028`: Content Contract 1.1 и Session/Report Contract 1.1) на VPS `13.140.93.215` (`https://rozephyr.com`).

> **Важно:** ни одна операция фаз 1–3 на production не выполняется без отдельного явного разрешения владельца. Публикация переработанного учебного архива М01 является отдельной операцией и не входит в выпуск серверного кода.

---

## 1. Целевые параметры выпуска

- **Предыдущий production SHA (`current`):** `3a69267f093a75e62a9944792e18670c675e4d62` (`rozephyr-cd:3a69267f093a75e62a9944792e18670c675e4d62`)
- **Новые SQL-миграции:**
  1. `db/026_v3_homework_submissions.sql`
  2. `db/027_v3_session_contract_11.sql`
  3. `db/028_v3_content_contract_version.sql`
  *(Итого в `relational_schema_migrations`: 24 → 27 записей; миграции `002–025` неизменны.)*
- **Экспериментальный флаг `NEXUS_EXPERIMENTAL_HOMEWORK_GATE`:** **не включается** (остаётся не заданным / выключенным).
- **Эксплуатационные скрипты на VPS (`/opt/rozephyr/ops/`) и их эталонные SHA-256 из Git:**
  - `/opt/rozephyr/ops/rozephyr-backup.sh` (источник: `ops/backup/rozephyr-backup.sh`, SHA-256: `227c0c38a49834582193af09e07bc3e776dfcedb2636c2b6476951b15ab072c7`)
  - `/opt/rozephyr/ops/deploy-receive.sh` (источник: `ops/deploy/receive.sh`, SHA-256: `fa9a7d91f51ac54b5f6ad2803784afd0316d32fb97469260e617b962043b74c0`)
  - `/opt/rozephyr/ops/maintenance.sh` (источник: `ops/deploy/maintenance.sh`, SHA-256: `e216cd6ea214c9356dff66cf108b28a05bf65cbc768a8b2a39a1fc90b459b96f`)

---

## 2. Однозначные условия остановки выпуска (STOP / ABORT)

Выпуск **немедленно останавливается** при любом из следующих условий:

1. **До начала изменений (Фаза 0):**
   - ED25519 SSH host key `SHA256:q1TA4veuFuAyhUKk/Zt65EN/WShBNW9ggssd8Jsxets` не подтверждён владельцем по независимому доверенному каналу (консоль облачного провайдера / серийная консоль VPS).
   - Свободное место на разделе `/` меньше `2 ГиБ` (`2097152` КиБ) или доступная память `MemAvailable` меньше `256 МиБ` (`262144` КиБ).
   - Контейнер `rozephyr-postgres-1` не в статусе `healthy`, либо количество миграций в `relational_schema_migrations` отлично от `24` (`002–025`), либо отсутствует локальный Docker-образ предыдущего релиза `rozephyr-cd:3a69267f093a75e62a9944792e18670c675e4d62`.
2. **До открытия пользовательской записи (Фазы 1–2, этапы `maintenance-enable` … `preopen-verify`):**
   - Не подтверждён код `503` на внешнем `https://rozephyr.com/api/health` после включения щита обслуживания в Caddy.
   - В `pg_stat_activity` остались неадминистративные соединения с БД `rozephyr` после остановки `rozephyr-app-1`.
   - Ошибка создания релизного дампа, несовпадение `.sha256` или несовпадение инвариантов при тестовом `pg_restore` во временную БД.
   - Ошибка миграций `026–028`, ошибка старта нового `rozephyr-app-1` или ошибка любой предрелизной read-only проверки (`preopen-verify`).
   - *Действие:* автоматический откат **Случая А** (восстановление проверенного предрелизного дампа и предыдущего релиза `3a69267`).
3. **После открытия пользовательской записи (Фаза 2 этап `open-traffic-and-health` и Фаза 3):**
   - Любая ошибка приложения, БД или smoke-проверок после снятия щита `503` при наличии новых записей в БД.
   - *Действие:* протокол **Случая Б** (`/opt/rozephyr/ops/maintenance.sh freeze <reason>`). **Категорически запрещено перезаписывать БД предрелизным дампом поверх новых результатов учеников.**

---

## 3. Фаза 0 — Предварительная read-only проверка (без изменения production)

### 3.1. Сверка SSH fingerprint

Владелец сверяет ключ хоста `13.140.93.215` в панели провайдера с локальной записью `known_hosts`:

```sh
ssh-keygen -l -F 13.140.93.215
# Ожидается независимое подтверждение:
# 13.140.93.215 ED25519 SHA256:q1TA4veuFuAyhUKk/Zt65EN/WShBNW9ggssd8Jsxets
```

Запрещено использовать `StrictHostKeyChecking=no`. Также проверьте, что секрет GitHub Actions `VPS_KNOWN_HOSTS` содержит этот же подтверждённый ключ.

### 3.2. Повторная read-only инвентаризация перед окном релиза

```sh
curl --fail --silent --show-error --max-time 10 https://rozephyr.com/api/health

ssh -o BatchMode=yes -o StrictHostKeyChecking=yes root@13.140.93.215 '
  set -e
  readlink -f /opt/rozephyr/current
  df -Pk /opt/rozephyr /root
  free -m
  docker ps -a --format "{{.Names}}\t{{.Image}}\t{{.Status}}" --no-trunc
  docker image inspect rozephyr-cd:3a69267f093a75e62a9944792e18670c675e4d62 >/dev/null && echo "Rollback image OK"
  docker exec rozephyr-app-1 node -p "Boolean(process.env.NEXUS_EXPERIMENTAL_HOMEWORK_GATE)"
  docker exec -i rozephyr-postgres-1 psql -X -v ON_ERROR_STOP=1 -U roze_admin -d rozephyr <<\SQL
SET default_transaction_read_only = on;
SELECT count(*) AS migrations, min(name), max(name) FROM relational_schema_migrations;
SELECT count(*) AS sessions, count(*) FILTER (WHERE r.session_id IS NULL) AS unfinished
FROM v3_sessions s LEFT JOIN v3_reports r ON r.session_id = s.id;
SQL
'
```

Условия продолжения: `/api/health` возвращает `{"status":"ok","storage":"relational"}`, `current` = `3a69267...`, свободно ≥ 2 ГиБ диска и ≥ 256 МиБ `MemAvailable`, `Rollback image OK`, флаг `false`, миграций `24`.

---

## 4. Фаза 1 — Установка и проверка эксплуатационных скриптов без остановки приложения (требует разрешения владельца)

Входящий архив GitHub Actions **не обновляет** скрипты в `/opt/rozephyr/ops/` автоматически — их необходимо установить до запуска CD. В рамках Фазы 1 контейнеры приложения и PostgreSQL **не останавливаются**, миграции и резервное копирование **не запускаются**.

1. В среде с чистыми LF-потоками (Linux / WSL `bash`) передайте три скрипта из целевого `RELEASE_SHA`, проверьте `bash -n` и точные SHA-256 до замены рабочих файлов:

```sh
RELEASE_SHA=$(git rev-parse HEAD)

git show "$RELEASE_SHA:ops/backup/rozephyr-backup.sh" | ssh -o StrictHostKeyChecking=yes root@13.140.93.215 '
  set -euo pipefail; umask 077
  install -d -m 700 /opt/rozephyr/ops /root/rozephyr-backups/releases /root/rozephyr-backups/incidents
  cat > /opt/rozephyr/ops/rozephyr-backup.sh.new
  bash -n /opt/rozephyr/ops/rozephyr-backup.sh.new
  echo "227c0c38a49834582193af09e07bc3e776dfcedb2636c2b6476951b15ab072c7  /opt/rozephyr/ops/rozephyr-backup.sh.new" | sha256sum -c -
  cp -a /opt/rozephyr/ops/rozephyr-backup.sh /opt/rozephyr/ops/rozephyr-backup.before-20261126.sh
  install -m 700 /opt/rozephyr/ops/rozephyr-backup.sh.new /opt/rozephyr/ops/rozephyr-backup.sh
  rm -f /opt/rozephyr/ops/rozephyr-backup.sh.new
'

git show "$RELEASE_SHA:ops/deploy/receive.sh" | ssh -o StrictHostKeyChecking=yes root@13.140.93.215 '
  set -euo pipefail; umask 077
  cat > /opt/rozephyr/ops/deploy-receive.sh.new
  bash -n /opt/rozephyr/ops/deploy-receive.sh.new
  echo "fa9a7d91f51ac54b5f6ad2803784afd0316d32fb97469260e617b962043b74c0  /opt/rozephyr/ops/deploy-receive.sh.new" | sha256sum -c -
  cp -a /opt/rozephyr/ops/deploy-receive.sh /opt/rozephyr/ops/deploy-receive.before-20261126.sh
  install -m 700 /opt/rozephyr/ops/deploy-receive.sh.new /opt/rozephyr/ops/deploy-receive.sh
  rm -f /opt/rozephyr/ops/deploy-receive.sh.new
'

git show "$RELEASE_SHA:ops/deploy/maintenance.sh" | ssh -o StrictHostKeyChecking=yes root@13.140.93.215 '
  set -euo pipefail; umask 077
  cat > /opt/rozephyr/ops/maintenance.sh.new
  bash -n /opt/rozephyr/ops/maintenance.sh.new
  echo "e216cd6ea214c9356dff66cf108b28a05bf65cbc768a8b2a39a1fc90b459b96f  /opt/rozephyr/ops/maintenance.sh.new" | sha256sum -c -
  install -m 700 /opt/rozephyr/ops/maintenance.sh.new /opt/rozephyr/ops/maintenance.sh
  rm -f /opt/rozephyr/ops/maintenance.sh.new
'
```

2. Выполните read-only проверку контрольных сумм и статуса без остановки приложения:

```sh
ssh -o BatchMode=yes -o StrictHostKeyChecking=yes root@13.140.93.215 '
  set -euo pipefail
  sha256sum /opt/rozephyr/ops/rozephyr-backup.sh /opt/rozephyr/ops/deploy-receive.sh /opt/rozephyr/ops/maintenance.sh
  /opt/rozephyr/ops/maintenance.sh status
'
```

---

## 5. Создание защищённого предрелизного backup (требует отдельного разрешения владельца)

Создание релизной резервной копии **не входит в Фазу 1** и выполняется только по отдельному разрешению владельца:

- **Вариант А (отдельный предварительный снимок до запуска CD):**
  ```sh
  ssh -o BatchMode=yes -o StrictHostKeyChecking=yes root@13.140.93.215 '
    set -euo pipefail
    ROZEPHYR_BACKUP_MODE=release \
    ROZEPHYR_BACKUP_LOCK=/root/rozephyr-backups/daily/.backup.lock \
    ROZEPHYR_RELEASE_LABEL=predeploy-3a69267 \
    /opt/rozephyr/ops/rozephyr-backup.sh
    ls -la /root/rozephyr-backups/releases/
  '
  ```
  Команда сохраняет `release-<UTC>-predeploy-3a69267.dump`, `.sha256` и `.invariants` (`0600`) в `/root/rozephyr-backups/releases/` вне 13-дневной ротации, проверяет `pg_restore -l`, восстанавливает дамп во временную БД `rozephyr_verify_*`, сверяет полные построчные SHA-256 всех таблиц и удаляет временную БД.
- **Вариант Б (согласованный снимок при остановленной записи внутри Фазы 2):** даже при наличии предварительного снимка Варианта А обработчик `/opt/rozephyr/ops/deploy-receive.sh` в Фазе 2 после включения `503` и остановки `rozephyr-app-1` создаёт финальный согласованный релизный снимок `release-<UTC>-<old>-to-<new>.dump`, гарантирующий отсутствие записей между backup и миграцией.

---

## 6. Фаза 2 — Production Deployment (требует отдельного разрешения владельца)

### Штатный запуск через GitHub Actions CD

После подтверждения владельцем целевого `RELEASE_SHA`:

```sh
# Выполнять ТОЛЬКО после отдельного разрешения владельца:
git push origin "$RELEASE_SHA:refs/heads/main"
```

Workflow `.github/workflows/deploy.yml`:
1. Прогоняет `verify` (`npm run lint`, `npm test`, `v3-contracts`, `v3-sequence`, `backup-script.test.ts`, `deploy-receive.test.ts`, `npm run build`).
2. Собирает образ `rozephyr-cd:$RELEASE_SHA` на GitHub Runner.
3. Передаёт образ командой `load $RELEASE_SHA`.
4. Передаёт архив конфигурации командой `deploy $RELEASE_SHA`, где `/opt/rozephyr/ops/deploy-receive.sh` автоматически выполняет 10 защищённых шагов:
   - **Блокировка записи:** приостанавливает `rozephyr-backup.timer`, включает в `rozephyr-proxy-1` (Caddy) ответ `503 Service Unavailable` для всех внешних запросов и проверяет код `503` на `https://rozephyr.com/api/health`.
   - **Завершение активных операций:** останавливает `rozephyr-app-1`, закрывает оставшиеся клиентские сессии PostgreSQL и проверяет `0` неадминистративных соединений в `pg_stat_activity`.
   - **Релизный backup вне ротации:** запускает `/opt/rozephyr/ops/rozephyr-backup.sh` в режиме `ROZEPHYR_BACKUP_MODE=release`, сохраняя в `/root/rozephyr-backups/releases/` файлы `release-<UTC>-<old>-to-<new>.dump`, `.sha256` и `.invariants` (права `0600`). Файл `.invariants` в едином `REPEATABLE READ READ ONLY` снимке фиксирует построчные SHA-256 `to_jsonb(t)` по **всем** таблицам схемы `public` (обнаруживая как добавление/удаление строк, так и любой in-place `UPDATE` существующих записей без изменения `count(*)`). Скрипт проверяет `pg_restore -l`, полное восстановление во временную БД `rozephyr_verify_*`, точное совпадение `.invariants` и удаляет временную БД.
   - **Контроль неизменности до миграции:** повторно сверяет инварианты рабочей БД с `.invariants` (гарантия отсутствия скрытых записей между backup и миграцией).
   - **Миграции `026–028`:** запускает одноразовый контейнер `migrate` (`scripts/docker-init.ts`).
   - **Старт нового `app` под защитой `503`:** поднимает `rozephyr-app-1` без переключения `proxy`.
   - **Проверки до открытия записи (`preopen-verify`):** подтверждает сохранение внешнего `503`, проверяет внутренние `/api/health`, `/api/runtime`, `/`, `/api/relational/captcha`, `/api/relational/auth/me` (`401`), наличие миграций `026–028`, 100% совпадение данных с предрелизным `.invariants`, а также от имени роли `roze_app` в транзакции `BEGIN READ ONLY` проверяет чтение курсов, обзоров учеников и побайтовое совпадение SHA-256 всех исторических архивов `v3_sessions` (`1.0`).
   - **Открытие трафика и фиксация `current`:** обновляет и перезагружает `proxy` (Caddy), проверяет внешний `200` на `https://rozephyr.com/api/health`, переключает `/opt/rozephyr/current` и включает `rozephyr-backup.timer`.

*(Если после релиза владелец решит хранить зашифрованную копию релизного `.dump` вне VPS, скопируйте файл `/root/rozephyr-backups/releases/release-*.dump` и его `.sha256` по SSH на защищённый носитель владельца без помещения в Git и без передачи в сторонние облака.)*

---

## 7. Фаза 3 — Read-only проверки после переключения (Smoke Tests)

Сразу после завершения `deploy $RELEASE_SHA` выполните безопасные read-only проверки без создания записей и без действий от имени реальных учеников:

```sh
# 1. Внешний health и время ответа
curl --fail --silent --show-error https://rozephyr.com/api/health
curl --fail --silent --show-error https://rozephyr.com/api/runtime

# 2. Состояние сервисов, миграций, исторических данных и логов на VPS
ssh -o BatchMode=yes -o StrictHostKeyChecking=yes root@13.140.93.215 '
  set -e
  /opt/rozephyr/ops/maintenance.sh status
  ls -la /root/rozephyr-backups/releases/
  docker ps --format "{{.Names}}\t{{.Image}}\t{{.Status}}"
  docker logs --tail 50 rozephyr-app-1
  docker exec -i rozephyr-postgres-1 psql -X -v ON_ERROR_STOP=1 -U roze_admin -d rozephyr <<\SQL
SET default_transaction_read_only = on;
SELECT count(*) AS total_migrations, max(name) AS latest_migration FROM relational_schema_migrations;
SELECT id, item_id, contract_version, octet_length(package_bytes) AS bytes FROM v3_sessions ORDER BY created_at, id;
SELECT count(*) AS reports FROM v3_reports;
SELECT status, count(*) FROM v3_homework GROUP BY status;
SQL
'
```

Проверки, создающие записи (пробный вход, скачивание тестовой сессии 1.1 или отправка тестового ДЗ), выполняются **только по отдельному решению владельца** в выделенном тестовом курсе/аккаунте, с пониманием того, что любая новая запись переводит систему из режима Случая А в режим Случая Б. Запрещено загружать синтетические Result ZIP от имени реальных учеников.

---

## 8. Политика аварийного восстановления (Recovery)

### Случай А — Отказ ДО открытия пользовательской записи (или при отсутствии новых записей после backup)

- Весь критический интервал (от начала обслуживания через backup, миграцию, запуск нового `app` и `preopen-verify` до переключения `proxy`) закрыт ответом `503` в Caddy.
- При любой ошибке (включая этап после открытия `proxy`) обработчик `on_exit` в `deploy-receive.sh` **сначала** закрывает внешний трафик (`503` в Caddy либо остановка контейнера `proxy`) и завершает `rozephyr-app-1` со всеми клиентскими сессиями БД (`0` соединений в `pg_stat_activity`), исключая окно гонки TOCTOU, и **только на замороженной БД** сверяет полные построчные SHA-256 `.invariants` всех таблиц `public` (в режиме fail-closed: при невозможности подтвердить `0` соединений или прочитать `.invariants` автоматический откат БД блокируется).
- Если данные всех таблиц идентичны предрелизному снимку, `deploy-receive.sh` автоматически восстанавливает предрелизный дамп в новую БД `rozephyr_rb_<stamp>`, сохраняет проблемную БД как `rozephyr_failed_<stamp>`, переименовывает базы, запускает `migrate` предыдущего релиза `3a69267` (восстанавливая права `roze_app` на схему `025`) и возвращает прежний `app` и `proxy` с проверкой `200` на `/api/health`.
- **Ручной запуск Случая А** (если требуется вручную вернуться к предрелизному снимку при гарантированном отсутствии новых записей — скрипт сам проверит `.invariants` и откажет с кодом `2`, если появились новые данные):
   ```sh
   /opt/rozephyr/ops/maintenance.sh restore-preopen /root/rozephyr-backups/releases/release-<STAMP>-<LABEL>.dump
   ```
   *(Перед повторной доставкой того же SHA после разбора причины удалите каталог неуспешного релиза `/opt/rozephyr/releases/<FAILED_SHA>` и при необходимости архивную БД `rozephyr_failed_<STAMP>` после сохранения её дампа.)*

### Случай Б — Инцидент ПОСЛЕ возобновления пользовательской записи

Если после открытия трафика пользователи уже создали новые сессии, сдали домашние задания или загрузили отчёты, **восстановление предрелизного дампа поверх рабочей БД запрещено** (и блокируется технически проверкой `.invariants`).

Порядок действий оператора на VPS:

1. **Немедленно остановить новые записи и зафиксировать актуальное состояние БД и журналов:**
   ```sh
   /opt/rozephyr/ops/maintenance.sh freeze post-release-incident
   ```
   Команда переводит Caddy в `503`, корректно завершает `rozephyr-app-1` и соединения с БД, сохраняет последние 500 строк логов всех контейнеров в `/root/rozephyr-backups/incidents/incident-<STAMP>-post-release-incident/` и создаёт **новый проверенный релизный дамп актуальной БД (включая все новые записи учеников)** с `.sha256` и `.invariants` в `/root/rozephyr-backups/releases/`.
2. **Определить причину отказа** по сохранённым логам и состоянию таблиц в режиме `SET default_transaction_read_only = on`.
3. **Приоритетный путь — `fix-forward`:** подготовить минимальное целевое исправление на ветке релиза, пройти изолированные проверки, доставить исправленный образ (или при устранении инфраструктурной причины на хосте выполнить `/opt/rozephyr/ops/maintenance.sh unfreeze`).
4. **Если `fix-forward` невозможен:** не перезаписывая `rozephyr` старым дампом, на основании сохранённого пост-инцидентного дампа подготовить и испытать на изолированной PostgreSQL 17 отдельный согласованный с владельцем сценарий выгрузки и сохранения новых результатов учеников перед возвратом схемы `025`.
