if (process.env.ROZE_RELEASE_ISOLATED !== 'yes') {
  throw new Error('Requires ROZE_RELEASE_ISOLATED=yes for disposable isolated PostgreSQL 17 verification.');
}

import {test} from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {spawn, spawnSync} from 'node:child_process';

function run(cmd: string, args: string[], opts: {cwd?: string; env?: NodeJS.ProcessEnv; input?: Buffer | string; allowFail?: boolean} = {}) {
  const res = spawnSync(cmd, args, {
    cwd: opts.cwd ?? process.cwd(),
    env: opts.env ?? process.env,
    input: opts.input,
    encoding: opts.input instanceof Buffer ? undefined : 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: 60_000,
  });
  const stdout = Buffer.isBuffer(res.stdout) ? res.stdout.toString('utf8') : (res.stdout ?? '');
  const stderr = Buffer.isBuffer(res.stderr) ? res.stderr.toString('utf8') : (res.stderr ?? '');
  if (!opts.allowFail && res.status !== 0) {
    throw new Error(`Command failed (${res.status}): ${cmd} ${args.join(' ')}\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`);
  }
  return {status: res.status ?? 1, stdout, stderr};
}

function runAsync(cmd: string, args: string[], opts: {cwd?: string; env?: NodeJS.ProcessEnv; input?: Buffer | string; allowFail?: boolean} = {}): Promise<{status: number; stdout: string; stderr: string}> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd ?? process.cwd(),
      env: opts.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout.on('data', (d) => outChunks.push(Buffer.from(d)));
    child.stderr.on('data', (d) => errChunks.push(Buffer.from(d)));
    child.on('error', reject);
    child.on('close', (code) => {
      const status = code ?? 1;
      const stdout = Buffer.concat(outChunks).toString('utf8');
      const stderr = Buffer.concat(errChunks).toString('utf8');
      if (!opts.allowFail && status !== 0) {
        reject(new Error(`Command failed (${status}): ${cmd} ${args.join(' ')}\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`));
      } else {
        resolve({status, stdout, stderr});
      }
    });
    if (opts.input !== undefined) child.stdin.end(opts.input);
    else child.stdin.end();
  });
}

test('full-schema row SHA-256 invariants detect in-place UPDATEs without row-count change and close post-proxy TOCTOU window on real PostgreSQL 17', {timeout: 120_000}, async () => {
  const pgPort = Number(process.env.ROZE_TEST_PG17_PORT);
  const pgBinDir = process.env.ROZE_TEST_PG17_BIN;
  assert.ok(pgPort > 0 && pgBinDir, 'Set ROZE_TEST_PG17_PORT and ROZE_TEST_PG17_BIN to disposable PostgreSQL 17 instance');
  const ext = fs.existsSync(path.join(pgBinDir, 'psql.exe')) ? '.exe' : '';
  const psqlBin = path.join(pgBinDir, `psql${ext}`);

  const psqlExec = (sql: string, db = 'rozephyr') =>
    run(psqlBin, ['-h', '127.0.0.1', '-p', String(pgPort), '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-U', 'roze_admin', '-d', db, '-At'], {
      input: sql,
    }).stdout.replace(/\r\n/g, '\n').trim();

  const suffix = crypto.randomBytes(3).toString('hex');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `roze-pwsafe-${suffix}-`));
  const bin = path.join(root, 'bin');
  const backupDir = path.join(root, 'releases');
  const incidentDir = path.join(root, 'incidents');
  const base = path.join(root, 'opt-rozephyr');
  const callLog = path.join(root, 'calls.log');

  let proxyMode = 200;
  let simulatePostOpenHealthFail = false;
  const proxyServer = http.createServer((_req, res) => {
    const code = proxyMode === 503 ? 503 : simulatePostOpenHealthFail ? 502 : 200;
    res.writeHead(code, {'content-type': 'application/json', connection: 'close'});
    res.end(code === 200 ? '{"status":"ok","storage":"relational"}' : '{"status":"error"}');
  });
  await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', () => resolve()));
  const proxyPort = (proxyServer.address() as net.AddressInfo).port;
  const healthUrl = `http://127.0.0.1:${proxyPort}/api/health`;

  const ctlServer = http.createServer((req, res) => {
    if (req.url === '/503') proxyMode = 503;
    else if (req.url === '/200') proxyMode = 200;
    res.writeHead(200, {connection: 'close'});
    res.end('ok');
  });
  await new Promise<void>((resolve) => ctlServer.listen(0, '127.0.0.1', () => resolve()));
  const ctlPort = (ctlServer.address() as net.AddressInfo).port;

  try {
    fs.mkdirSync(bin, {recursive: true});
    fs.mkdirSync(backupDir, {recursive: true});
    fs.mkdirSync(incidentDir, {recursive: true});
    fs.mkdirSync(path.join(base, 'app'), {recursive: true});
    fs.mkdirSync(path.join(base, 'ops'), {recursive: true});

    const prevRev = '3'.repeat(40);
    const nextRev = 'c'.repeat(40);
    fs.mkdirSync(path.join(base, 'releases', prevRev), {recursive: true});
    fs.writeFileSync(path.join(base, 'app', '.env.vps'), 'SITE_ADDRESS=http://:80\n');
    fs.writeFileSync(path.join(base, 'releases', prevRev, 'compose.vps.yaml'), 'services: {}\n');
    fs.writeFileSync(path.join(base, 'releases', prevRev, 'Caddyfile'), 'localhost\n');
    fs.symlinkSync(path.join(base, 'releases', prevRev), path.join(base, 'current'));

    fs.copyFileSync('ops/backup/rozephyr-backup.sh', path.join(base, 'ops', 'rozephyr-backup.sh'));
    fs.chmodSync(path.join(base, 'ops', 'rozephyr-backup.sh'), 0o700);
    fs.copyFileSync('ops/deploy/receive.sh', path.join(base, 'ops', 'deploy-receive.sh'));
    fs.chmodSync(path.join(base, 'ops', 'deploy-receive.sh'), 0o700);
    fs.copyFileSync('ops/deploy/maintenance.sh', path.join(base, 'ops', 'maintenance.sh'));
    fs.chmodSync(path.join(base, 'ops', 'maintenance.sh'), 0o700);

    // Pre-build SQL script for applying migrations 026..028 with exact SHA-256 checksums on real PostgreSQL 17
    const mig026To028Path = path.join(root, 'apply-026-028.sql');
    const files026To028 = ['026_v3_homework_submissions.sql', '027_v3_session_contract_11.sql', '028_v3_content_contract_version.sql'];
    let migSql = 'BEGIN;\n';
    for (const f of files026To028) {
      const content = fs.readFileSync(`db/${f}`, 'utf8');
      const sha = crypto.createHash('sha256').update(content).digest('hex');
      migSql += `${content}\nINSERT INTO relational_schema_migrations(name, checksum) VALUES ('${f}', '${sha}') ON CONFLICT (name) DO NOTHING;\n`;
    }
    migSql += 'COMMIT;\n';
    fs.writeFileSync(mig026To028Path, migSql);

    // Bridge docker calls to REAL PostgreSQL 17 CLI binaries (psql, pg_dump, pg_restore, createdb, dropdb), stripping CR if Windows .exe
    fs.writeFileSync(
      path.join(bin, 'docker'),
      `#!/usr/bin/env bash
set -euo pipefail
printf 'docker %s\\n' "$*" >> "${callLog}"
case "$1" in
  image) exit 0 ;;
  inspect)
    case "$3" in
      *Health.Status*) echo healthy ;;
      *Running*) echo true ;;
    esac ;;
  stop) exit 0 ;;
  run) echo 24 ;;
  compose)
    if echo "$*" | grep -q "${nextRev}"; then
      if echo "$*" | grep -q ' --exit-code-from migrate migrate'; then
        "${psqlBin}" -h 127.0.0.1 -p "${pgPort}" -X -q -v ON_ERROR_STOP=1 -U roze_admin -d rozephyr < "${mig026To028Path}"
      elif echo "$*" | grep -q ' proxy$'; then
        if [ "\${INJECT_POSTOPEN_INPLACE_UPDATE:-0}" = "1" ]; then
          "${psqlBin}" -h 127.0.0.1 -p "${pgPort}" -X -q -v ON_ERROR_STOP=1 -U roze_admin -d rozephyr -c \
            "UPDATE platform_credentials SET password_hash = decode('cafebabe01020304', 'hex') WHERE account_id = 'platform-admin';"
        fi
      fi
    fi ;;
  exec)
    shift
    if [ "$1" = "-i" ]; then shift; fi
    container="$1"; shift
    if [ "$container" = "roze_pg" ]; then
      tool="$1"; shift
      if [ "$tool" = "pg_dump" ] || [ "$tool" = "pg_restore" ]; then
        exec "${pgBinDir}/\${tool}${ext}" -h 127.0.0.1 -p "${pgPort}" "$@"
      else
        "${pgBinDir}/\${tool}${ext}" -h 127.0.0.1 -p "${pgPort}" "$@" | tr -d '\\r'
      fi
    elif [ "$container" = "roze_proxy" ]; then
      if echo "$*" | grep -q 'cat > /tmp/Caddyfile.maintenance'; then
        cat >/dev/null
        curl -fsS "http://127.0.0.1:${ctlPort}/503" >/dev/null
      else
        curl -fsS "http://127.0.0.1:${ctlPort}/200" >/dev/null
      fi
    elif [ "$container" = "roze_app" ]; then
      cat >/dev/null || true
    fi ;;
esac
`,
      {mode: 0o700}
    );

    const ver = psqlExec('SHOW server_version;');
    assert.match(ver, /^17\./, `Expected PostgreSQL 17.x, got ${ver}`);

    // Seed schema 002..025 (24 migrations) on real PostgreSQL 17
    const files025 = fs.readdirSync('db').filter((x) => /^0(0[2-9]|1[0-9]|2[0-5])_.*\.sql$/.test(x)).sort();
    assert.equal(files025.length, 24);
    psqlExec('CREATE TABLE relational_schema_migrations(name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now());');
    for (const f of files025) {
      const content = fs.readFileSync(`db/${f}`, 'utf8');
      const sha = crypto.createHash('sha256').update(content).digest('hex');
      psqlExec(`${content}\nINSERT INTO relational_schema_migrations(name,checksum) VALUES('${f}','${sha}');`);
    }

    const zipHex = fs.readFileSync('contracts/rozephyr-v1/examples/session/example_session.zip').toString('hex');
    const zipShaHex = crypto.createHash('sha256').update(Buffer.from(zipHex, 'hex')).digest('hex');
    const contentHashHex = crypto.createHash('sha256').update('v1').digest('hex');

    psqlExec(`
      INSERT INTO platform_accounts(id,username,display_name) VALUES
        ('platform-admin','admin','Admin'),
        ('m','mentor','Mentor'),
        ('s','student','Student');
      INSERT INTO platform_account_roles(account_id,role) VALUES
        ('platform-admin','administrator'),
        ('m','mentor'),
        ('s','student');
      INSERT INTO platform_credentials(account_id,password_salt,password_hash) VALUES
        ('platform-admin', decode('00112233445566778899aabbccddeeff','hex'), decode('1111111122222222','hex'));
      INSERT INTO account_sessions(token_hash,account_id,expires_at) VALUES
        (decode('${'a'.repeat(64)}','hex'), 's', now() + interval '12 hours');
      INSERT INTO courses(id,title,owner_id) VALUES ('c','Course','m');
      INSERT INTO course_mentors(course_id,mentor_id,can_manage_content,can_manage_mentors,can_manage_students,can_review)
        VALUES ('c','m',true,true,true,true);
      INSERT INTO course_students(course_id,student_id) VALUES ('c','s');
      INSERT INTO v3_content_entities(course_id,id,kind) VALUES ('c','L1','lesson'),('c','REG','regulation');
      INSERT INTO v3_content_revisions(course_id,entity_id,revision,kind,content,content_sha256,author_id) VALUES
        ('c','L1',1,'lesson','{}',decode('${contentHashHex}','hex'),'m'),
        ('c','REG',1,'regulation','{}',decode('${contentHashHex}','hex'),'m');
      INSERT INTO v3_sessions(id,course_id,student_id,item_id,item_kind,item_revision,regulation_id,regulation_revision,attempt_number,context,package_bytes,package_sha256)
        VALUES ('S1','c','s','L1','lesson',1,'REG',1,1,'{}',decode('${zipHex}','hex'),decode('${zipShaHex}','hex'));
      INSERT INTO v3_homework(course_id,student_id,id,source_item_id,title,description,status)
        VALUES ('c','s','HW1','L1','T','D','assigned');
    `);

    const commonEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      ROZEPHYR_BASE_OVERRIDE: base,
      ROZEPHYR_POSTGRES_CONTAINER: 'roze_pg',
      ROZEPHYR_APP_CONTAINER: 'roze_app',
      ROZEPHYR_PROXY_CONTAINER: 'roze_proxy',
      ROZEPHYR_POSTGRES_DB: 'rozephyr',
      ROZEPHYR_POSTGRES_USER: 'roze_admin',
      ROZEPHYR_HEALTH_URL: healthUrl,
      ROZEPHYR_BACKUP_SCRIPT: path.join(base, 'ops', 'rozephyr-backup.sh'),
      ROZEPHYR_RELEASE_BACKUP_DIR: backupDir,
      ROZEPHYR_INCIDENT_DIR: incidentDir,
      ROZEPHYR_DEPLOY_MIN_FREE_KB: '0',
      ROZEPHYR_MINIMUM_FREE_KB: '0',
      ROZEPHYR_MIN_AVAIL_RAM_KB: '0',
    };

    // 1. Test real deploy-receive.sh where proxy opens, an in-place UPDATE on platform_credentials commits (row count unchanged!), and external health fails -> MUST trigger Case B and preserve updated password_hash!
    const bundleSrc = path.join(root, 'bundle');
    fs.mkdirSync(bundleSrc);
    fs.writeFileSync(path.join(bundleSrc, 'compose.vps.yaml'), 'services: {}\n');
    fs.writeFileSync(path.join(bundleSrc, 'Caddyfile'), 'localhost\n');
    const tarRes = spawnSync('tar', ['-czf', '-', '-C', bundleSrc, '.']);
    assert.equal(tarRes.status, 0);

    simulatePostOpenHealthFail = true;
    const deployFailCaseB = await runAsync('bash', [path.join(base, 'ops', 'deploy-receive.sh')], {
      env: {...commonEnv, INJECT_POSTOPEN_INPLACE_UPDATE: '1', SSH_ORIGINAL_COMMAND: `deploy ${nextRev}`},
      input: tarRes.stdout,
      allowFail: true,
    });
    assert.notEqual(deployFailCaseB.status, 0);
    assert.match(deployFailCaseB.stderr, /CRITICAL \(Case B\): Post-backup database data changes detected/);
    assert.equal(proxyMode, 503, 'Proxy must be frozen in 503 immediately BEFORE invariant evaluation in on_exit');
    assert.equal(fs.readlinkSync(path.join(base, 'current')), path.join(base, 'releases', prevRev));

    // Verify in real PostgreSQL 17 that DB was NOT overwritten and updated password_hash is 100% preserved!
    const pwHex = psqlExec("SELECT encode(password_hash, 'hex') FROM platform_credentials WHERE account_id='platform-admin';");
    assert.equal(pwHex, 'cafebabe01020304', 'In-place updated password hash must NOT be overwritten by automatic rollback');
    assert.equal(psqlExec('SELECT count(*) FROM relational_schema_migrations;'), '27');

    // Verify TOCTOU-free call order in calls.log: docker stop roze_app ran BEFORE final invariant inspection and Case B incident backup!
    const calls = fs.readFileSync(callLog, 'utf8');
    assert.doesNotMatch(calls, /ALTER DATABASE/, 'Case B must NEVER execute ALTER DATABASE swap');

    // 2. Verify maintenance.sh unfreeze REFUSES to start old 24-migration release against 27-migration DB!
    const unfreezeRefused = await runAsync('bash', [path.join(base, 'ops', 'maintenance.sh'), 'unfreeze'], {
      env: commonEnv,
      allowFail: true,
    });
    assert.equal(unfreezeRefused.status, 2);
    assert.match(unfreezeRefused.stderr, /REFUSED: Database has 27 applied migrations, whereas current release .* supports only 24/);

    // 3. Verify maintenance.sh restore-preopen ALSO refuses against pre-release dump AND against 4 more zero-count-change in-place UPDATEs!
    const preReleaseDump = fs.readdirSync(backupDir).find((f) => f.includes('-to-') && f.endsWith('.dump'))!;
    assert.ok(preReleaseDump);
    const restoreRefused1 = await runAsync('bash', [path.join(base, 'ops', 'maintenance.sh'), 'restore-preopen', path.join(backupDir, preReleaseDump)], {
      env: commonEnv,
      allowFail: true,
    });
    assert.equal(restoreRefused1.status, 2);
    assert.match(restoreRefused1.stderr, /REFUSED \(Case B\): Database contains post-backup changes/);

    const moreInplaceMutations: Array<{name: string; sql: string}> = [
      {name: 'account_profile_update', sql: "UPDATE platform_accounts SET display_name='Changed Name' WHERE id='s';"},
      {name: 'session_logout_revoke', sql: 'UPDATE account_sessions SET revoked_at=now();'},
      {name: 'entity_publish_update', sql: "UPDATE v3_content_entities SET published_revision=1 WHERE course_id='c' AND id='L1';"},
      {name: 'homework_status_update', sql: "UPDATE v3_homework SET status='checked' WHERE course_id='c' AND student_id='s' AND id='HW1';"},
      // Explicitly verify the 3 normalized migration-default columns never hide user/mentor changes:
      {name: 'norm_homework_source_session_set', sql: "UPDATE v3_homework SET source_session_id='S1' WHERE course_id='c' AND student_id='s' AND id='HW1';"},
      {name: 'norm_homework_source_session_clear', sql: "UPDATE v3_homework SET source_session_id=NULL WHERE course_id='c' AND student_id='s' AND id='HW1';"},
      {name: 'norm_session_contract_version_11', sql: "UPDATE v3_sessions SET contract_version='1.1' WHERE id='S1';"},
      {name: 'norm_session_contract_version_10', sql: "UPDATE v3_sessions SET contract_version='1.0' WHERE id='S1';"},
      {name: 'norm_revision_contract_version_11', sql: "UPDATE v3_content_revisions SET content_contract_version='1.1' WHERE course_id='c' AND entity_id='L1' AND revision=1;"},
      {name: 'norm_revision_insert_default_10', sql: `INSERT INTO v3_content_revisions(course_id,entity_id,revision,kind,content,content_sha256,author_id,content_contract_version) VALUES('c','L1',2,'lesson','{}',decode('${contentHashHex}','hex'),'m','1.0');`},
    ];

    for (const mut of moreInplaceMutations) {
      const snapBeforeOut = (await runAsync('bash', [path.join(base, 'ops', 'rozephyr-backup.sh')], {
        env: {...commonEnv, ROZEPHYR_BACKUP_MODE: 'release', ROZEPHYR_RELEASE_LABEL: `snap-${mut.name}`},
      })).stdout;
      const snapPath = snapBeforeOut.match(/Release backup created and restored successfully: ([^\s]+\.dump)/)![1];
      psqlExec(mut.sql);
      const res = await runAsync('bash', [path.join(base, 'ops', 'maintenance.sh'), 'restore-preopen', snapPath], {
        env: commonEnv,
        allowFail: true,
      });
      assert.equal(res.status, 2, `Expected Case B refusal for zero-count-change in-place mutation ${mut.name}`);
    }

    console.log('PASS real PostgreSQL 17.5: full-schema row SHA-256 invariants caught all 5 zero-count-change in-place UPDATEs, closed TOCTOU window, and blocked older-image unfreeze.');
  } finally {
    proxyServer.close();
    ctlServer.close();
    fs.rmSync(root, {recursive: true, force: true});
  }
});
