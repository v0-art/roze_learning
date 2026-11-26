import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';

test('deployment failure rehearsal proves automatic Case A rollback before writes and Case B data protection after writes',{timeout:45000},()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'roze-release-failure-'));
 try{
  const scenarios=['backup','migration','application','preopen','health_prewrite','case_b_postwrite','case_b_inplace_update','case_b_invariant_unavailable'] as const;
  for(const scenario of scenarios){
   const dir=path.join(root,scenario),bin=path.join(dir,'bin'),base=path.join(dir,'server'),source=path.join(dir,'source'),backupDir=path.join(dir,'relbackups'),stateDir=path.join(dir,'state'),log=path.join(dir,'calls');
   const prevRev='3'.repeat(40),rev='b'.repeat(40);
   fs.mkdirSync(bin,{recursive:true});fs.mkdirSync(path.join(base,'app'),{recursive:true});fs.mkdirSync(path.join(base,'ops'),{recursive:true});
   fs.mkdirSync(path.join(base,'releases',prevRev),{recursive:true});fs.mkdirSync(source);fs.mkdirSync(backupDir);fs.mkdirSync(stateDir);
   fs.writeFileSync(path.join(base,'app','.env.vps'),'SITE_ADDRESS=http://localhost\n');
   fs.writeFileSync(path.join(base,'releases',prevRev,'compose.vps.yaml'),'services: {}\n');
   fs.writeFileSync(path.join(base,'releases',prevRev,'Caddyfile'),'localhost\n');
   fs.symlinkSync(path.join(base,'releases',prevRev),path.join(base,'current'));
   fs.writeFileSync(path.join(source,'compose.vps.yaml'),'services: {}\n');
   fs.writeFileSync(path.join(source,'Caddyfile'),'localhost\n');

   const backupStub=path.join(base,'ops','rozephyr-backup.sh');
   fs.writeFileSync(backupStub,`#!/usr/bin/env bash
set -euo pipefail
printf 'backup label=%s\\n' "\${ROZEPHYR_RELEASE_LABEL:-}" >> "$TEST_LOG"
if [ "$TEST_CASE" = "backup" ]; then echo 'Simulated backup failure' >&2; exit 17; fi
out="$ROZEPHYR_RELEASE_BACKUP_DIR/release-20261126T100000Z-\${ROZEPHYR_RELEASE_LABEL}.dump"
printf 'synthetic-dump' > "$out"
sha=$(sha256sum "$out" | awk '{print $1}')
printf '%s  %s\\n' "$sha" "$(basename "$out")" > "$out.sha256"
if echo "\${ROZEPHYR_RELEASE_LABEL:-}" | grep -q '^caseb-incident'; then
  printf 'migrations=27:new\\nplatform_accounts=6:updated_row_hash\\ncourses=1:c\\nv3_sessions=3:s\\nv3_reports=1:pre\\ninvariant_sentinel=ok\\n' > "$out.invariants"
else
  printf 'migrations=24:old\\nplatform_accounts=6:orig_row_hash\\ncourses=1:c\\nv3_sessions=3:s\\nv3_reports=1:pre\\ninvariant_sentinel=ok\\n' > "$out.invariants"
fi
printf 'Release backup created and restored successfully: %s sha256=%s\\n' "$out" "$sha"
`,{mode:0o700});

   fs.writeFileSync(path.join(bin,'docker'),`#!/usr/bin/env bash
set -euo pipefail
printf 'docker %s\\n' "$*" >> "$TEST_LOG"
case "$1" in
  image) exit 0 ;;
  inspect)
    case "$3" in
      *Health.Status*) echo healthy ;;
      *Running*) echo true ;;
    esac ;;
  stop) exit 0 ;;
  compose)
    if echo "$*" | grep -q "${rev}"; then
      if echo "$*" | grep -q ' --exit-code-from migrate migrate'; then
        if [ "$TEST_CASE" = "migration" ]; then exit 23; fi
        touch "$STATE_DIR/migrated_28"
      elif echo "$*" | grep -q ' app$'; then
        if [ "$TEST_CASE" = "application" ]; then exit 24; fi
        touch "$STATE_DIR/new_app_started"
      elif echo "$*" | grep -q ' proxy$'; then
        if [ "$TEST_CASE" = "case_b_postwrite" ]; then
          touch "$STATE_DIR/postwrite_occurred"
        elif [ "$TEST_CASE" = "case_b_inplace_update" ]; then
          touch "$STATE_DIR/inplace_update_occurred"
        elif [ "$TEST_CASE" = "case_b_invariant_unavailable" ]; then
          touch "$STATE_DIR/invariant_broken"
        fi
      fi
    else
      if echo "$*" | grep -q ' app$'; then
        rm -f "$STATE_DIR/new_app_started"
        touch "$STATE_DIR/old_app_restored"
      fi
    fi ;;
  exec)
    shift
    if [ "$1" = "-i" ]; then shift; fi
    container="$1"; shift
    if [ "$container" = "rozephyr-proxy-1" ]; then
      if echo "$*" | grep -q 'cat > /tmp/Caddyfile.maintenance'; then
        cat >/dev/null
        echo 503 > "$STATE_DIR/http_mode"
      else
        if [ "$TEST_CASE" = "health_prewrite" ] && [ ! -f "$STATE_DIR/old_app_restored" ]; then
          echo 502 > "$STATE_DIR/http_mode"
        elif [ "$TEST_CASE" = "case_b_postwrite" ] || [ "$TEST_CASE" = "case_b_inplace_update" ] || [ "$TEST_CASE" = "case_b_invariant_unavailable" ]; then
          echo 502 > "$STATE_DIR/http_mode"
        else
          echo 200 > "$STATE_DIR/http_mode"
        fi
      fi
    elif [ "$container" = "rozephyr-postgres-1" ]; then
      cmd="$*"
      if echo "$cmd" | grep -q 'createdb\|dropdb'; then
        exit 0
      elif echo "$cmd" | grep -q 'pg_restore'; then
        cat >/dev/null
        rm -f "$STATE_DIR/migrated_28"
        touch "$STATE_DIR/db_restored_to_025"
        exit 0
      elif echo "$cmd" | grep -q 'ALTER DATABASE'; then
        touch "$STATE_DIR/db_renamed"
        exit 0
      elif echo "$cmd" | grep -q "pg_stat_activity WHERE datname"; then
        echo 0
      elif echo "$cmd" | grep -q "026_v3_homework_submissions.sql"; then
        echo 3
      else
        cat >/dev/null || true
        if [ -f "$STATE_DIR/invariant_broken" ]; then
          exit 19
        elif [ -f "$STATE_DIR/postwrite_occurred" ]; then
          printf 'migrations=27:new\\nplatform_accounts=6:orig_row_hash\\ncourses=1:c\\nv3_sessions=3:s\\nv3_reports=2:postwrite\\ninvariant_sentinel=ok\\n'
        elif [ -f "$STATE_DIR/inplace_update_occurred" ]; then
          # Row counts identical (6, 1, 3, 1), only existing row content hash changed!
          printf 'migrations=27:new\\nplatform_accounts=6:updated_row_hash\\ncourses=1:c\\nv3_sessions=3:s\\nv3_reports=1:pre\\ninvariant_sentinel=ok\\n'
        elif [ -f "$STATE_DIR/migrated_28" ]; then
          printf 'migrations=27:new\\nplatform_accounts=6:orig_row_hash\\ncourses=1:c\\nv3_sessions=3:s\\nv3_reports=1:pre\\ninvariant_sentinel=ok\\n'
        else
          printf 'migrations=24:old\\nplatform_accounts=6:orig_row_hash\\ncourses=1:c\\nv3_sessions=3:s\\nv3_reports=1:pre\\ninvariant_sentinel=ok\\n'
        fi
      fi
    elif [ "$container" = "rozephyr-app-1" ]; then
      cat >/dev/null || true
      if [ "$TEST_CASE" = "preopen" ] && [ -f "$STATE_DIR/new_app_started" ]; then
        exit 25
      fi
    fi ;;
esac
`,{mode:0o700});

   fs.writeFileSync(path.join(bin,'systemctl'),`#!/usr/bin/env bash\nprintf 'systemctl %s\\n' "$*" >> "$TEST_LOG"\nexit 0\n`,{mode:0o700});
   fs.writeFileSync(path.join(bin,'curl'),`#!/usr/bin/env bash
printf 'curl %s\\n' "$*" >> "$TEST_LOG"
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
    TEST_LOG:log,
    STATE_DIR:stateDir,
    TEST_CASE:scenario,
    ROZEPHYR_BASE_OVERRIDE:base,
    ROZEPHYR_RELEASE_BACKUP_DIR:backupDir,
    ROZEPHYR_DEPLOY_MIN_FREE_KB:'0',
    ROZEPHYR_MIN_AVAIL_RAM_KB:'0',
    SSH_ORIGINAL_COMMAND:`deploy ${rev}`
   };
   const archive=spawnSync('tar',['-czf','-','-C',source,'.']);
   assert.equal(archive.status,0);
   const result=spawnSync('bash',['ops/deploy/receive.sh'],{env,input:archive.stdout,timeout:20000,encoding:'utf8'});
   assert.notEqual(result.status,0,`Expected non-zero exit for ${scenario}`);
   assert.equal(fs.readlinkSync(path.join(base,'current')),path.join(base,'releases',prevRev));

   const calls=fs.readFileSync(log,'utf8');
   if(scenario.startsWith('case_b_')){
    assert.match(result.stderr,/CRITICAL \(Case B\): Post-backup database data changes detected \(or invariant check unavailable\)/);
    assert.equal(fs.existsSync(path.join(stateDir,'db_renamed')),false,`Case B (${scenario}) must NEVER overwrite DB with pre-release dump`);
    assert.equal(fs.readFileSync(path.join(stateDir,'http_mode'),'utf8').trim(),'503',`Case B (${scenario}) must keep 503 maintenance active`);
    // Prove TOCTOU ordering: proxy 503 + docker stop app ran BEFORE final invariant inspection in on_exit
    const lastStopIdx=calls.lastIndexOf('docker stop --time 30 rozephyr-app-1');
    const caseBBackupIdx=calls.indexOf('backup label=caseb-incident-');
    assert.ok(lastStopIdx>0 && caseBBackupIdx>lastStopIdx,'Traffic shield and app stop must precede Case B decision and snapshot');
   }else{
    assert.match(result.stderr,/Case A rollback completed/);
    assert.equal(fs.existsSync(path.join(stateDir,'old_app_restored')),true,`Old app must be restored for ${scenario}`);
    assert.equal(fs.readFileSync(path.join(stateDir,'http_mode'),'utf8').trim(),'200',`Service must return 200 after rollback for ${scenario}`);
    if(scenario==='backup'){
     assert.equal(fs.existsSync(path.join(stateDir,'db_renamed')),false,'Backup failure before migration does not touch DB');
    }else{
     assert.equal(fs.existsSync(path.join(stateDir,'db_renamed')),true,`DB must be swapped cleanly from verified dump for ${scenario}`);
    }
   }
  }
 }finally{fs.rmSync(root,{recursive:true,force:true})}
});
