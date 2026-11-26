import {test} from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';

test('failed backup verification removes its temporary data and keeps existing backups',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'rozephyr-backup-test-'));
 try{
  const bin=path.join(root,'bin'),dir=path.join(root,'backups'),log=path.join(root,'commands');fs.mkdirSync(bin);fs.mkdirSync(dir);
  const existing=path.join(dir,'rozephyr-initial.dump');fs.writeFileSync(existing,'existing snapshot');
  fs.writeFileSync(path.join(bin,'docker'),`#!/bin/sh\nprintf '%s\\n' "$*" >> "$ROZ_TEST_LOG"\ncase "$1" in\n  inspect) echo healthy ;;\n  exec)\n    case "$2" in\n      -i) exit 19 ;;\n      *) case "$3" in\n        pg_dump) printf 'synthetic dump' ;;\n        createdb|dropdb) exit 0 ;;\n        *) exit 20 ;;\n      esac ;;\n    esac ;;\n  *) exit 20 ;;\nesac\n`,{mode:0o700});
  const result=spawnSync('bash',['ops/backup/rozephyr-backup.sh'],{cwd:process.cwd(),encoding:'utf8',env:{...process.env,PATH:`${bin}:${process.env.PATH}`,ROZ_TEST_LOG:log,ROZEPHYR_BACKUP_DIR:dir,ROZEPHYR_MINIMUM_FREE_KB:'0'}});
  assert.notEqual(result.status,0);assert.equal(fs.readFileSync(existing,'utf8'),'existing snapshot');assert.deepEqual(fs.readdirSync(dir).sort(),['.backup.lock','rozephyr-initial.dump']);assert.match(fs.readFileSync(log,'utf8'),/exec .* dropdb -U roze_admin --if-exists rozephyr_verify_[a-f0-9]{16}/);
 }finally{fs.rmSync(root,{recursive:true,force:true})}
});

test('release backup mode writes dump, sha256, invariants outside rotation and rejects invariant mismatch',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'rozephyr-relbackup-test-'));
 try{
  const bin=path.join(root,'bin'),dir=path.join(root,'releases'),log=path.join(root,'commands');
  fs.mkdirSync(bin);fs.mkdirSync(dir);
  const oldRelease=path.join(dir,'daily-20200101T000000Z.dump');
  fs.writeFileSync(oldRelease,'protected old archive');
  const oldTime=new Date('2020-01-01T00:00:00Z');
  fs.utimesSync(oldRelease,oldTime,oldTime);

  const payload='synthetic-release-dump-bytes';
  const expectedSha=crypto.createHash('sha256').update(payload).digest('hex');

  fs.writeFileSync(path.join(bin,'docker'),`#!/bin/sh
printf '%s\\n' "$*" >> "$ROZ_TEST_LOG"
case "$1" in
  inspect) echo healthy ;;
  exec)
    if [ "$2" = "-i" ]; then
      shift 2
      cmd="$2"
      case "$cmd" in
        pg_restore) cat >/dev/null; exit 0 ;;
        psql)
          cat >/dev/null
          db=""
          prev=""
          for arg in "$@"; do
            if [ "$prev" = "-d" ]; then db="$arg"; fi
            prev="$arg"
          done
          if [ "$ROZ_MISMATCH" = "1" ] && echo "$db" | grep -q '^rozephyr_verify_'; then
            printf 'migrations=24:abc\\naccounts=999\\ncourses=1\\n'
          else
            printf 'migrations=24:abc\\naccounts=6\\ncourses=1\\n'
          fi
          exit 0 ;;
      esac
    else
      cmd="$3"
      case "$cmd" in
        pg_dump) printf '%s' '${payload}' ;;
        createdb|dropdb) exit 0 ;;
        psql)
          if echo "$*" | grep -q 'to_regclass'; then echo f; else echo 0; fi ;;
        *) exit 22 ;;
      esac
    fi ;;
  *) exit 21 ;;
esac
`,{mode:0o700});

  const envBase={...process.env,PATH:`${bin}:${process.env.PATH}`,ROZ_TEST_LOG:log,ROZEPHYR_BACKUP_MODE:'release',ROZEPHYR_RELEASE_BACKUP_DIR:dir,ROZEPHYR_RELEASE_LABEL:'3a69267-to-candidate',ROZEPHYR_MINIMUM_FREE_KB:'0'};
  const ok=spawnSync('bash',['ops/backup/rozephyr-backup.sh'],{cwd:process.cwd(),encoding:'utf8',env:{...envBase,ROZ_MISMATCH:'0'}});
  assert.equal(ok.status,0,ok.stderr);
  assert.match(ok.stdout,/Release backup created and restored successfully: .* sha256=/);
  assert.equal(fs.existsSync(oldRelease),true,'Release mode must never prune old files');

  const dumps=fs.readdirSync(dir).filter(f=>f.startsWith('release-')&&f.endsWith('.dump'));
  assert.equal(dumps.length,1);
  const dumpPath=path.join(dir,dumps[0]);
  assert.equal(fs.readFileSync(dumpPath,'utf8'),payload);
  assert.match(fs.readFileSync(`${dumpPath}.sha256`,'utf8'),new RegExp(`^${expectedSha}  ${dumps[0]}\\n$`));
  assert.match(fs.readFileSync(`${dumpPath}.invariants`,'utf8'),/accounts=6/);

  const bad=spawnSync('bash',['ops/backup/rozephyr-backup.sh'],{cwd:process.cwd(),encoding:'utf8',env:{...envBase,ROZ_MISMATCH:'1',ROZEPHYR_RELEASE_LABEL:'mismatch-case'}});
  assert.notEqual(bad.status,0);
  assert.match(bad.stderr,/invariants do not match/);
  assert.equal(fs.readdirSync(dir).filter(f=>f.includes('mismatch-case')).length,0);
 }finally{fs.rmSync(root,{recursive:true,force:true})}
});
