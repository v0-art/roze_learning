import {test} from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {gzipSync} from 'node:zlib';

test('CD loads the prepared image and deploys safely under maintenance shield without building on the server',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'rozephyr-deploy-test-'));
 try{
  const bin=path.join(root,'bin'),base=path.join(root,'server'),source=path.join(root,'source'),backupDir=path.join(root,'relbackups'),stateDir=path.join(root,'state'),log=path.join(root,'calls');
  const prevRev='3'.repeat(40),rev='a'.repeat(40);
  fs.mkdirSync(bin);fs.mkdirSync(path.join(base,'app'),{recursive:true});fs.mkdirSync(path.join(base,'ops'),{recursive:true});
  fs.mkdirSync(path.join(base,'releases',prevRev),{recursive:true});fs.mkdirSync(source);fs.mkdirSync(backupDir);fs.mkdirSync(stateDir);
  fs.writeFileSync(path.join(base,'app','.env.vps'),'SITE_ADDRESS=http://localhost\n');
  fs.writeFileSync(path.join(base,'releases',prevRev,'compose.vps.yaml'),'services: {}\n');
  fs.writeFileSync(path.join(base,'releases',prevRev,'Caddyfile'),'localhost\n');
  fs.symlinkSync(path.join(base,'releases',prevRev),path.join(base,'current'));
  fs.writeFileSync(path.join(source,'compose.vps.yaml'),'services: {}\n');
  fs.writeFileSync(path.join(source,'Caddyfile'),'localhost\n');
  fs.writeFileSync(path.join(stateDir,`img_${prevRev}`),'1');

  const receiver=fs.readFileSync('ops/deploy/receive.sh','utf8');
  assert.equal((receiver.match(/base=\/opt\/rozephyr/g)||[]).length,1);

  const backupStub=path.join(base,'ops','rozephyr-backup.sh');
  fs.writeFileSync(backupStub,`#!/usr/bin/env bash
set -euo pipefail
printf 'backup %s mode=%s label=%s\\n' "$*" "\${ROZEPHYR_BACKUP_MODE:-}" "\${ROZEPHYR_RELEASE_LABEL:-}" >> "$TEST_CALLS"
out="$ROZEPHYR_RELEASE_BACKUP_DIR/release-20261126T100000Z-\${ROZEPHYR_RELEASE_LABEL}.dump"
payload="verified-dump-content"
printf '%s' "$payload" > "$out"
sha=$(sha256sum "$out" | awk '{print $1}')
printf '%s  %s\\n' "$sha" "$(basename "$out")" > "$out.sha256"
printf 'migrations=24:old\\naccounts=6\\ncourses=1\\nv3_sessions=3:sesshash\\nv3_reports=1:rephash\\nv3_homework_submissions=0\\nv3_homework_reviews=0\\n' > "$out.invariants"
printf 'Release backup created and restored successfully: %s sha256=%s\\n' "$out" "$sha"
`,{mode:0o700});

  fs.writeFileSync(path.join(bin,'docker'),`#!/usr/bin/env bash
set -euo pipefail
printf 'docker %s\\n' "$*" >> "$TEST_CALLS"
case "$1" in
  load)
    cat >/dev/null
    touch "$STATE_DIR/img_${rev}" ;;
  image)
    if [ "$2" = "inspect" ]; then
      img="\${3#rozephyr-cd:}"
      test -f "$STATE_DIR/img_\$img"
    fi ;;
  inspect)
    fmt="$3"; target="$4"
    case "$fmt" in
      *Health.Status*) echo healthy ;;
      *Running*) echo true ;;
    esac ;;
  stop) exit 0 ;;
  compose)
    if echo "$*" | grep -q ' --exit-code-from migrate migrate'; then
      touch "$STATE_DIR/migrated"
    fi ;;
  exec)
    shift
    if [ "$1" = "-i" ]; then shift; fi
    container="$1"; shift
    if [ "$container" = "rozephyr-proxy-1" ]; then
      cmd_str="$*"
      if echo "$cmd_str" | grep -q 'cat > /tmp/Caddyfile.maintenance'; then
        cat >/dev/null
        echo 503 > "$STATE_DIR/http_mode"
      else
        echo 200 > "$STATE_DIR/http_mode"
      fi
    elif [ "$container" = "rozephyr-postgres-1" ]; then
      if echo "$*" | grep -q "pg_stat_activity WHERE datname"; then
        echo 0
      elif echo "$*" | grep -q "026_v3_homework_submissions.sql"; then
        echo 3
      elif echo "$*" | grep -q "to_regclass"; then
        if [ -f "$STATE_DIR/migrated" ]; then echo t; else echo f; fi
      elif echo "$*" | grep -q "v3_homework_submissions"; then
        echo 0
      elif echo "$*" | grep -q "v3_homework_reviews"; then
        echo 0
      else
        cat >/dev/null || true
        if [ -f "$STATE_DIR/migrated" ]; then
          printf 'migrations=27:new\\naccounts=6\\ncourses=1\\nv3_sessions=3:sesshash\\nv3_reports=1:rephash\\n'
        else
          printf 'migrations=24:old\\naccounts=6\\ncourses=1\\nv3_sessions=3:sesshash\\nv3_reports=1:rephash\\n'
        fi
      fi
    elif [ "$container" = "rozephyr-app-1" ]; then
      cat >/dev/null || true
    fi ;;
esac
`,{mode:0o700});

  fs.writeFileSync(path.join(bin,'systemctl'),`#!/usr/bin/env bash
printf 'systemctl %s\\n' "$*" >> "$TEST_CALLS"
exit 0
`,{mode:0o700});

  fs.writeFileSync(path.join(bin,'curl'),`#!/usr/bin/env bash
printf 'curl %s\\n' "$*" >> "$TEST_CALLS"
mode=$(cat "$STATE_DIR/http_mode" 2>/dev/null || echo 200)
if echo "$*" | grep -q '%{http_code}'; then
  printf '%s' "$mode"
  exit 0
fi
if [ "$mode" != "200" ]; then exit 22; fi
printf '{"status":"ok","storage":"relational"}'
`,{mode:0o700});

  const env={
   ...process.env,
   PATH:`${bin}:${process.env.PATH}`,
   TEST_CALLS:log,
   STATE_DIR:stateDir,
   ROZEPHYR_BASE_OVERRIDE:base,
   ROZEPHYR_RELEASE_BACKUP_DIR:backupDir,
   ROZEPHYR_DEPLOY_MIN_FREE_KB:'0',
   ROZEPHYR_MIN_AVAIL_RAM_KB:'0'
  };

  const forbidden=spawnSync('bash',['ops/deploy/receive.sh'],{env:{...env,SSH_ORIGINAL_COMMAND:'uname -a'},encoding:'utf8'});
  assert.notEqual(forbidden.status,0);
  assert.equal(fs.existsSync(log),false);

  const load=spawnSync('bash',['ops/deploy/receive.sh'],{env:{...env,SSH_ORIGINAL_COMMAND:`load ${rev}`},input:gzipSync(Buffer.from('synthetic image')),encoding:'utf8'});
  assert.equal(load.status,0,load.stderr);

  const bundle=spawnSync('tar',['-czf','-','-C',source,'.']);
  assert.equal(bundle.status,0);

  const deploy=spawnSync('bash',['ops/deploy/receive.sh'],{env:{...env,SSH_ORIGINAL_COMMAND:`deploy ${rev}`},input:bundle.stdout,encoding:'utf8'});
  assert.equal(deploy.status,0,deploy.stderr);

  const calls=fs.readFileSync(log,'utf8');
  assert.match(calls,/systemctl stop rozephyr-backup\.timer/);
  assert.match(calls,/docker stop --time 30 rozephyr-app-1/);
  assert.match(calls,/backup .* mode=release/);
  assert.match(calls,/docker compose .* up --no-build --no-deps --force-recreate --exit-code-from migrate migrate/);
  assert.match(calls,/docker compose .* up -d --no-build --no-deps --wait --wait-timeout 120 app/);
  assert.match(calls,/docker compose .* up -d --no-build --wait --wait-timeout 60 proxy/);
  assert.doesNotMatch(calls,/docker compose .* build(?: |$)/m);
  assert.match(calls,/systemctl start rozephyr-backup\.timer/);
  assert.equal(fs.readlinkSync(path.join(base,'current')),path.join(base,'releases',rev));
  assert.match(fs.readFileSync(path.join(base,'releases',rev,'.compose-cd.yaml'),'utf8'),/ROZEPHYR_RELEASE_IMAGE/);
 }finally{fs.rmSync(root,{recursive:true,force:true})}
});
