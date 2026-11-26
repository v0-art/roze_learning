#!/usr/bin/env bash
# Operator maintenance & Case B post-write incident response utility (run as root on VPS).
set -Eeuo pipefail
umask 077

action=${1:-}
[[ "$action" =~ ^(status|freeze|unfreeze|restore-preopen)$ ]] || {
  echo "Usage: $0 {status|freeze [label]|unfreeze|restore-preopen <release_dump_path>}" >&2
  exit 1
}

base=${ROZEPHYR_BASE_OVERRIDE:-/opt/rozephyr}
env_file=${ROZEPHYR_ENV_FILE:-$base/app/.env.vps}
project=${ROZEPHYR_COMPOSE_PROJECT:-rozephyr}
postgres_container=${ROZEPHYR_POSTGRES_CONTAINER:-${project}-postgres-1}
app_container=${ROZEPHYR_APP_CONTAINER:-${project}-app-1}
proxy_container=${ROZEPHYR_PROXY_CONTAINER:-${project}-proxy-1}
db_name=${ROZEPHYR_POSTGRES_DB:-rozephyr}
db_user=${ROZEPHYR_POSTGRES_USER:-roze_admin}
health_url=${ROZEPHYR_HEALTH_URL:-https://rozephyr.com/api/health}
backup_script=${ROZEPHYR_BACKUP_SCRIPT:-$base/ops/rozephyr-backup.sh}
incident_root=${ROZEPHYR_INCIDENT_DIR:-/root/rozephyr-backups/incidents}
timer_marker="$base/.timer-paused-by-maintenance"

[[ "$db_name" =~ ^[a-zA-Z0-9_]{1,63}$ ]] || { echo 'Invalid database name.' >&2; exit 1; }
[[ "$db_user" =~ ^[a-zA-Z0-9_]{1,63}$ ]] || { echo 'Invalid database user.' >&2; exit 1; }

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

enable_shield() {
  docker exec -i "$proxy_container" sh -c 'cat > /tmp/Caddyfile.maintenance && caddy reload --config /tmp/Caddyfile.maintenance --adapter caddyfile' <<'CADDY'
{$SITE_ADDRESS} {
    header Cache-Control "no-store"
    header Retry-After "120"
    header Content-Type "application/json; charset=utf-8"
    respond "{\"status\":\"maintenance\",\"error\":\"Проводится техническое обслуживание платформы. Запись временно приостановлена.\"}" 503 {
        close
    }
}
CADDY
  local attempt code=""
  for attempt in 1 2 3 4 5 6; do
    code=$(curl --silent --output /dev/null --write-out '%{http_code}' --max-time 10 "$health_url" || true)
    [[ "$code" == "503" ]] && return 0
    sleep 0.3
  done
  echo "Failed to confirm HTTP 503 on $health_url (got ${code:-none})." >&2
  return 1
}

drain_connections() {
  docker stop --time 30 "$app_container" >/dev/null 2>&1 || true
  docker exec "$postgres_container" psql -X -v ON_ERROR_STOP=1 -U "$db_user" -d postgres -Atc \
    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '$db_name' AND pid <> pg_backend_pid() AND usename <> '$db_user';" >/dev/null
  local remaining
  remaining=$(docker exec "$postgres_container" psql -X -v ON_ERROR_STOP=1 -U "$db_user" -d postgres -Atc \
    "SELECT count(*) FROM pg_stat_activity WHERE datname = '$db_name' AND pid <> pg_backend_pid() AND usename <> '$db_user';")
  [[ "$remaining" == "0" ]] || { echo "Active database connections remain ($remaining)." >&2; return 1; }
}

if [[ "$action" == status ]]; then
  current_target=$(readlink -f "$base/current" 2>/dev/null || echo 'none')
  http_code=$(curl --silent --output /dev/null --write-out '%{http_code}' --max-time 10 "$health_url" || echo 'unreachable')
  mig_count=$(docker exec "$postgres_container" psql -X -v ON_ERROR_STOP=1 -U "$db_user" -d "$db_name" -Atc "SET default_transaction_read_only = on; SELECT count(*) FROM relational_schema_migrations;" 2>/dev/null | tail -n 1 || echo 'unknown')
  conn_count=$(docker exec "$postgres_container" psql -X -v ON_ERROR_STOP=1 -U "$db_user" -d postgres -Atc "SELECT count(*) FROM pg_stat_activity WHERE datname = '$db_name' AND pid <> pg_backend_pid();" 2>/dev/null || echo 'unknown')
  printf 'current=%s\nhealth_http=%s\nmigrations=%s\ndb_connections=%s\n' "$current_target" "$http_code" "$mig_count" "$conn_count"
  exit 0
fi

exec 9>"$base/deploy.lock"
flock -n 9 || { echo 'Another deployment or maintenance operation is running.' >&2; exit 1; }

if [[ "$action" == freeze ]]; then
  label=${2:-incident}
  [[ "$label" =~ ^[A-Za-z0-9._-]{1,60}$ ]] || { echo 'Invalid freeze label.' >&2; exit 1; }
  if command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet rozephyr-backup.timer 2>/dev/null; then
    systemctl stop rozephyr-backup.timer
    touch "$timer_marker"
  fi
  enable_shield
  drain_connections

  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  incident_dir="$incident_root/incident-$stamp-$label"
  install -d -m 700 "$incident_dir"
  for cname in "$app_container" "$proxy_container" "$postgres_container" "${project}-migrate-1"; do
    docker logs --tail 500 "$cname" > "$incident_dir/${cname}.log" 2>&1 || true
  done

  backup_env=(
    "ROZEPHYR_POSTGRES_CONTAINER=$postgres_container"
    "ROZEPHYR_POSTGRES_DB=$db_name"
    "ROZEPHYR_POSTGRES_USER=$db_user"
    "ROZEPHYR_BACKUP_MODE=release"
    "ROZEPHYR_RELEASE_LABEL=freeze-$label"
  )
  [[ -z "${ROZEPHYR_RELEASE_BACKUP_DIR:-}" ]] || backup_env+=("ROZEPHYR_RELEASE_BACKUP_DIR=$ROZEPHYR_RELEASE_BACKUP_DIR")
  [[ -z "${ROZEPHYR_MINIMUM_FREE_KB:-}" ]] || backup_env+=("ROZEPHYR_MINIMUM_FREE_KB=$ROZEPHYR_MINIMUM_FREE_KB")
  backup_out=$(env "${backup_env[@]}" "$backup_script")
  printf '%s\n' "$backup_out" | tee "$incident_dir/backup.txt"
  printf 'Write-freeze active. Logs saved to %s\n' "$incident_dir"
  exit 0
fi

if [[ "$action" == unfreeze ]]; then
  current_release=$(readlink -f "$base/current")
  current_rev=$(basename "$current_release")
  current_img="rozephyr-cd:$current_rev"
  db_migs=$(docker exec "$postgres_container" psql -X -q -v ON_ERROR_STOP=1 -U "$db_user" -d "$db_name" -Atc "SET default_transaction_read_only = on; SELECT count(*) FROM relational_schema_migrations;")
  img_migs=$(docker run --rm --entrypoint sh "$current_img" -c 'ls -1 /app/db/[0-9][0-9][0-9]_*.sql | grep -v "/001_initial\.sql$" | wc -l' | tr -d '[:space:]')
  if [[ "$db_migs" =~ ^[0-9]+$ && "$img_migs" =~ ^[0-9]+$ ]] && (( db_migs > img_migs )); then
    echo "REFUSED: Database has $db_migs applied migrations, whereas current release $current_rev supports only $img_migs. Deploy a verified fix-forward release instead of unfreezing an older image." >&2
    exit 2
  fi
  ROZEPHYR_RELEASE_IMAGE="$current_img" docker compose -p "$project" --env-file "$env_file" -f "$current_release/compose.vps.yaml" -f "$current_release/.compose-cd.yaml" up -d --no-build --no-deps --wait --wait-timeout 120 app
  ROZEPHYR_RELEASE_IMAGE="$current_img" docker compose -p "$project" --env-file "$env_file" -f "$current_release/compose.vps.yaml" -f "$current_release/.compose-cd.yaml" up -d --no-build --wait --wait-timeout 60 proxy
  docker exec "$proxy_container" sh -c 'rm -f /tmp/Caddyfile.maintenance && caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile'
  body=$(curl --fail --silent --show-error --max-time 15 "$health_url")
  [[ "$body" == *'"status":"ok"'* && "$body" == *'"storage":"relational"'* ]] || { echo 'Health check failed after unfreeze.' >&2; exit 1; }
  if [[ -f "$timer_marker" ]]; then
    command -v systemctl >/dev/null 2>&1 && systemctl start rozephyr-backup.timer || true
    rm -f -- "$timer_marker"
  fi
  echo "Maintenance lifted; active release: $current_rev"
  exit 0
fi

if [[ "$action" == restore-preopen ]]; then
  dump_path=${2:-}
  [[ -n "$dump_path" && -f "$dump_path" && -f "$dump_path.sha256" && -f "$dump_path.invariants" ]] || { echo 'Specify a verified release dump with .sha256 and .invariants.' >&2; exit 1; }
  grep -q '^invariant_sentinel=ok$' "$dump_path.invariants" || { echo 'Release dump invariants file is incomplete.' >&2; exit 1; }
  (cd "$(dirname "$dump_path")" && sha256sum -c "$(basename "$dump_path.sha256")" >/dev/null)

  if ! enable_shield >/dev/null 2>&1; then
    docker stop --time 10 "$proxy_container" >/dev/null 2>&1 || true
  fi
  drain_connections

  expected_data=$(grep -v '^migrations=' "$dump_path.invariants")
  raw_live=$(collect_invariants "$db_name") || { echo 'REFUSED (Case B): Could not read live database invariants; refusing destructive restore.' >&2; exit 2; }
  actual_data=$(printf '%s\n' "$raw_live" | grep -v '^migrations=')
  if [[ -z "$expected_data" || -z "$actual_data" || "$expected_data" != "$actual_data" ]]; then
    echo 'REFUSED (Case B): Database contains post-backup changes. Overwriting with a pre-release dump is forbidden; run freeze and follow fix-forward.' >&2
    exit 2
  fi

  stamp=$(date -u +%Y%m%dT%H%M%SZ)_$$
  rollback_db="${db_name}_rb_${stamp}"
  failed_db="${db_name}_failed_${stamp}"
  docker exec "$postgres_container" createdb -U "$db_user" "$rollback_db"
  docker exec -i "$postgres_container" pg_restore -U "$db_user" -d "$rollback_db" --no-owner --no-privileges --exit-on-error --single-transaction < "$dump_path"
  [[ "$(collect_invariants "$rollback_db")" == "$(cat "$dump_path.invariants")" ]] || {
    docker exec "$postgres_container" dropdb -U "$db_user" --if-exists "$rollback_db" >/dev/null 2>&1 || true
    echo 'Restored database invariants mismatch.' >&2
    exit 1
  }
  docker exec "$postgres_container" psql -X -v ON_ERROR_STOP=1 -U "$db_user" -d postgres -Atc \
    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname IN ('$db_name', '$rollback_db') AND pid <> pg_backend_pid();" >/dev/null
  docker exec "$postgres_container" psql -X -v ON_ERROR_STOP=1 -U "$db_user" -d postgres -c "ALTER DATABASE \"$db_name\" RENAME TO \"$failed_db\";" >/dev/null
  docker exec "$postgres_container" psql -X -v ON_ERROR_STOP=1 -U "$db_user" -d postgres -c "ALTER DATABASE \"$rollback_db\" RENAME TO \"$db_name\";" >/dev/null

  prev_release=$(readlink -f "$base/current")
  prev_rev=$(basename "$prev_release")
  prev_img="rozephyr-cd:$prev_rev"
  ROZEPHYR_RELEASE_IMAGE="$prev_img" docker compose -p "$project" --env-file "$env_file" -f "$prev_release/compose.vps.yaml" -f "$prev_release/.compose-cd.yaml" up --no-build --no-deps --force-recreate --exit-code-from migrate migrate
  ROZEPHYR_RELEASE_IMAGE="$prev_img" docker compose -p "$project" --env-file "$env_file" -f "$prev_release/compose.vps.yaml" -f "$prev_release/.compose-cd.yaml" up -d --no-build --no-deps --wait --wait-timeout 120 app
  ROZEPHYR_RELEASE_IMAGE="$prev_img" docker compose -p "$project" --env-file "$env_file" -f "$prev_release/compose.vps.yaml" -f "$prev_release/.compose-cd.yaml" up -d --no-build --wait --wait-timeout 60 proxy
  docker exec "$proxy_container" sh -c 'rm -f /tmp/Caddyfile.maintenance && caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile'
  body=$(curl --fail --silent --show-error --max-time 15 "$health_url")
  [[ "$body" == *'"status":"ok"'* && "$body" == *'"storage":"relational"'* ]] || { echo 'Health check failed after pre-open restore.' >&2; exit 1; }
  echo "Pre-open restore completed: release $prev_rev active (previous DB preserved as $failed_db)."
fi
