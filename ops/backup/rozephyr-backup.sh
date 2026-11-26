#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

# Run as root on the VPS. Never point restoration at the application database.
container=${ROZEPHYR_POSTGRES_CONTAINER:-rozephyr-postgres-1}
db_name=${ROZEPHYR_POSTGRES_DB:-rozephyr}
db_user=${ROZEPHYR_POSTGRES_USER:-roze_admin}
mode=${ROZEPHYR_BACKUP_MODE:-daily}

[[ "$mode" =~ ^(daily|release)$ ]] || { echo "Invalid backup mode: $mode" >&2; exit 1; }
[[ "$db_name" =~ ^[a-zA-Z0-9_]{1,63}$ ]] || { echo 'Invalid database name.' >&2; exit 1; }
[[ "$db_user" =~ ^[a-zA-Z0-9_]{1,63}$ ]] || { echo 'Invalid database user.' >&2; exit 1; }

if [[ "$mode" == release ]]; then
  backup_dir=${ROZEPHYR_RELEASE_BACKUP_DIR:-${ROZEPHYR_BACKUP_DIR:-/root/rozephyr-backups/releases}}
  minimum_free_kb=${ROZEPHYR_MINIMUM_FREE_KB:-2097152}
  label=${ROZEPHYR_RELEASE_LABEL:-manual}
  [[ "$label" =~ ^[A-Za-z0-9._-]{1,80}$ ]] || { echo 'Invalid release backup label.' >&2; exit 1; }
else
  backup_dir=${ROZEPHYR_BACKUP_DIR:-/root/rozephyr-backups/daily}
  minimum_free_kb=${ROZEPHYR_MINIMUM_FREE_KB:-1048576}
  label=""
fi

install -d -m 700 "$backup_dir"
lock_file=${ROZEPHYR_BACKUP_LOCK:-$backup_dir/.backup.lock}
install -d -m 700 "$(dirname "$lock_file")"
exec 9>"$lock_file"
flock -n 9 || { echo 'Another backup is running.' >&2; exit 1; }

free_kb=$(df -Pk "$backup_dir" | awk 'NR==2 {print $4}')
[[ "$free_kb" =~ ^[0-9]+$ ]] && (( free_kb >= minimum_free_kb )) || { echo 'Insufficient free disk space for backup.' >&2; exit 1; }
[[ $(docker inspect -f '{{.State.Health.Status}}' "$container") == healthy ]] || { echo 'PostgreSQL container is not healthy.' >&2; exit 1; }

collect_invariants() {
  local target_db=$1
  local base_metrics has_v3_sub has_v3_rev sub_cnt rev_cnt
  base_metrics=$(docker exec -i "$container" psql -X -v ON_ERROR_STOP=1 -U "$db_user" -d "$target_db" -At <<'SQL'
SET default_transaction_read_only = on;
SELECT 'migrations=' || count(*) || ':' || COALESCE(md5(string_agg(name || '=' || checksum, ',' ORDER BY name)), 'empty') FROM relational_schema_migrations;
SELECT 'accounts=' || count(*) FROM platform_accounts;
SELECT 'courses=' || count(*) FROM courses;
SELECT 'v3_entities=' || count(*) FROM v3_content_entities;
SELECT 'v3_revisions=' || count(*) FROM v3_content_revisions;
SELECT 'v3_sessions=' || count(*) || ':' || COALESCE(md5(string_agg(id || '=' || encode(package_sha256, 'hex'), ',' ORDER BY id)), 'empty') FROM v3_sessions;
SELECT 'v3_reports=' || count(*) || ':' || COALESCE(md5(string_agg(session_id || '=' || encode(report_sha256, 'hex'), ',' ORDER BY session_id)), 'empty') FROM v3_reports;
SELECT 'v3_homework=' || count(*) FROM v3_homework;
SELECT 'v3_gaps=' || count(*) FROM v3_knowledge_gaps;
SELECT 'v3_rechecks=' || count(*) FROM v3_rechecks;
SELECT 'lesson_attempts=' || count(*) FROM lesson_attempts;
SELECT 'homework_submissions=' || count(*) FROM homework_submissions;
SQL
  )
  has_v3_sub=$(docker exec "$container" psql -X -v ON_ERROR_STOP=1 -U "$db_user" -d "$target_db" -Atc "SELECT to_regclass('public.v3_homework_submissions') IS NOT NULL;")
  if [[ "$has_v3_sub" == "t" ]]; then
    sub_cnt=$(docker exec "$container" psql -X -v ON_ERROR_STOP=1 -U "$db_user" -d "$target_db" -Atc "SET default_transaction_read_only = on; SELECT count(*) FROM v3_homework_submissions;" | tail -n 1)
  else
    sub_cnt=0
  fi
  has_v3_rev=$(docker exec "$container" psql -X -v ON_ERROR_STOP=1 -U "$db_user" -d "$target_db" -Atc "SELECT to_regclass('public.v3_homework_reviews') IS NOT NULL;")
  if [[ "$has_v3_rev" == "t" ]]; then
    rev_cnt=$(docker exec "$container" psql -X -v ON_ERROR_STOP=1 -U "$db_user" -d "$target_db" -Atc "SET default_transaction_read_only = on; SELECT count(*) FROM v3_homework_reviews;" | tail -n 1)
  else
    rev_cnt=0
  fi
  printf '%s\nv3_homework_submissions=%s\nv3_homework_reviews=%s\n' "$base_metrics" "$sub_cnt" "$rev_cnt" | grep -v '^SET$'
}

stamp=$(date -u +%Y%m%dT%H%M%SZ)
if [[ "$mode" == release ]]; then
  archive="$backup_dir/release-$stamp-$label.dump"
  temporary="$backup_dir/.release-$stamp-$label-$$.tmp"
else
  archive="$backup_dir/daily-$stamp.dump"
  temporary="$backup_dir/.daily-$stamp-$$.tmp"
fi
verify_db="rozephyr_verify_$(openssl rand -hex 8)"
created=0
cleanup(){
  rm -f -- "$temporary" "$temporary.sha256" "$temporary.invariants"
  if (( created )); then
    docker exec "$container" dropdb -U "$db_user" --if-exists "$verify_db" >/dev/null || echo "Could not remove temporary verification database $verify_db" >&2
  fi
}
trap cleanup EXIT

source_invariants=""
if [[ "$mode" == release ]]; then
  source_invariants=$(collect_invariants "$db_name")
fi

docker exec "$container" pg_dump -U "$db_user" -d "$db_name" -Fc --no-owner --no-privileges > "$temporary"
[[ -s "$temporary" ]] || { echo 'Backup is empty.' >&2; exit 1; }

if [[ "$mode" == release ]]; then
  dump_sha256=$(sha256sum "$temporary" | awk '{print $1}')
  [[ "$dump_sha256" =~ ^[0-9a-f]{64}$ ]] || { echo 'Failed to compute backup SHA-256.' >&2; exit 1; }
  docker exec -i "$container" pg_restore -l < "$temporary" >/dev/null
fi

docker exec "$container" createdb -U "$db_user" "$verify_db"
created=1
docker exec -i "$container" pg_restore -U "$db_user" -d "$verify_db" --no-owner --no-privileges --exit-on-error --single-transaction < "$temporary"

if [[ "$mode" == release ]]; then
  verify_invariants=$(collect_invariants "$verify_db")
  if [[ "$source_invariants" != "$verify_invariants" ]]; then
    echo 'Restored release backup invariants do not match source database.' >&2
    exit 1
  fi
else
  docker exec "$container" psql -X -v ON_ERROR_STOP=1 -U "$db_user" -d "$verify_db" -Atc 'SELECT count(*) FROM relational_schema_migrations; SELECT count(*) FROM platform_accounts; SELECT count(*) FROM courses;' >/dev/null
fi

docker exec "$container" dropdb -U "$db_user" "$verify_db"
created=0

if [[ "$mode" == release ]]; then
  printf '%s  %s\n' "$dump_sha256" "$(basename "$archive")" > "$temporary.sha256"
  printf '%s\n' "$source_invariants" > "$temporary.invariants"
  mv -n -- "$temporary" "$archive"
  mv -n -- "$temporary.sha256" "$archive.sha256"
  mv -n -- "$temporary.invariants" "$archive.invariants"
  [[ -f "$archive" && -f "$archive.sha256" && -f "$archive.invariants" && ! -e "$temporary" ]] || { echo 'Could not safely save release backup artifacts.' >&2; exit 1; }
  (cd "$backup_dir" && sha256sum -c "$(basename "$archive.sha256")" >/dev/null)
  printf 'Release backup created and restored successfully: %s sha256=%s\n' "$archive" "$dump_sha256"
else
  mv -n -- "$temporary" "$archive"
  [[ -f "$archive" && ! -e "$temporary" ]] || { echo 'Could not safely save backup.' >&2; exit 1; }
  find "$backup_dir" -maxdepth 1 -type f -name 'daily-????????T??????Z.dump' -mtime +13 -delete
  printf 'Backup created and restored successfully: %s\n' "$archive"
fi
