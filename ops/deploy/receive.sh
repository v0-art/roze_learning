#!/usr/bin/env bash
# Installed outside the deployed release and invoked only by the restricted SSH key.
set -Eeuo pipefail
umask 077

[[ ${SSH_ORIGINAL_COMMAND:-} =~ ^(load|deploy)\ ([0-9a-f]{40})$ ]] || { echo 'Invalid deployment command.' >&2; exit 1; }
operation=${BASH_REMATCH[1]}
revision=${BASH_REMATCH[2]}

base=/opt/rozephyr
[[ -z "${ROZEPHYR_BASE_OVERRIDE:-}" ]] || base=$ROZEPHYR_BASE_OVERRIDE
env_file=${ROZEPHYR_ENV_FILE:-$base/app/.env.vps}
release=$base/releases/$revision
image="rozephyr-cd:$revision"
project=${ROZEPHYR_COMPOSE_PROJECT:-rozephyr}
postgres_container=${ROZEPHYR_POSTGRES_CONTAINER:-${project}-postgres-1}
app_container=${ROZEPHYR_APP_CONTAINER:-${project}-app-1}
proxy_container=${ROZEPHYR_PROXY_CONTAINER:-${project}-proxy-1}
db_name=${ROZEPHYR_POSTGRES_DB:-rozephyr}
db_user=${ROZEPHYR_POSTGRES_USER:-roze_admin}
health_url=${ROZEPHYR_HEALTH_URL:-https://rozephyr.com/api/health}
backup_script=${ROZEPHYR_BACKUP_SCRIPT:-$base/ops/rozephyr-backup.sh}
min_free_kb=${ROZEPHYR_DEPLOY_MIN_FREE_KB:-2097152}
min_avail_ram_kb=${ROZEPHYR_MIN_AVAIL_RAM_KB:-262144}

[[ "$db_name" =~ ^[a-zA-Z0-9_]{1,63}$ ]] || { echo 'Invalid database name.' >&2; exit 1; }
[[ "$db_user" =~ ^[a-zA-Z0-9_]{1,63}$ ]] || { echo 'Invalid database user.' >&2; exit 1; }

install -d -m 700 "$base/releases"
exec 9>"$base/deploy.lock"
flock -n 9 || { echo 'Another deployment is running.' >&2; exit 1; }
test -f "$env_file"
(( $(df -Pk "$base" | awk 'NR==2 {print $4}') >= min_free_kb )) || { echo 'Less than 2 GiB free.' >&2; exit 1; }

if [[ $operation == load ]]; then
  gzip -dc | docker load
  docker image inspect "$image" >/dev/null
  echo "Image loaded: $revision"
  exit 0
fi

docker image inspect "$image" >/dev/null || { echo 'The release image has not been loaded.' >&2; exit 1; }
[[ ! -e "$release" ]] || { echo 'This revision already has a release directory.' >&2; exit 1; }

if [[ -r /proc/meminfo ]] && (( min_avail_ram_kb > 0 )); then
  avail_ram_kb=$(awk '/^MemAvailable:/ {print $2}' /proc/meminfo)
  [[ "$avail_ram_kb" =~ ^[0-9]+$ ]] && (( avail_ram_kb >= min_avail_ram_kb )) || { echo 'Insufficient available RAM for safe release.' >&2; exit 1; }
fi

previous_release=""
previous_revision="initial"
previous_image=""
if [[ -L "$base/current" ]]; then
  previous_release=$(readlink -f "$base/current")
  previous_revision=$(basename "$previous_release")
  previous_image="rozephyr-cd:$previous_revision"
  [[ -d "$previous_release" && -f "$previous_release/compose.vps.yaml" && -f "$previous_release/Caddyfile" ]] || { echo 'Previous release directory under current is incomplete.' >&2; exit 1; }
  docker image inspect "$previous_image" >/dev/null || { echo "Previous release image is missing for rollback: $previous_image" >&2; exit 1; }
fi

[[ -x "$backup_script" ]] || { echo "Backup script is missing or not executable: $backup_script" >&2; exit 1; }
[[ $(docker inspect -f '{{.State.Health.Status}}' "$postgres_container") == healthy ]] || { echo 'PostgreSQL container is not healthy.' >&2; exit 1; }
[[ $(docker inspect -f '{{.State.Running}}' "$proxy_container") == true ]] || { echo 'Proxy container is not running.' >&2; exit 1; }

mkdir -m 700 "$release"
tar -xzf - -C "$release" --no-same-owner --no-same-permissions
test -f "$release/compose.vps.yaml"
test -f "$release/Caddyfile"

write_compose_override() {
  local dir=$1
  cat > "$dir/.compose-cd.yaml" <<'YAML'
services:
  migrate:
    image: ${ROZEPHYR_RELEASE_IMAGE:?}
    pull_policy: never
  app:
    image: ${ROZEPHYR_RELEASE_IMAGE:?}
    pull_policy: never
YAML
}
write_compose_override "$release"

collect_invariants() {
  local target_db=$1
  local raw
  raw=$(docker exec -i "$postgres_container" psql -X -q -v ON_ERROR_STOP=1 -U "$db_user" -d "$target_db" -At <<'SQL'
SET default_transaction_read_only = on;
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT 'migrations=' || count(*) || ':' || COALESCE(encode(sha256(convert_to(string_agg(name || '=' || checksum, ',' ORDER BY name), 'UTF8')), 'hex'), 'empty')
FROM public.relational_schema_migrations;
SELECT format(
  'SELECT %L || ''='' || count(*) || '':'' || encode(sha256(convert_to(string_agg(row_sha, '','' ORDER BY row_sha), ''UTF8'')), ''hex'') FROM (SELECT encode(sha256(convert_to((%s)::text, ''UTF8'')), ''hex'') AS row_sha FROM public.%I AS t) s HAVING count(*) > 0;',
  tablename,
  CASE tablename
    WHEN 'v3_homework' THEN 'CASE WHEN to_jsonb(t)->>''source_session_id'' IS NULL THEN to_jsonb(t) - ''source_session_id'' ELSE to_jsonb(t) END'
    WHEN 'v3_sessions' THEN 'CASE WHEN to_jsonb(t)->>''contract_version'' = ''1.0'' THEN to_jsonb(t) - ''contract_version'' ELSE to_jsonb(t) END'
    WHEN 'v3_content_revisions' THEN 'CASE WHEN to_jsonb(t)->>''content_contract_version'' = ''1.0'' THEN to_jsonb(t) - ''content_contract_version'' ELSE to_jsonb(t) END'
    ELSE 'to_jsonb(t)'
  END,
  tablename
)
FROM pg_tables
WHERE schemaname = 'public'
  AND tablename <> 'relational_schema_migrations'
ORDER BY tablename \gexec
SELECT 'invariant_sentinel=ok';
COMMIT;
SQL
  ) || return 1
  printf '%s\n' "$raw" | grep -q '^migrations=[0-9]\+:' || return 1
  printf '%s\n' "$raw" | grep -q '^invariant_sentinel=ok$' || return 1
  printf '%s\n' "$raw"
}

data_only_invariants() {
  grep -v '^migrations='
}

enable_maintenance_shield() {
  docker exec -i "$proxy_container" sh -c 'cat > /tmp/Caddyfile.maintenance && caddy reload --config /tmp/Caddyfile.maintenance --adapter caddyfile' <<'CADDY'
{$SITE_ADDRESS} {
    header Cache-Control "no-store"
    header Retry-After "120"
    header Content-Type "application/json; charset=utf-8"
    respond "{\"status\":\"maintenance\",\"error\":\"Проводится плановое обновление платформы. Запись временно приостановлена.\"}" 503 {
        close
    }
}
CADDY
  local attempt code=""
  for attempt in 1 2 3 4 5 6; do
    code=$(curl --silent --output /dev/null --write-out '%{http_code}' --max-time 10 "$health_url" || true)
    if [[ "$code" == "503" ]]; then
      return 0
    fi
    sleep 0.3
  done
  echo "Maintenance shield check failed on $health_url (expected 503, got ${code:-none})." >&2
  return 1
}

disable_maintenance_shield() {
  local target_dir=$1
  local target_img=$2
  ROZEPHYR_RELEASE_IMAGE="$target_img" docker compose -p "$project" --env-file "$env_file" -f "$target_dir/compose.vps.yaml" -f "$target_dir/.compose-cd.yaml" up -d --no-build --wait --wait-timeout 60 proxy
  local attempt
  for attempt in 1 2 3 4 5 6; do
    if docker exec "$proxy_container" sh -c 'rm -f /tmp/Caddyfile.maintenance && caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile' >/dev/null 2>&1; then
      break
    fi
    sleep 0.5
  done
  local body=""
  for attempt in 1 2 3 4 5 6 7 8; do
    if body=$(curl --fail --silent --show-error --max-time 10 "$health_url" 2>/dev/null) && [[ "$body" == *'"status":"ok"'* && "$body" == *'"storage":"relational"'* ]]; then
      return 0
    fi
    sleep 0.5
  done
  echo "External health check failed on $health_url." >&2
  return 1
}

drain_app_and_connections() {
  docker stop --time 30 "$app_container" >/dev/null 2>&1 || true
  docker exec "$postgres_container" psql -X -v ON_ERROR_STOP=1 -U "$db_user" -d postgres -Atc \
    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '$db_name' AND pid <> pg_backend_pid() AND usename <> '$db_user';" >/dev/null
  local remaining
  remaining=$(docker exec "$postgres_container" psql -X -v ON_ERROR_STOP=1 -U "$db_user" -d postgres -Atc \
    "SELECT count(*) FROM pg_stat_activity WHERE datname = '$db_name' AND pid <> pg_backend_pid() AND usename <> '$db_user';")
  [[ "$remaining" == "0" ]] || { echo "Active database connections remain ($remaining)." >&2; return 1; }
}

verify_app_internal() {
  [[ $(docker inspect -f '{{.State.Health.Status}}' "$app_container") == healthy ]] || { echo "App container $app_container is not healthy." >&2; return 1; }
  docker exec "$app_container" node -e '
    (async () => {
      const base = "http://127.0.0.1:" + (process.env.PORT || "3000");
      const h = await fetch(base + "/api/health");
      if (h.status !== 200) throw new Error("health HTTP " + h.status);
      const hj = await h.json();
      if (hj.status !== "ok" || hj.storage !== "relational") throw new Error("unexpected health payload");
      const rt = await fetch(base + "/api/runtime");
      if (rt.status !== 200 || (await rt.json()).storage !== "relational") throw new Error("unexpected runtime payload");
      const root = await fetch(base + "/");
      if (root.status !== 200) throw new Error("root HTTP " + root.status);
      const cap = await fetch(base + "/api/relational/captcha");
      if (cap.status !== 200) throw new Error("captcha HTTP " + cap.status);
      const cj = await cap.json();
      if (!cj.token || !cj.svg) throw new Error("invalid captcha payload");
      const me = await fetch(base + "/api/relational/auth/me");
      if (me.status !== 401) throw new Error("expected 401 on unauthenticated auth/me, got " + me.status);
    })().catch((err) => { console.error(err.message || err); process.exit(1); });
  '
}

verify_preopen_state() {
  local ext_code
  ext_code=$(curl --silent --output /dev/null --write-out '%{http_code}' --max-time 10 "$health_url" || true)
  [[ "$ext_code" == "503" ]] || { echo "Maintenance shield was not active during pre-open verification (HTTP $ext_code)." >&2; return 1; }

  verify_app_internal

  local mig_check
  mig_check=$(docker exec "$postgres_container" psql -X -v ON_ERROR_STOP=1 -U "$db_user" -d "$db_name" -Atc \
    "SET default_transaction_read_only = on; SELECT count(*) FROM relational_schema_migrations WHERE name IN ('026_v3_homework_submissions.sql','027_v3_session_contract_11.sql','028_v3_content_contract_version.sql');" | tail -n 1)
  [[ "$mig_check" == "3" ]] || { echo "Expected migrations 026-028 to be applied, found $mig_check/3." >&2; return 1; }

  local expected_data actual_data
  expected_data=$(cat "$release_dump.invariants" | data_only_invariants)
  actual_data=$(collect_invariants "$db_name" | data_only_invariants)
  if [[ "$expected_data" != "$actual_data" ]]; then
    echo 'Pre-open database data invariants diverged from pre-release backup.' >&2
    return 1
  fi

  docker exec -i "$app_container" node --import tsx --input-type=module - <<'NODE'
import crypto from 'node:crypto';
import pg from 'pg';
import {readV3StudentCourse, readV3StudentOverview, readV3Session} from './src/server/repositories/v3-sessions';

const {PGHOST, PGPORT, PGDATABASE, PGUSER, PGPASSWORD} = process.env;
const url = new URL('postgresql://localhost');
url.hostname = PGHOST || '';
url.port = PGPORT || '5432';
url.pathname = '/' + (PGDATABASE || '');
url.username = PGUSER || '';
url.password = PGPASSWORD || '';

const pool = new pg.Pool({connectionString: url.toString(), connectionTimeoutMillis: 10000});
const db = await pool.connect();
try {
  await db.query('BEGIN READ ONLY');
  const sessions = await db.query(
    "SELECT id, course_id, student_id, contract_version, encode(package_sha256, 'hex') AS sha FROM v3_sessions ORDER BY created_at, id"
  );
  const checkedPairs = new Set();
  for (const row of sessions.rows) {
    const pair = `${row.course_id}\0${row.student_id}`;
    if (!checkedPairs.has(pair)) {
      checkedPairs.add(pair);
      await readV3StudentCourse(db, row.student_id, row.course_id, row.student_id);
      await readV3StudentOverview(db, row.student_id, row.course_id, row.student_id);
    }
    if (row.contract_version === '1.0') {
      const archive = await readV3Session(db, row.student_id, row.course_id, row.student_id, row.id);
      const actualSha = crypto.createHash('sha256').update(archive).digest('hex');
      if (actualSha !== row.sha) throw new Error('Historical session ZIP SHA-256 mismatch');
    }
  }
  await db.query('ROLLBACK');
} finally {
  db.release();
  await pool.end();
}
NODE
}

restore_preopen_database() {
  [[ -n "$release_dump" && -f "$release_dump" && -f "$release_dump.sha256" && -f "$release_dump.invariants" ]] || { echo 'Missing verified release backup for database rollback.' >&2; return 1; }
  grep -q '^invariant_sentinel=ok$' "$release_dump.invariants" || { echo 'Release backup invariants file is incomplete.' >&2; return 1; }
  (cd "$(dirname "$release_dump")" && sha256sum -c "$(basename "$release_dump.sha256")" >/dev/null)

  local live_conns expected_data live_data
  live_conns=$(docker exec "$postgres_container" psql -X -q -v ON_ERROR_STOP=1 -U "$db_user" -d postgres -Atc \
    "SELECT count(*) FROM pg_stat_activity WHERE datname = '$db_name' AND pid <> pg_backend_pid() AND usename <> '$db_user';") || return 1
  [[ "$live_conns" == "0" ]] || { echo "Refusing database rollback while $live_conns client connections exist." >&2; return 1; }

  expected_data=$(data_only_invariants < "$release_dump.invariants")
  live_data=$(collect_invariants "$db_name" | data_only_invariants) || { echo 'Refusing database rollback: could not read live database invariants.' >&2; return 1; }
  if [[ -z "$expected_data" || "$expected_data" != "$live_data" ]]; then
    echo 'REFUSED (Case B): Live database data differs from pre-release snapshot; refusing destructive rollback.' >&2
    return 1
  fi

  local stamp rollback_db failed_db expected_inv restored_inv
  stamp=$(date -u +%Y%m%dT%H%M%SZ)_$$
  rollback_db="${db_name}_rb_${stamp}"
  failed_db="${db_name}_failed_${stamp}"

  docker exec "$postgres_container" createdb -U "$db_user" "$rollback_db"
  if ! docker exec -i "$postgres_container" pg_restore -U "$db_user" -d "$rollback_db" --no-owner --no-privileges --exit-on-error --single-transaction < "$release_dump"; then
    docker exec "$postgres_container" dropdb -U "$db_user" --if-exists "$rollback_db" >/dev/null 2>&1 || true
    echo 'Failed to restore release dump into temporary rollback database.' >&2
    return 1
  fi

  expected_inv=$(cat "$release_dump.invariants")
  restored_inv=$(collect_invariants "$rollback_db")
  if [[ "$expected_inv" != "$restored_inv" ]]; then
    docker exec "$postgres_container" dropdb -U "$db_user" --if-exists "$rollback_db" >/dev/null 2>&1 || true
    echo 'Restored rollback database failed invariant check.' >&2
    return 1
  fi

  docker exec "$postgres_container" psql -X -v ON_ERROR_STOP=1 -U "$db_user" -d postgres -Atc \
    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname IN ('$db_name', '$rollback_db') AND pid <> pg_backend_pid();" >/dev/null
  docker exec "$postgres_container" psql -X -v ON_ERROR_STOP=1 -U "$db_user" -d postgres -c \
    "ALTER DATABASE \"$db_name\" RENAME TO \"$failed_db\";" >/dev/null
  docker exec "$postgres_container" psql -X -v ON_ERROR_STOP=1 -U "$db_user" -d postgres -c \
    "ALTER DATABASE \"$rollback_db\" RENAME TO \"$db_name\";" >/dev/null
  echo "Database rolled back cleanly from $release_dump (failed DB preserved as $failed_db)." >&2
}

deploy_started=0
deploy_completed=0
in_rollback=0
timer_was_active=0
schema_touched=0
writes_opened=0
release_dump=""
current_stage="preflight"

rollback_case_a() {
  local failed_stage=$1
  echo "Initiating Case A pre-write rollback after failure in stage: $failed_stage" >&2
  enable_maintenance_shield >/dev/null 2>&1 || true
  drain_app_and_connections || { echo 'CRITICAL: Case A rollback failed to drain database connections.' >&2; return 1; }

  if (( schema_touched )); then
    restore_preopen_database || { echo 'CRITICAL: Case A rollback failed during database restoration.' >&2; return 1; }
  fi

  if [[ -n "$previous_release" ]]; then
    write_compose_override "$previous_release" || return 1
    if (( schema_touched )); then
      ROZEPHYR_RELEASE_IMAGE="$previous_image" docker compose -p "$project" --env-file "$env_file" -f "$previous_release/compose.vps.yaml" -f "$previous_release/.compose-cd.yaml" up --no-build --no-deps --force-recreate --exit-code-from migrate migrate || {
        echo 'CRITICAL: Case A rollback failed while re-applying previous runtime permissions.' >&2
        return 1
      }
    fi
    ROZEPHYR_RELEASE_IMAGE="$previous_image" docker compose -p "$project" --env-file "$env_file" -f "$previous_release/compose.vps.yaml" -f "$previous_release/.compose-cd.yaml" up -d --no-build --no-deps --wait --wait-timeout 120 app || {
      echo 'CRITICAL: Case A rollback failed to start previous app container.' >&2
      return 1
    }
    verify_app_internal || { echo 'CRITICAL: Case A rollback failed internal check on previous app.' >&2; return 1; }
    disable_maintenance_shield "$previous_release" "$previous_image" || {
      echo 'CRITICAL: Case A rollback failed external health check; re-enabling maintenance shield.' >&2
      enable_maintenance_shield >/dev/null 2>&1 || true
      return 1
    }
    ln -sfn "$previous_release" "$base/current" || return 1
    echo "Case A rollback completed: restored release $previous_revision." >&2
  fi

  if (( timer_was_active )); then
    systemctl start rozephyr-backup.timer || true
    timer_was_active=0
  fi
  return 0
}

on_exit() {
  local status=$?
  if (( status == 0 || ! deploy_started || deploy_completed || in_rollback )); then
    return
  fi
  in_rollback=1
  set +e

  # Step 1: Close external traffic BEFORE inspecting database state (eliminates post-proxy TOCTOU race window).
  if ! enable_maintenance_shield >/dev/null 2>&1; then
    docker stop --time 10 "$proxy_container" >/dev/null 2>&1 || true
  fi

  # Step 2: Stop app and terminate all non-admin DB sessions so zero transactions can commit after this point.
  if ! drain_app_and_connections; then
    echo "CRITICAL (Case B): Failed to drain database connections during stage '$current_stage'. Automatic database rollback refused (fail-closed) to prevent data loss." >&2
    exit "$status"
  fi

  # Step 3: On frozen DB, fail-closed if schema was touched or traffic was opened and data invariants cannot be proven identical.
  if (( schema_touched || writes_opened )); then
    local expected_data="" actual_data=""
    if [[ -n "$release_dump" && -f "$release_dump.invariants" ]] && grep -q '^invariant_sentinel=ok$' "$release_dump.invariants"; then
      expected_data=$(data_only_invariants < "$release_dump.invariants")
      if raw_live=$(collect_invariants "$db_name" 2>/dev/null); then
        actual_data=$(printf '%s\n' "$raw_live" | data_only_invariants)
      fi
    fi

    if [[ -z "$expected_data" || -z "$actual_data" || "$expected_data" != "$actual_data" ]]; then
      echo "CRITICAL (Case B): Post-backup database data changes detected (or invariant check unavailable) during stage '$current_stage'. Pre-release restore refused to protect user data. Maintenance freeze remains active." >&2
      ROZEPHYR_POSTGRES_CONTAINER="$postgres_container" ROZEPHYR_POSTGRES_DB="$db_name" ROZEPHYR_POSTGRES_USER="$db_user" ROZEPHYR_BACKUP_MODE=release ROZEPHYR_RELEASE_LABEL="caseb-incident-${revision:0:12}" "$backup_script" >&2 || true
      exit "$status"
    fi
  fi

  rollback_case_a "$current_stage"
  exit "$status"
}
trap on_exit EXIT

deploy_started=1

current_stage="maintenance-enable"
if command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet rozephyr-backup.timer 2>/dev/null; then
  systemctl stop rozephyr-backup.timer
  timer_was_active=1
fi
enable_maintenance_shield

current_stage="drain-connections"
drain_app_and_connections

current_stage="release-backup"
backup_label="${previous_revision:0:12}-to-${revision:0:12}"
backup_env=(
  "ROZEPHYR_POSTGRES_CONTAINER=$postgres_container"
  "ROZEPHYR_POSTGRES_DB=$db_name"
  "ROZEPHYR_POSTGRES_USER=$db_user"
  "ROZEPHYR_BACKUP_MODE=release"
  "ROZEPHYR_RELEASE_LABEL=$backup_label"
)
if [[ -n "${ROZEPHYR_RELEASE_BACKUP_DIR:-}" ]]; then
  backup_env+=("ROZEPHYR_RELEASE_BACKUP_DIR=$ROZEPHYR_RELEASE_BACKUP_DIR")
fi
if [[ -n "${ROZEPHYR_BACKUP_LOCK:-}" ]]; then
  backup_env+=("ROZEPHYR_BACKUP_LOCK=$ROZEPHYR_BACKUP_LOCK")
elif [[ -d /root/rozephyr-backups/daily ]]; then
  backup_env+=("ROZEPHYR_BACKUP_LOCK=/root/rozephyr-backups/daily/.backup.lock")
fi
if [[ -n "${ROZEPHYR_MINIMUM_FREE_KB:-}" ]]; then
  backup_env+=("ROZEPHYR_MINIMUM_FREE_KB=$ROZEPHYR_MINIMUM_FREE_KB")
fi

backup_output=$(env "${backup_env[@]}" "$backup_script")
printf '%s\n' "$backup_output"
release_dump=$(printf '%s\n' "$backup_output" | sed -n 's/^Release backup created and restored successfully: \(.*\) sha256=[0-9a-f]\{64\}$/\1/p' | tail -n 1)
[[ -n "$release_dump" && -f "$release_dump" && -f "$release_dump.sha256" && -f "$release_dump.invariants" ]] || { echo 'Release backup did not produce verified artifacts.' >&2; exit 1; }

current_stage="verify-no-writes-after-backup"
drain_app_and_connections
[[ "$(collect_invariants "$db_name")" == "$(cat "$release_dump.invariants")" ]] || { echo 'Database changed unexpectedly between release backup and migration.' >&2; exit 1; }

current_stage="migrate"
schema_touched=1
ROZEPHYR_RELEASE_IMAGE="$image" docker compose -p "$project" --env-file "$env_file" -f "$release/compose.vps.yaml" -f "$release/.compose-cd.yaml" up --no-build --no-deps --force-recreate --exit-code-from migrate migrate

current_stage="start-app"
ROZEPHYR_RELEASE_IMAGE="$image" docker compose -p "$project" --env-file "$env_file" -f "$release/compose.vps.yaml" -f "$release/.compose-cd.yaml" up -d --no-build --no-deps --wait --wait-timeout 120 app

current_stage="preopen-verify"
verify_preopen_state

current_stage="open-traffic-and-health"
writes_opened=1
disable_maintenance_shield "$release" "$image"
ln -sfn "$release" "$base/current"

if (( timer_was_active )); then
  systemctl start rozephyr-backup.timer || echo 'Warning: failed to restart rozephyr-backup.timer after successful deploy.' >&2
  timer_was_active=0
fi
deploy_completed=1
echo "Deployment successful: $revision (backup: $release_dump)"
