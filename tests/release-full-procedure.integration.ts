if (process.env.ROZE_RELEASE_ISOLATED !== 'yes') {
  throw new Error('Requires ROZE_RELEASE_ISOLATED=yes for disposable isolated Docker rehearsal.');
}

import {test} from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {gzipSync} from 'node:zlib';
import JSZip from 'jszip';

function run(cmd: string, args: string[], opts: {cwd?: string; env?: NodeJS.ProcessEnv; input?: Buffer | string; allowFail?: boolean; timeout?: number} = {}) {
  const res = spawnSync(cmd, args, {
    cwd: opts.cwd ?? process.cwd(),
    env: opts.env ?? process.env,
    input: opts.input,
    encoding: opts.input instanceof Buffer ? undefined : 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    timeout: opts.timeout ?? 300_000,
  });
  const stdout = Buffer.isBuffer(res.stdout) ? res.stdout.toString('utf8') : (res.stdout ?? '');
  const stderr = Buffer.isBuffer(res.stderr) ? res.stderr.toString('utf8') : (res.stderr ?? '');
  if (!opts.allowFail && res.status !== 0) {
    throw new Error(`Command failed (${res.status}): ${cmd} ${args.join(' ')}\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`);
  }
  return {status: res.status ?? 1, stdout, stderr};
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close();
        reject(new Error('Could not allocate ephemeral port'));
        return;
      }
      const port = addr.port;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

function makeIsolatedComposeYaml(rawCompose: string, hostPort: number): string {
  return rawCompose
    .replace('- "80:80"\n', `- "127.0.0.1:${hostPort}:80"\n`)
    .replace(/\s*- "443:443"\n/, '\n');
}

function makeTarBundle(dir: string): Buffer {
  const res = spawnSync('tar', ['-czf', '-', '-C', dir, '.'], {maxBuffer: 32 * 1024 * 1024});
  if (res.status !== 0) throw new Error(`tar failed: ${res.stderr?.toString()}`);
  return res.stdout;
}

async function httpFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set('connection', 'close');
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return await fetch(url, {...init, headers});
    } catch (err) {
      if (attempt === 3) throw err;
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  throw new Error('Unreachable');
}

test('full production release & recovery rehearsal across all 10 scenarios on real PostgreSQL 17 + Caddy 2 + Docker containers', {timeout: 600_000}, async () => {
  const suffix = crypto.randomBytes(3).toString('hex');
  const project = `rozeiso_${suffix}`;
  const pgContainer = `${project}-postgres-1`;
  const appContainer = `${project}-app-1`;
  const proxyContainer = `${project}-proxy-1`;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `roze-full-proc-${suffix}-`));
  const base = path.join(root, 'opt-rozephyr');
  const backupDailyDir = path.join(root, 'backups-daily');
  const backupReleaseDir = path.join(root, 'backups-releases');
  const incidentDir = path.join(root, 'backups-incidents');
  const buildOldDir = path.join(root, 'build-old');
  const buildCandDir = path.join(root, 'build-cand');
  const hostPort = await getFreePort();
  const healthUrl = `http://127.0.0.1:${hostPort}/api/health`;
  const siteOrigin = `http://127.0.0.1:${hostPort}`;

  const oldRev = `0000000000000000000000000000000003a69267`;
  const badBackupVerifyRev = `000000000000000000000000000000000badb4c0`;
  const badBackupDiskRev = `000000000000000000000000000000000badd15c`;
  const badMigrateRev = `000000000000000000000000000000000bad0028`;
  const badAppStartRev = `000000000000000000000000000000000bad0a99`;
  const badHealthRev = `000000000000000000000000000000000bad4ea1`;
  const candRev = `000000000000000000000000000000000ca4d1d0`;
  const createdImages = [
    `rozephyr-cd:${oldRev}`,
    `rozephyr-cd:${badMigrateRev}`,
    `rozephyr-cd:${badAppStartRev}`,
    `rozephyr-cd:${badHealthRev}`,
    `rozephyr-cd:${candRev}`,
  ];

  const pgPass = 'pg_admin_' + crypto.randomBytes(20).toString('hex');
  const appPass = 'app_role_' + crypto.randomBytes(20).toString('hex');
  const adminPass = 'init_adm_' + crypto.randomBytes(20).toString('hex');
  const envVpsPath = path.join(base, 'app', '.env.vps');

  try {
    fs.mkdirSync(path.join(base, 'app'), {recursive: true});
    fs.mkdirSync(path.join(base, 'ops'), {recursive: true});
    fs.mkdirSync(path.join(base, 'releases', oldRev), {recursive: true});
    fs.mkdirSync(backupDailyDir, {recursive: true});
    fs.mkdirSync(backupReleaseDir, {recursive: true});
    fs.mkdirSync(incidentDir, {recursive: true});
    fs.mkdirSync(buildOldDir, {recursive: true});
    fs.mkdirSync(buildCandDir, {recursive: true});

    fs.copyFileSync('ops/backup/rozephyr-backup.sh', path.join(base, 'ops', 'rozephyr-backup.sh'));
    fs.chmodSync(path.join(base, 'ops', 'rozephyr-backup.sh'), 0o700);
    fs.copyFileSync('ops/deploy/receive.sh', path.join(base, 'ops', 'deploy-receive.sh'));
    fs.chmodSync(path.join(base, 'ops', 'deploy-receive.sh'), 0o700);
    fs.copyFileSync('ops/deploy/maintenance.sh', path.join(base, 'ops', 'maintenance.sh'));
    fs.chmodSync(path.join(base, 'ops', 'maintenance.sh'), 0o700);

    fs.writeFileSync(
      envVpsPath,
      [
        'SITE_ADDRESS=http://:80',
        `POSTGRES_PASSWORD=${pgPass}`,
        `APP_DB_PASSWORD=${appPass}`,
        `INITIAL_ADMIN_PASSWORD=${adminPass}`,
        'COOKIE_SECURE=false',
        '',
      ].join('\n'),
      {mode: 0o600}
    );

    // 1. Build real baseline (3a69267) and candidate (HEAD) Docker images
    const oldArchive = spawnSync('git', ['archive', '--format=tar', '3a69267f093a75e62a9944792e18670c675e4d62'], {maxBuffer: 64 * 1024 * 1024});
    assert.equal(oldArchive.status, 0);
    run('tar', ['-xf', '-', '-C', buildOldDir], {input: oldArchive.stdout});
    run('docker', ['build', '-q', '-t', `rozephyr-cd:${oldRev}`, buildOldDir]);

    const candArchive = spawnSync('git', ['archive', '--format=tar', 'HEAD'], {maxBuffer: 64 * 1024 * 1024});
    assert.equal(candArchive.status, 0);
    run('tar', ['-xf', '-', '-C', buildCandDir], {input: candArchive.stdout});
    run('docker', ['build', '-q', '-t', `rozephyr-cd:${candRev}`, buildCandDir]);

    // Build real failure-injection images on top of candidate image
    const derivedDir = path.join(root, 'derived');
    fs.mkdirSync(derivedDir);

    fs.writeFileSync(
      path.join(derivedDir, 'Dockerfile.badmigrate'),
      `FROM rozephyr-cd:${candRev}\nUSER root\nRUN printf '\\nSELECT 1/0;\\n' >> /app/db/028_v3_content_contract_version.sql && chown node:node /app/db/028_v3_content_contract_version.sql\nUSER node\n`
    );
    run('docker', ['build', '-q', '-t', `rozephyr-cd:${badMigrateRev}`, '-f', path.join(derivedDir, 'Dockerfile.badmigrate'), derivedDir]);

    fs.writeFileSync(
      path.join(derivedDir, 'Dockerfile.badapp'),
      `FROM rozephyr-cd:${candRev}\nCMD ["node", "-e", "console.error('Simulated post-028 app startup crash'); process.exit(1)"]\n`
    );
    run('docker', ['build', '-q', '-t', `rozephyr-cd:${badAppStartRev}`, '-f', path.join(derivedDir, 'Dockerfile.badapp'), derivedDir]);

    fs.writeFileSync(
      path.join(derivedDir, 'Dockerfile.badhealth'),
      `FROM rozephyr-cd:${candRev}\nUSER root\nRUN node -e "const fs=require('fs');const s=fs.readFileSync('/app/server.ts','utf8').replace(\\"app.get('/api/runtime',(_req,res)=>{res.setHeader('Cache-Control','no-store');res.json({storage:relationalOnly?'relational':'legacy'});});\\",\\"app.get('/api/runtime',(_req,res)=>res.status(500).json({storage:'broken'}));\\");fs.writeFileSync('/app/server.ts',s);"\nUSER node\n`
    );
    run('docker', ['build', '-q', '-t', `rozephyr-cd:${badHealthRev}`, '-f', path.join(derivedDir, 'Dockerfile.badhealth'), derivedDir]);

    // Prepare release bundle template with isolated localhost port
    const releaseBundleSource = path.join(root, 'bundle-src');
    fs.mkdirSync(releaseBundleSource);
    const isolatedCompose = makeIsolatedComposeYaml(fs.readFileSync('compose.vps.yaml', 'utf8'), hostPort);
    fs.writeFileSync(path.join(releaseBundleSource, 'compose.vps.yaml'), isolatedCompose);
    fs.copyFileSync('Caddyfile', path.join(releaseBundleSource, 'Caddyfile'));
    const bundleTarGz = makeTarBundle(releaseBundleSource);

    // Stage initial baseline 3a69267 stack
    const oldReleaseDir = path.join(base, 'releases', oldRev);
    fs.writeFileSync(path.join(oldReleaseDir, 'compose.vps.yaml'), isolatedCompose);
    fs.copyFileSync('Caddyfile', path.join(oldReleaseDir, 'Caddyfile'));
    fs.writeFileSync(
      path.join(oldReleaseDir, '.compose-cd.yaml'),
      `services:\n  migrate:\n    image: \${ROZEPHYR_RELEASE_IMAGE:?}\n    pull_policy: never\n  app:\n    image: \${ROZEPHYR_RELEASE_IMAGE:?}\n    pull_policy: never\n`
    );
    fs.symlinkSync(oldReleaseDir, path.join(base, 'current'));

    run(
      'docker',
      ['compose', '-p', project, '--env-file', envVpsPath, '-f', path.join(oldReleaseDir, 'compose.vps.yaml'), '-f', path.join(oldReleaseDir, '.compose-cd.yaml'), 'up', '-d', '--no-build', '--wait', '--wait-timeout', '120'],
      {env: {...process.env, ROZEPHYR_RELEASE_IMAGE: `rozephyr-cd:${oldRev}`}}
    );

    // Seed exact 3-session production V3 topology on schema 025
    const u01Zip = fs.readFileSync('contracts/rozephyr-v1/examples/session/example_session.zip');
    const u01ShaHex = crypto.createHash('sha256').update(u01Zip).digest('hex');

    // Build synthetic U02 1.0 session ZIP with 4 openHomework + 1 mandatoryRecheck matching production topology
    const u02Archive = await JSZip.loadAsync(u01Zip);
    const u02Manifest = JSON.parse(await u02Archive.file('manifest.json')!.async('string'));
    u02Manifest.sessionId = 'PROD-SIM-U02-A1';
    u02Manifest.courseId = 'c';
    u02Manifest.itemId = 'M01-T01-U02';
    u02Manifest.itemRevision = 3;
    u02Manifest.regulationRevision = '2';
    u02Archive.file('manifest.json', JSON.stringify(u02Manifest, null, 2));
    const u02Context = {
      sessionId: 'PROD-SIM-U02-A1',
      openHomework: [1, 2, 3, 4].map((idx) => ({
        homeworkId: `HW-U01-0${idx}`,
        sourceItemId: 'M01-T01-U01',
        title: `Synthetic HW ${idx}`,
        description: `Synthetic task ${idx}`,
      })),
      mandatoryRechecks: [
        {
          sourceItemId: 'M01-T01-U01',
          questionId: 'Q01',
          prompt: 'Synthetic recheck prompt for Q01',
        },
      ],
      relevantSkills: [],
      priorSummary: 'M01-T01-U01: 14/16',
    };
    u02Archive.file('context.json', JSON.stringify(u02Context, null, 2));
    const u02Zip = await u02Archive.generateAsync({type: 'nodebuffer', compression: 'DEFLATE'});
    const u02ShaHex = crypto.createHash('sha256').update(u02Zip).digest('hex');

    // Seed via baseline container + postgres admin
    const seedPayloadPath = path.join(root, 'seed-payload.json');
    fs.writeFileSync(
      seedPayloadPath,
      JSON.stringify({
        u01ZipB64: u01Zip.toString('base64'),
        u02ZipB64: u02Zip.toString('base64'),
        u02Context,
      })
    );
    const seedPayload = fs.readFileSync(seedPayloadPath, 'utf8');

    const seedScript = `
import crypto from 'node:crypto';
import fs from 'node:fs';
import pg from 'pg';
import JSZip from 'jszip';
import {createCourse} from './src/server/repositories/courses';
import {createAccountSession} from './src/server/repositories/sessions';
import {readV3Content} from './src/server/v3-contracts';

const payload = JSON.parse(process.env.SEED_JSON);
const u01Bytes = Buffer.from(payload.u01ZipB64, 'base64');
const u02Bytes = Buffer.from(payload.u02ZipB64, 'base64');

const db = new pg.Client({
  host: 'postgres',
  port: 5432,
  database: 'rozephyr',
  user: 'roze_admin',
  password: process.env.ADMIN_PGPASSWORD,
});
await db.connect();
try {
  await db.query("INSERT INTO platform_accounts(id,username,display_name) VALUES('m','m','Synthetic Mentor'),('s','s','Synthetic Student')");
  await db.query("INSERT INTO platform_account_roles(account_id,role) VALUES('m','mentor'),('s','student')");
  await createCourse(db, 'm', 'c', 'Synthetic Course');
  await db.query("INSERT INTO course_students(course_id,student_id) VALUES('c','s')");
  await db.query("INSERT INTO student_mentors(course_id,student_id,mentor_id) VALUES('c','s','m')");

  const z = await JSZip.loadAsync(fs.readFileSync('contracts/rozephyr-v1/examples/content/example_content.zip'));
  const m = JSON.parse(await z.file('manifest.json').async('string'));
  m.entries.push({id: 'ROZEPHYR-REGULATION-3.0', kind: 'regulation', path: 'reg.json'});
  z.file('manifest.json', JSON.stringify(m));
  z.file('reg.json', JSON.stringify({id: 'ROZEPHYR-REGULATION-3.0', kind: 'regulation', title: 'Regulation 3.0', version: 1, status: 'draft', content: {textPath: 'reg.md'}}));
  z.file('reg.md', 'Synthetic regulation text');
  const pack = await readV3Content(await z.generateAsync({type: 'nodebuffer'}));

  for (const e of pack.entries) {
    await db.query('INSERT INTO v3_content_entities(course_id,id,kind) VALUES($1,$2,$3)', ['c', e.id, e.kind]);
    const maxRev = e.kind === 'lesson' ? 3 : e.id === 'ROZEPHYR-REGULATION-3.0' ? 2 : 1;
    let contentVal = e.value;
    if (e.kind === 'curriculum_plan') {
      contentVal = JSON.parse(JSON.stringify(e.value));
      if (!contentVal.items.some((x) => x.id === 'M01-T01-U02')) {
        const u01Item = contentVal.items.find((x) => x.id === 'M01-T01-U01');
        contentVal.items.push({...u01Item, id: 'M01-T01-U02', position: contentVal.items.length + 1});
      }
    }
    for (let rev = 1; rev <= maxRev; rev++) {
      await db.query(
        'INSERT INTO v3_content_revisions(course_id,entity_id,revision,kind,content,assets,content_sha256,author_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
        ['c', e.id, rev, e.kind, JSON.stringify(contentVal), JSON.stringify(e.assets), e.hash, 'm']
      );
    }
    await db.query('UPDATE v3_content_entities SET published_revision=$3 WHERE course_id=$1 AND id=$2', ['c', e.id, maxRev]);
  }

  // Ensure M01-T01-U02 lesson entity exists at revision 3
  const hasU02 = await db.query("SELECT 1 FROM v3_content_entities WHERE course_id='c' AND id='M01-T01-U02'");
  if (!hasU02.rowCount) {
    const u01Entry = pack.entries.find((x) => x.id === 'M01-T01-U01');
    const u02Val = {...JSON.parse(JSON.stringify(u01Entry.value)), id: 'M01-T01-U02', code: 'M01-T01-U02', title: 'Synthetic Lesson U02'};
    await db.query("INSERT INTO v3_content_entities(course_id,id,kind) VALUES('c','M01-T01-U02','lesson')");
    for (let rev = 1; rev <= 3; rev++) {
      await db.query(
        'INSERT INTO v3_content_revisions(course_id,entity_id,revision,kind,content,assets,content_sha256,author_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
        ['c', 'M01-T01-U02', rev, 'lesson', JSON.stringify(u02Val), JSON.stringify(u01Entry.assets), u01Entry.hash, 'm']
      );
    }
    await db.query("UPDATE v3_content_entities SET published_revision=3 WHERE course_id='c' AND id='M01-T01-U02'");
  }

  const emptyCtx = JSON.stringify({sessionId: 'PROD-SIM-U01-A1', openHomework: [], mandatoryRechecks: [], relevantSkills: [], priorSummary: ''});
  // Session 1: M01-T01-U01 attempt 1 rev 1 (superseded, unfinished)
  await db.query(
    "INSERT INTO v3_sessions(id,course_id,student_id,item_id,item_kind,item_revision,regulation_id,regulation_revision,attempt_number,context,package_bytes,package_sha256) VALUES('PROD-SIM-U01-A1','c','s','M01-T01-U01','lesson',1,'ROZEPHYR-REGULATION-3.0',1,1,$1,$2,$3)",
    [emptyCtx, u01Bytes, crypto.createHash('sha256').update(u01Bytes).digest()]
  );

  // Session 2: M01-T01-U01 attempt 2 rev 3 (completed 1.0)
  const u01A2Ctx = JSON.stringify({sessionId: 'PROD-SIM-U01-A2', openHomework: [], mandatoryRechecks: [], relevantSkills: [], priorSummary: ''});
  await db.query(
    "INSERT INTO v3_sessions(id,course_id,student_id,item_id,item_kind,item_revision,regulation_id,regulation_revision,attempt_number,context,package_bytes,package_sha256) VALUES('PROD-SIM-U01-A2','c','s','M01-T01-U01','lesson',3,'ROZEPHYR-REGULATION-3.0',2,2,$1,$2,$3)",
    [u01A2Ctx, u01Bytes, crypto.createHash('sha256').update(u01Bytes).digest()]
  );
  const u01Report = JSON.parse(fs.readFileSync('contracts/rozephyr-v1/examples/result/example_report.json', 'utf8'));
  u01Report.sessionId = 'PROD-SIM-U01-A2';
  u01Report.itemId = 'M01-T01-U01';
  const u01RepBuf = Buffer.from(JSON.stringify(u01Report), 'utf8');
  await db.query(
    "INSERT INTO v3_reports(session_id,report,original_report_bytes,transport_bytes,report_sha256) VALUES('PROD-SIM-U01-A2',$1,$2,$2,$3)",
    [JSON.stringify(u01Report), u01RepBuf, crypto.createHash('sha256').update(u01RepBuf).digest()]
  );
  for (let idx = 1; idx <= 4; idx++) {
    await db.query(
      "INSERT INTO v3_homework(course_id,student_id,id,source_item_id,title,description,status) VALUES('c','s',$1,'M01-T01-U01',$2,$3,'assigned')",
      [\`HW-U01-0\${idx}\`, \`Synthetic HW \${idx}\`, \`Synthetic task \${idx}\`]
    );
  }
  await db.query("INSERT INTO v3_knowledge_gaps(course_id,student_id,id,source_item_id,description,status) VALUES('c','s','Q01','M01-T01-U01','Synthetic open gap Q01','open')");
  await db.query("INSERT INTO v3_rechecks(course_id,student_id,source_item_id,question_id,prompt,status) VALUES('c','s','M01-T01-U01','Q01','Synthetic recheck prompt for Q01','open')");

  // Session 3: M01-T01-U02 attempt 1 rev 3 (active unfinished 1.0 with 4 HW + 1 recheck)
  await db.query(
    "INSERT INTO v3_sessions(id,course_id,student_id,item_id,item_kind,item_revision,regulation_id,regulation_revision,attempt_number,context,package_bytes,package_sha256) VALUES('PROD-SIM-U02-A1','c','s','M01-T01-U02','lesson',3,'ROZEPHYR-REGULATION-3.0',2,1,$1,$2,$3)",
    [JSON.stringify(payload.u02Context), u02Bytes, crypto.createHash('sha256').update(u02Bytes).digest()]
  );

  const studentToken = await createAccountSession(db, 's');
  const mentorToken = await createAccountSession(db, 'm');
  console.log(JSON.stringify({studentToken, mentorToken}));
} finally {
  await db.end();
}
`;

    const seedRes = run(
      'docker',
      ['exec', '-i', '-e', `ADMIN_PGPASSWORD=${pgPass}`, '-e', `SEED_JSON=${seedPayload}`, appContainer, 'node', '--import', 'tsx', '--input-type=module', '-'],
      {input: seedScript}
    );
    const {studentToken, mentorToken} = JSON.parse(seedRes.stdout.trim().split('\n').pop()!);
    const studentCookie = `rozephyr_relational_session=${studentToken}`;
    const mentorCookie = `rozephyr_relational_session=${mentorToken}`;

    // Verify baseline stack is serving 200 and Session #3 ZIP through real Caddy
    const baseHealth = await httpFetch(healthUrl);
    assert.equal(baseHealth.status, 200);
    assert.deepEqual(await baseHealth.json(), {status: 'ok', storage: 'relational'});
    const baseU02 = await httpFetch(`${siteOrigin}/api/relational/courses/c/students/s/sessions-v3/PROD-SIM-U02-A1/archive`, {headers: {cookie: studentCookie}});
    assert.equal(baseU02.status, 200);
    assert.equal(crypto.createHash('sha256').update(Buffer.from(await baseU02.arrayBuffer())).digest('hex'), u02ShaHex);

    const commonOpsEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ROZEPHYR_BASE_OVERRIDE: base,
      ROZEPHYR_ENV_FILE: envVpsPath,
      ROZEPHYR_COMPOSE_PROJECT: project,
      ROZEPHYR_POSTGRES_CONTAINER: pgContainer,
      ROZEPHYR_APP_CONTAINER: appContainer,
      ROZEPHYR_PROXY_CONTAINER: proxyContainer,
      ROZEPHYR_POSTGRES_DB: 'rozephyr',
      ROZEPHYR_POSTGRES_USER: 'roze_admin',
      ROZEPHYR_HEALTH_URL: healthUrl,
      ROZEPHYR_BACKUP_SCRIPT: path.join(base, 'ops', 'rozephyr-backup.sh'),
      ROZEPHYR_BACKUP_DIR: backupDailyDir,
      ROZEPHYR_RELEASE_BACKUP_DIR: backupReleaseDir,
      ROZEPHYR_INCIDENT_DIR: incidentDir,
      ROZEPHYR_DEPLOY_MIN_FREE_KB: '0',
      ROZEPHYR_MINIMUM_FREE_KB: '0',
      ROZEPHYR_MIN_AVAIL_RAM_KB: '0',
    };

    const migrationCount = () =>
      Number(
        run('docker', ['exec', pgContainer, 'psql', '-X', '-U', 'roze_admin', '-d', 'rozephyr', '-Atc', 'SELECT count(*) FROM relational_schema_migrations;']).stdout.trim()
      );
    assert.equal(migrationCount(), 24);

    // =========================================================================
    // SCENARIO 9: Block ALL write channels during maintenance window
    // =========================================================================
    const freezeCheck = run('bash', [path.join(base, 'ops', 'maintenance.sh'), 'freeze', 'channelcheck'], {env: commonOpsEnv});
    assert.match(freezeCheck.stdout, /Write-freeze active/);

    const writeProbes: Array<{name: string; path: string; method: string; cookie?: string; body?: unknown}> = [
      {name: 'health-get', path: '/api/health', method: 'GET'},
      {name: 'auth-login', path: '/api/relational/auth/login', method: 'POST', body: {username: 's', password: 'x'}},
      {name: 'auth-logout', path: '/api/relational/auth/logout', method: 'POST', cookie: studentCookie, body: {}},
      {name: 'content-import', path: '/api/relational/courses/c/content-v3/import', method: 'POST', cookie: mentorCookie, body: {zipBase64: 'AA=='}},
      {name: 'session-create', path: '/api/relational/courses/c/sessions-v3', method: 'POST', cookie: studentCookie, body: {itemId: 'M01-T01-U02', regulationId: 'ROZEPHYR-REGULATION-3.0'}},
      {name: 'result-import', path: '/api/relational/courses/c/results-v3', method: 'POST', cookie: studentCookie, body: {rawText: '{}'}},
      {name: 'homework-submit', path: '/api/relational/courses/c/items-v3/M01-T01-U01/homework/HW-U01-01/submission', method: 'POST', cookie: studentCookie, body: {answer: 'test'}},
      {name: 'admin-mentors', path: '/api/relational/platform/mentors', method: 'POST', cookie: mentorCookie, body: {id: 'x', username: 'x', displayName: 'x', password: 'x'}},
    ];
    for (const probe of writeProbes) {
      const resp = await httpFetch(`${siteOrigin}${probe.path}`, {
        method: probe.method,
        headers: {
          ...(probe.cookie ? {cookie: probe.cookie} : {}),
          ...(probe.method !== 'GET' ? {origin: siteOrigin, 'content-type': 'application/json'} : {}),
        },
        body: probe.body !== undefined ? JSON.stringify(probe.body) : undefined,
      });
      assert.equal(resp.status, 503, `Expected 503 during maintenance on channel ${probe.name}, got ${resp.status}`);
    }
    const activeNonAdminConns = Number(
      run('docker', ['exec', pgContainer, 'psql', '-X', '-U', 'roze_admin', '-d', 'postgres', '-Atc', "SELECT count(*) FROM pg_stat_activity WHERE datname='rozephyr' AND pid <> pg_backend_pid() AND usename <> 'roze_admin';"]).stdout.trim()
    );
    assert.equal(activeNonAdminConns, 0, 'Zero non-admin DB connections must remain during maintenance freeze');

    run('bash', [path.join(base, 'ops', 'maintenance.sh'), 'unfreeze'], {env: commonOpsEnv});
    assert.equal((await httpFetch(healthUrl)).status, 200);
    console.log('SCENARIO 9 PASS: All HTTP/API/admin/ZIP/homework channels blocked with 503 and 0 active DB connections.');

    // =========================================================================
    // SCENARIO 2: Backup failure before migration -> automatic Case A recovery
    // =========================================================================
    run('docker', ['tag', `rozephyr-cd:${candRev}`, `rozephyr-cd:${badBackupDiskRev}`]);
    createdImages.push(`rozephyr-cd:${badBackupDiskRev}`);
    const failBackupRes = run('bash', [path.join(base, 'ops', 'deploy-receive.sh')], {
      env: {...commonOpsEnv, ROZEPHYR_MINIMUM_FREE_KB: '999999999999', SSH_ORIGINAL_COMMAND: `deploy ${badBackupDiskRev}`},
      input: bundleTarGz,
      allowFail: true,
    });
    assert.notEqual(failBackupRes.status, 0);
    assert.match(failBackupRes.stderr, /Insufficient free disk space for backup/);
    assert.match(failBackupRes.stderr, /Case A rollback completed/);
    assert.equal(fs.readlinkSync(path.join(base, 'current')), oldReleaseDir);
    assert.equal(migrationCount(), 24);
    assert.equal((await httpFetch(healthUrl)).status, 200);
    console.log('SCENARIO 2 PASS: Backup failure cleanly rolled back to baseline 3a69267 with 200 health and schema 025.');

    // =========================================================================
    // SCENARIO 3: Backup restore verification failure -> automatic Case A recovery
    // =========================================================================
    run('docker', ['tag', `rozephyr-cd:${candRev}`, `rozephyr-cd:${badBackupVerifyRev}`]);
    createdImages.push(`rozephyr-cd:${badBackupVerifyRev}`);
    const corruptBackupWrapper = path.join(root, 'corrupt-verify-backup.sh');
    fs.writeFileSync(
      corruptBackupWrapper,
      `#!/usr/bin/env bash\n# Simulates pg_restore verification failure inrozephyr-backup.sh by pointing at non-existent DB user during verify\nROZEPHYR_POSTGRES_DB=nonexistent_db_for_verify exec "${path.join(base, 'ops', 'rozephyr-backup.sh')}" "$@"\n`,
      {mode: 0o700}
    );
    const failVerifyRes = run('bash', [path.join(base, 'ops', 'deploy-receive.sh')], {
      env: {...commonOpsEnv, ROZEPHYR_BACKUP_SCRIPT: corruptBackupWrapper, SSH_ORIGINAL_COMMAND: `deploy ${badBackupVerifyRev}`},
      input: bundleTarGz,
      allowFail: true,
    });
    assert.notEqual(failVerifyRes.status, 0);
    assert.match(failVerifyRes.stderr, /Case A rollback completed/);
    assert.equal(fs.readlinkSync(path.join(base, 'current')), oldReleaseDir);
    assert.equal(migrationCount(), 24);
    assert.equal((await httpFetch(healthUrl)).status, 200);
    console.log('SCENARIO 3 PASS: Backup verification failure aborted before migration and restored 3a69267.');

    // =========================================================================
    // SCENARIO 4: Migration failure (025 -> 028 fails) -> atomic rollback + Case A DB restore
    // =========================================================================
    const failMigRes = run('bash', [path.join(base, 'ops', 'deploy-receive.sh')], {
      env: {...commonOpsEnv, SSH_ORIGINAL_COMMAND: `deploy ${badMigrateRev}`},
      input: bundleTarGz,
      allowFail: true,
    });
    assert.notEqual(failMigRes.status, 0);
    assert.match(failMigRes.stderr, /Case A rollback completed/);
    assert.equal(fs.readlinkSync(path.join(base, 'current')), oldReleaseDir);
    assert.equal(migrationCount(), 24);
    assert.equal((await httpFetch(healthUrl)).status, 200);
    console.log('SCENARIO 4 PASS: Failing 028 migration rolled back and restored verified 025 DB + 3a69267 app.');

    // =========================================================================
    // SCENARIO 5 & 7: App startup failure AFTER 026-028 committed -> Case A DB swap + 3a69267 recovery
    // =========================================================================
    const failAppRes = run('bash', [path.join(base, 'ops', 'deploy-receive.sh')], {
      env: {...commonOpsEnv, SSH_ORIGINAL_COMMAND: `deploy ${badAppStartRev}`},
      input: bundleTarGz,
      allowFail: true,
    });
    assert.notEqual(failAppRes.status, 0);
    assert.match(failAppRes.stderr, /Database rolled back cleanly/);
    assert.match(failAppRes.stderr, /Case A rollback completed/);
    assert.equal(fs.readlinkSync(path.join(base, 'current')), oldReleaseDir);
    assert.equal(migrationCount(), 24, 'Database must be back at 24 migrations (002-025) after post-migration app crash');
    assert.equal((await httpFetch(healthUrl)).status, 200);
    const u02AfterAppRollback = await httpFetch(`${siteOrigin}/api/relational/courses/c/students/s/sessions-v3/PROD-SIM-U02-A1/archive`, {headers: {cookie: studentCookie}});
    assert.equal(u02AfterAppRollback.status, 200);
    assert.equal(crypto.createHash('sha256').update(Buffer.from(await u02AfterAppRollback.arrayBuffer())).digest('hex'), u02ShaHex);
    console.log('SCENARIO 5 & 7 PASS: Post-migration app crash automatically restored 025 DB and baseline 3a69267 app with byte-exact historical session.');

    // =========================================================================
    // SCENARIO 6: Pre-open / health check failure AFTER 028 & app start -> Case A DB swap + 3a69267 recovery
    // =========================================================================
    const failHealthRes = run('bash', [path.join(base, 'ops', 'deploy-receive.sh')], {
      env: {...commonOpsEnv, SSH_ORIGINAL_COMMAND: `deploy ${badHealthRev}`},
      input: bundleTarGz,
      allowFail: true,
    });
    assert.notEqual(failHealthRes.status, 0);
    assert.match(failHealthRes.stderr, /Database rolled back cleanly/);
    assert.match(failHealthRes.stderr, /Case A rollback completed/);
    assert.equal(fs.readlinkSync(path.join(base, 'current')), oldReleaseDir);
    assert.equal(migrationCount(), 24);
    assert.equal((await httpFetch(healthUrl)).status, 200);
    console.log('SCENARIO 6 PASS: Pre-open check failure rolled back 028 -> 025 and restored 3a69267.');

    // =========================================================================
    // SCENARIO 1 & 8: Successful Release (load + deploy) + Historical 3-Session Preservation & Completion
    // =========================================================================
    const savedCandTar = spawnSync('docker', ['save', `rozephyr-cd:${candRev}`], {maxBuffer: 512 * 1024 * 1024});
    assert.equal(savedCandTar.status, 0);
    const loadRes = run('bash', [path.join(base, 'ops', 'deploy-receive.sh')], {
      env: {...commonOpsEnv, SSH_ORIGINAL_COMMAND: `load ${candRev}`},
      input: gzipSync(savedCandTar.stdout, {level: 1}),
    });
    assert.match(loadRes.stdout, new RegExp(`Image loaded: ${candRev}`));

    const deployRes = run('bash', [path.join(base, 'ops', 'deploy-receive.sh')], {
      env: {...commonOpsEnv, SSH_ORIGINAL_COMMAND: `deploy ${candRev}`},
      input: bundleTarGz,
    });
    assert.match(deployRes.stdout, new RegExp(`Deployment successful: ${candRev}`));
    const releaseDumpMatch = deployRes.stdout.match(/\(backup: ([^)]+\.dump)\)/);
    assert.ok(releaseDumpMatch, 'Expected release backup path in deployment output');
    const preReleaseDumpPath = releaseDumpMatch[1];
    assert.equal(fs.existsSync(preReleaseDumpPath), true);
    assert.equal(fs.existsSync(`${preReleaseDumpPath}.sha256`), true);
    assert.equal(fs.existsSync(`${preReleaseDumpPath}.invariants`), true);
    assert.equal(fs.readlinkSync(path.join(base, 'current')), path.join(base, 'releases', candRev));
    assert.equal(migrationCount(), 27);

    // Idempotent re-application check of migrator on already-upgraded 028 schema
    run(
      'docker',
      ['compose', '-p', project, '--env-file', envVpsPath, '-f', path.join(base, 'releases', candRev, 'compose.vps.yaml'), '-f', path.join(base, 'releases', candRev, '.compose-cd.yaml'), 'up', '--no-build', '--no-deps', '--force-recreate', '--exit-code-from', 'migrate', 'migrate'],
      {env: {...process.env, ROZEPHYR_RELEASE_IMAGE: `rozephyr-cd:${candRev}`}}
    );
    assert.equal(migrationCount(), 27);

    // Verify all 3 historical sessions via live Caddy + upgraded candidate app
    const courseResp = await httpFetch(`${siteOrigin}/api/relational/courses/c/students/s/course-v3`, {headers: {cookie: studentCookie}});
    assert.equal(courseResp.status, 200);
    const courseJson = (await courseResp.json()) as any;
    assert.equal(courseJson.enabled, true);
    const u02PlanItem = courseJson.items.find((x: any) => x.id === 'M01-T01-U02');
    assert.equal(u02PlanItem.access.available, true, 'Unfinished 1.0 session U02 must remain available');

    // Re-requesting session for M01-T01-U02 returns existing PROD-SIM-U02-A1 (does NOT overwrite with 1.1!)
    const reIssueResp = await httpFetch(`${siteOrigin}/api/relational/courses/c/sessions-v3`, {
      method: 'POST',
      headers: {cookie: studentCookie, origin: siteOrigin, 'content-type': 'application/json'},
      body: JSON.stringify({itemId: 'M01-T01-U02', regulationId: 'ROZEPHYR-REGULATION-3.0'}),
    });
    assert.equal(reIssueResp.status, 200);
    assert.deepEqual(await reIssueResp.json(), {id: 'PROD-SIM-U02-A1', existing: true});

    const u02ZipAfterUpgrade = Buffer.from(
      await (await httpFetch(`${siteOrigin}/api/relational/courses/c/students/s/sessions-v3/PROD-SIM-U02-A1/archive`, {headers: {cookie: studentCookie}})).arrayBuffer()
    );
    assert.equal(crypto.createHash('sha256').update(u02ZipAfterUpgrade).digest('hex'), u02ShaHex);

    const u01SupersededZip = Buffer.from(
      await (await httpFetch(`${siteOrigin}/api/relational/courses/c/students/s/sessions-v3/PROD-SIM-U01-A1/archive`, {headers: {cookie: studentCookie}})).arrayBuffer()
    );
    assert.equal(crypto.createHash('sha256').update(u01SupersededZip).digest('hex'), u01ShaHex);

    // Submit historical 1.0 report for active Session #3 (PROD-SIM-U02-A1) with 4 HW results + 1 recheck closing Q01 + new U02 homework
    const u02Report = JSON.parse(fs.readFileSync('contracts/rozephyr-v1/examples/result/example_report.json', 'utf8'));
    u02Report.sessionId = 'PROD-SIM-U02-A1';
    u02Report.itemId = 'M01-T01-U02';
    u02Report.itemType = 'lesson';
    u02Report.status = 'completed';
    u02Report.result = {
      earnedScore: 2,
      maxScore: 2,
      questions: [
        {
          questionId: 'Q01',
          result: 'correct',
          pointsAwarded: 2,
          maxPoints: 2,
          feedback: 'Synthetic correct answer.',
        },
      ],
    };
    u02Report.entryControl = {
      homeworkResults: [1, 2, 3, 4].map((idx) => ({
        sourceItemId: 'M01-T01-U01',
        homeworkId: `HW-U01-0${idx}`,
        status: 'checked',
        feedback: `Checked synthetic HW ${idx}`,
      })),
      recheckResults: [
        {
          sourceItemId: 'M01-T01-U01',
          sourceQuestionId: 'Q01',
          status: 'resolved',
          evidence: 'Resolved Q01 accurately',
        },
      ],
    };
    u02Report.knowledgeGaps = [
      {
        gapId: 'M01-T01-U01:Q01',
        description: 'Closed prior gap Q01 with prefixed identifier',
        status: 'resolved',
      },
    ];
    u02Report.nextContext = {
      homework: [
        {
          homeworkId: 'HW-U02-01',
          title: 'Post-upgrade HW 1',
          description: 'Solve post-upgrade problem 1',
        },
      ],
      mandatoryRechecks: [],
    };

    const submitU02Resp = await httpFetch(`${siteOrigin}/api/relational/courses/c/results-v3`, {
      method: 'POST',
      headers: {cookie: studentCookie, origin: siteOrigin, 'content-type': 'application/json'},
      body: JSON.stringify({rawText: JSON.stringify(u02Report)}),
    });
    const submitU02Json = (await submitU02Resp.json()) as any;
    assert.equal(submitU02Resp.status, 200, JSON.stringify(submitU02Json));
    assert.deepEqual(submitU02Json, {id: 'PROD-SIM-U02-A1', duplicate: false});

    // Duplicate replay check
    const dupU02Resp = await httpFetch(`${siteOrigin}/api/relational/courses/c/results-v3`, {
      method: 'POST',
      headers: {cookie: studentCookie, origin: siteOrigin, 'content-type': 'application/json'},
      body: JSON.stringify({rawText: JSON.stringify(u02Report)}),
    });
    assert.equal(dupU02Resp.status, 200);
    assert.deepEqual(await dupU02Resp.json(), {id: 'PROD-SIM-U02-A1', duplicate: true});

    // Submit new 1.1 student homework answer on HW-U02-01
    const hwSubResp = await httpFetch(`${siteOrigin}/api/relational/courses/c/items-v3/M01-T01-U02/homework/HW-U02-01/submission`, {
      method: 'POST',
      headers: {cookie: studentCookie, origin: siteOrigin, 'content-type': 'application/json'},
      body: JSON.stringify({answer: 'Post-release student homework answer that MUST NOT be lost'}),
    });
    assert.equal(hwSubResp.status, 200);
    console.log('SCENARIO 1 & 8 PASS: Successful release 025->028, all 3 sessions preserved, U02 1.0 report accepted (closing U01:Q01), and post-release 1.1 homework submitted.');

    // =========================================================================
    // SCENARIO 10: Post-write incident (Case B) — refuses destructive pre-release restore & preserves new data
    // =========================================================================
    const refusedRestore = run('bash', [path.join(base, 'ops', 'maintenance.sh'), 'restore-preopen', preReleaseDumpPath], {
      env: commonOpsEnv,
      allowFail: true,
    });
    assert.equal(refusedRestore.status, 2);
    assert.match(refusedRestore.stderr, /REFUSED \(Case B\): Database contains post-backup changes/);

    // Verify new data is STILL intact in PostgreSQL and was NOT overwritten
    const postWriteCounts = run(
      'docker',
      ['exec', pgContainer, 'psql', '-X', '-U', 'roze_admin', '-d', 'rozephyr', '-Atc', "SELECT (SELECT count(*) FROM v3_reports) || '|' || (SELECT count(*) FROM v3_homework_submissions) || '|' || (SELECT status FROM v3_knowledge_gaps WHERE id='Q01');"]
    ).stdout.trim();
    assert.equal(postWriteCounts, '2|1|resolved');

    // Execute Case B incident freeze: stops writes, saves logs, captures verified post-incident backup containing new data
    const caseBFreeze = run('bash', [path.join(base, 'ops', 'maintenance.sh'), 'freeze', 'caseb-drill'], {env: commonOpsEnv});
    assert.match(caseBFreeze.stdout, /Release backup created and restored successfully: .*freeze-caseb-drill\.dump/);
    assert.equal((await httpFetch(healthUrl)).status, 503);

    const caseBDumpMatch = caseBFreeze.stdout.match(/Release backup created and restored successfully: ([^\s]+\.dump)/);
    assert.ok(caseBDumpMatch);
    const caseBDumpPath = caseBDumpMatch[1];

    // Independently restore the Case B post-incident dump into a separate verification DB and confirm new student answer is preserved
    run('docker', ['exec', pgContainer, 'createdb', '-U', 'roze_admin', 'caseb_independent_check']);
    run(
      'docker',
      ['exec', '-i', pgContainer, 'pg_restore', '-U', 'roze_admin', '-d', 'caseb_independent_check', '--no-owner', '--no-privileges', '--exit-on-error', '--single-transaction'],
      {input: fs.readFileSync(caseBDumpPath)}
    );
    const preservedAnswer = run(
      'docker',
      ['exec', pgContainer, 'psql', '-X', '-U', 'roze_admin', '-d', 'caseb_independent_check', '-Atc', 'SELECT answer FROM v3_homework_submissions;']
    ).stdout.trim();
    assert.equal(preservedAnswer, 'Post-release student homework answer that MUST NOT be lost');
    run('docker', ['exec', pgContainer, 'dropdb', '-U', 'roze_admin', 'caseb_independent_check']);

    // Simulate fix-forward unfreeze and confirm service resumes with all new data intact
    run('bash', [path.join(base, 'ops', 'maintenance.sh'), 'unfreeze'], {env: commonOpsEnv});
    assert.equal((await httpFetch(healthUrl)).status, 200);
    const overviewAfterCaseB = (await (await httpFetch(`${siteOrigin}/api/relational/courses/c/students/s/overview-v3`, {headers: {cookie: studentCookie}})).json()) as any;
    assert.equal(overviewAfterCaseB.reports.length, 2);
    const savedHw = overviewAfterCaseB.homework.find((h: any) => h.id === 'HW-U02-01');
    assert.equal(savedHw.submission_answer, 'Post-release student homework answer that MUST NOT be lost');
    console.log('SCENARIO 10 PASS: Case B refused destructive pre-release restore, captured verified post-incident backup + logs, and preserved 100% of post-release student data.');
  } finally {
    try {
      spawnSync(
        'docker',
        ['compose', '-p', project, '--env-file', envVpsPath, '-f', path.join(base, 'releases', oldRev, 'compose.vps.yaml'), 'down', '-v', '--remove-orphans'],
        {stdio: 'ignore'}
      );
      for (const img of createdImages) {
        spawnSync('docker', ['rmi', '-f', img], {stdio: 'ignore'});
      }
      fs.rmSync(root, {recursive: true, force: true});
    } catch {
      // Never mask test result with cleanup errors
    }
  }
});
