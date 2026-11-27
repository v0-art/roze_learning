import {test} from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import {parse} from 'dotenv';
import pg from 'pg';
import JSZip from 'jszip';
import {applyRelationalMigrations} from '../src/server/relational-migrations';
import {configureRelationalRuntimeRole} from '../src/server/relational-permissions';
import {AccessDenied, addMentorToCourse, createCourse, enrollStudent} from '../src/server/repositories/courses';
import {exportV3Content, importV3Content} from '../src/server/repositories/v3-content';
import {
  previewMentorV3Session,
  readV3EntityDetail,
  readV3MentorWorkspace,
  removeV3PlanItem,
  updateV3ModuleInCourse,
  updateV3TopicInPlan,
  upsertV3PlanItem,
} from '../src/server/repositories/v3-mentor-workspace';
import {createV3Session, readV3StudentCourse, readV3StudentOverview} from '../src/server/repositories/v3-sessions';
import {submitV3Result} from '../src/server/repositories/v3-reports';
import {readV3Graph} from '../src/server/repositories/v3-graph';
import {readV3Content, validateV3} from '../src/server/v3-contracts';

test('mentor v3 workspace: runtime permissions, scoped exports, read-only session preview, plan/topic/module management & student history preservation', {timeout: 90_000}, async () => {
  const c = parse(fs.readFileSync(process.env.NEXUS_TEST_POSTGRES_CONFIG || '.env.postgres'));
  const host = process.env.NEXUS_TEST_POSTGRES_HOST || '127.0.0.1';
  const port = process.env.NEXUS_TEST_POSTGRES_PORT || '55432';
  const adminPrefix = `postgresql://${encodeURIComponent(c.POSTGRES_USER)}:${encodeURIComponent(c.POSTGRES_PASSWORD)}@${host}:${port}/`;
  const admin = new pg.Client({connectionString: adminPrefix + encodeURIComponent(c.POSTGRES_DB)});
  await admin.connect();

  const suffix = crypto.randomBytes(5).toString('hex');
  const dbName = `nexus_mentor_ws_${suffix}`;
  const roleName = `nexus_mws_r_${suffix}`;
  const rolePass = crypto.randomBytes(32).toString('base64url');
  await admin.query(`CREATE DATABASE "${dbName}"`);

  const adminPool = new pg.Pool({connectionString: adminPrefix + dbName});
  const setupDb = await adminPool.connect();
  let appPool: pg.Pool | undefined;

  try {
    await applyRelationalMigrations(setupDb);
    await setupDb.query(
      "INSERT INTO platform_accounts(id, username, display_name) VALUES ('m_owner','m_owner','Owner Mentor'), ('m_review','m_review','Review Mentor'), ('m_outsider','m_outsider','Outsider'), ('s1','s1','Student 1')"
    );
    await setupDb.query(
      "INSERT INTO platform_account_roles(account_id, role) VALUES ('m_owner','mentor'), ('m_review','mentor'), ('m_outsider','mentor'), ('s1','student')"
    );
    await createCourse(setupDb, 'm_owner', 'c1', 'Mentor Workspace Course');
    await addMentorToCourse(setupDb, 'm_owner', 'c1', 'm_review'); // can_review=true, can_manage_content=false
    await enrollStudent(setupDb, 'm_owner', 'c1', 's1', 'm_owner');

    await configureRelationalRuntimeRole(setupDb, roleName, rolePass);
    setupDb.release();

    const runtimeUrl = `postgresql://${encodeURIComponent(roleName)}:${encodeURIComponent(rolePass)}@${host}:${port}/${dbName}`;
    appPool = new pg.Pool({connectionString: runtimeUrl});
    const db = await appPool.connect();

    try {
      // Build a synthetic 2-topic + control_work + exam package for M01 (Contract 1.1)
      const basePack = await JSZip.loadAsync(fs.readFileSync('contracts/rozephyr-v1/examples/content/example_content.zip'));
      const manifest = JSON.parse(await basePack.file('manifest.json')!.async('string'));
      manifest.formatVersion = '1.1';

      const lessonTemplate = JSON.parse(await basePack.file('entities/lesson.json')!.async('string'));
      const topicTemplate = JSON.parse(await basePack.file('entities/topic.json')!.async('string'));
      const addEntity = (id: string, kind: string, value: any) => {
        manifest.entries.push({id, kind, path: `entities/${id}.json`});
        basePack.file(`entities/${id}.json`, JSON.stringify(value));
      };

      addEntity('REG-3', 'regulation', {
        id: 'REG-3',
        kind: 'regulation',
        title: 'Регламент 3.0',
        version: 1,
        status: 'draft',
        content: {textPath: 'texts/reg.md'},
      });
      basePack.file('texts/reg.md', 'Текст регламента 3.0 для проверки.');

      addEntity('M01-T02', 'topic', {...topicTemplate, id: 'M01-T02', title: 'Вторая тема', content: {position: 2, description: 'Описание Т2'}});
      addEntity('M01-T01-U02', 'lesson', {...lessonTemplate, id: 'M01-T01-U02', title: 'Урок 1.2', topicIds: ['M01-T01']});
      addEntity('M01-T02-U01', 'lesson', {...lessonTemplate, id: 'M01-T02-U01', title: 'Урок 2.1', topicIds: ['M01-T02']});
      addEntity('M01-BANK', 'assessment_bank', {
        id: 'M01-BANK',
        kind: 'assessment_bank',
        title: 'Банк аттестации M01',
        version: 1,
        status: 'draft',
        moduleId: 'M01',
        content: {
          tickets: [
            {ticketId: 'T-01', topicId: 'M01-T01', theory1: 'Вопрос 1А', theory2: 'Вопрос 2А', practical: 'Практика А'},
            {ticketId: 'T-02', topicId: 'M01-T02', theory1: 'Вопрос 1Б', theory2: 'Вопрос 2Б', practical: 'Практика Б'},
          ],
        },
      });
      addEntity('M01-KR01', 'control_work', {
        id: 'M01-KR01',
        kind: 'control_work',
        title: 'Контрольная работа 1',
        version: 1,
        status: 'draft',
        moduleId: 'M01',
        topicIds: ['M01-T01', 'M01-T02'],
        content: {assessmentBankId: 'M01-BANK', rubric: {maxScore: 10}, blocksNext: true},
      });

      const plan = JSON.parse(await basePack.file('curriculum-plan.json')!.async('string'));
      plan.items = [
        {id: 'M01-T01-U01', kind: 'lesson', position: 1, required: true, blocksNext: false, topicIds: ['M01-T01']},
        {id: 'M01-T01-U02', kind: 'lesson', position: 2, required: true, blocksNext: false, topicIds: ['M01-T01']},
        {id: 'M01-T02-U01', kind: 'lesson', position: 3, required: true, blocksNext: false, topicIds: ['M01-T02']},
        {id: 'M01-KR01', kind: 'control_work', position: 4, required: true, blocksNext: true, topicIds: ['M01-T01', 'M01-T02']},
      ];
      basePack.file('curriculum-plan.json', JSON.stringify(plan));
      basePack.file('manifest.json', JSON.stringify(manifest));

      const m01Bytes = await basePack.generateAsync({type: 'nodebuffer'});
      await importV3Content(db, 'm_owner', 'c1', m01Bytes.toString('base64'), undefined, true);

      // 1. Permission boundaries
      await assert.rejects(readV3MentorWorkspace(db, 's1', 'c1'), AccessDenied);
      await assert.rejects(readV3MentorWorkspace(db, 'm_outsider', 'c1'), AccessDenied);

      const reviewWs = await readV3MentorWorkspace(db, 'm_review', 'c1');
      assert.equal(reviewWs.canManageContent, false);
      assert.equal(reviewWs.modules.length, 1);
      assert.equal(reviewWs.items.length, 4);

      const reviewDetail = await readV3EntityDetail(db, 'm_review', 'c1', 'M01-KR01');
      assert.equal(reviewDetail.tickets.length, 2);

      // Co-mentor without can_manage_content CANNOT mutate plan
      await assert.rejects(removeV3PlanItem(db, 'm_review', 'c1', 'M01-T01-U02'), AccessDenied);
      await assert.rejects(upsertV3PlanItem(db, 'm_review', 'c1', {itemId: 'M01-T01-U02'}), AccessDenied);

      // 2. Read-only Mentor Session ZIP preview (including lesson 1 instruction + 1.1 noPractice + control ticket selection)
      const sessionCountBefore = (await db.query('SELECT count(*)::int AS n FROM v3_sessions')).rows[0].n;
      assert.equal(sessionCountBefore, 0);

      const lessonPreview = await previewMentorV3Session(db, 'm_review', 'c1', 'M01-T01-U01');
      const lessonZip = await JSZip.loadAsync(lessonPreview.bytes);
      const lessonManifest = JSON.parse(await lessonZip.file('manifest.json')!.async('string'));
      validateV3('session-manifest-1.1.schema.json', lessonManifest);
      assert.equal(lessonManifest.itemId, 'M01-T01-U01');
      const startHere = await lessonZip.file('START_HERE.md')!.async('string');
      assert.match(startHere, /не создавайте отдельную практическую работу/);

      const krPreview = await previewMentorV3Session(db, 'm_owner', 'c1', 'M01-KR01', {ticketId: 'T-02'});
      const krZip = await JSZip.loadAsync(krPreview.bytes);
      const assignmentMd = await krZip.file('assessment/assignment.md')!.async('string');
      assert.match(assignmentMd, /# Билет T-02/);
      assert.match(assignmentMd, /Вопрос 1Б/);

      // Zero sessions written to v3_sessions!
      assert.equal((await db.query('SELECT count(*)::int AS n FROM v3_sessions')).rows[0].n, 0);

      // 3. Scoped Content ZIP exports (module, topic, item, control_work+bank) & round-trip import
      const modExport = await exportV3Content(db, 'm_owner', 'c1', undefined, {scope: 'module', targetId: 'M01'});
      const modParsed = await readV3Content(modExport);
      assert.equal(modParsed.manifest.scope, 'module');
      assert.equal(modParsed.manifest.formatVersion, '1.1');
      assert.ok((await importV3Content(db, 'm_owner', 'c1', modExport.toString('base64'))).changes.every((x) => x.action === 'unchanged'));

      const topicExport = await exportV3Content(db, 'm_owner', 'c1', undefined, {scope: 'topic', targetId: 'M01-T01'});
      const topicParsed = await readV3Content(topicExport);
      assert.equal(topicParsed.manifest.scope, 'topic');
      assert.deepEqual(
        topicParsed.entries.map((e) => e.id).sort(),
        ['M01-T01', 'M01-T01-U01', 'M01-T01-U02']
      );
      assert.ok((await importV3Content(db, 'm_owner', 'c1', topicExport.toString('base64'))).changes.every((x) => x.action === 'unchanged'));

      const itemExport = await exportV3Content(db, 'm_owner', 'c1', undefined, {scope: 'item', targetId: 'M01-T01-U01'});
      const itemParsed = await readV3Content(itemExport);
      assert.equal(itemParsed.manifest.scope, 'item');
      assert.deepEqual(itemParsed.entries.map((e) => e.id), ['M01-T01-U01']);

      const krExport = await exportV3Content(db, 'm_owner', 'c1', undefined, {scope: 'item', targetId: 'M01-KR01'});
      const krParsed = await readV3Content(krExport);
      assert.deepEqual(krParsed.entries.map((e) => e.id).sort(), ['M01-BANK', 'M01-KR01']);

      // 4. Student completes Lesson 1 -> creates real session, report, homework, and gap
      const sSession = await createV3Session(db, 's1', 'c1', 'M01-T01-U01', 'REG-3');
      const report = JSON.parse(fs.readFileSync('contracts/rozephyr-v1/examples/result/example_report.json', 'utf8'));
      report.formatVersion = '1.1';
      report.sessionId = sSession.id;
      await submitV3Result(db, 's1', 'c1', Buffer.from(JSON.stringify(report), 'utf8'));

      // 5. Mentor removes M01-T01-U01 (which has student history!) and M01-T01-U02, reorders, and restores
      await removeV3PlanItem(db, 'm_owner', 'c1', 'M01-T01-U01');
      const studentCourseAfterRemove = await readV3StudentCourse(db, 's1', 'c1', 's1');
      assert.deepEqual(
        studentCourseAfterRemove.items.map((i: any) => i.id),
        ['M01-T01-U02', 'M01-T02-U01', 'M01-KR01']
      );
      // Historical student overview MUST remain 100% intact!
      const studentOverview = await readV3StudentOverview(db, 's1', 'c1', 's1');
      assert.equal(studentOverview.reports.length, 1);
      assert.equal(studentOverview.homework.length, 1);
      assert.equal(studentOverview.gaps.length, 1);

      // Re-add M01-T01-U01 at position 1 and toggle M01-T01-U02 optional
      await upsertV3PlanItem(db, 'm_owner', 'c1', {itemId: 'M01-T01-U01', position: 1});
      await upsertV3PlanItem(db, 'm_owner', 'c1', {itemId: 'M01-T01-U02', position: 3, required: false});
      const reordered = await readV3StudentCourse(db, 's1', 'c1', 's1');
      assert.deepEqual(
        reordered.items.map((i: any) => [i.id, i.required]),
        [
          ['M01-T01-U01', true],
          ['M01-T02-U01', true],
          ['M01-T01-U02', false],
          ['M01-KR01', true],
        ]
      );

      // 6. Topic exclude & include
      await updateV3TopicInPlan(db, 'm_owner', 'c1', 'M01-T02', 'exclude');
      const withoutT02 = await readV3StudentCourse(db, 's1', 'c1', 's1');
      assert.equal(withoutT02.items.some((i: any) => i.id === 'M01-T02-U01'), false);
      assert.equal(withoutT02.items.some((i: any) => i.id === 'M01-KR01'), true);

      await updateV3TopicInPlan(db, 'm_owner', 'c1', 'M01-T02', 'include');
      const withT02Again = await readV3StudentCourse(db, 's1', 'c1', 's1');
      assert.equal(withT02Again.items.some((i: any) => i.id === 'M01-T02-U01'), true);

      // 7. Second module M02: auto unique position, move order, exclude & restore
      const m02Pack = await JSZip.loadAsync(fs.readFileSync('contracts/rozephyr-v1/examples/content/example_content.zip'));
      for (const f of ['manifest.json', 'entities/module.json', 'entities/topic.json', 'entities/lesson.json', 'curriculum-plan.json']) {
        m02Pack.file(f, (await m02Pack.file(f)!.async('string')).replaceAll('M01', 'M02'));
      }
      const m02Mod = JSON.parse(await m02Pack.file('entities/module.json')!.async('string'));
      m02Mod.content.position = 2;
      m02Pack.file('entities/module.json', JSON.stringify(m02Mod));
      // Set M01 position too via module action
      await importV3Content(db, 'm_owner', 'c1', (await m02Pack.generateAsync({type: 'nodebuffer'})).toString('base64'), undefined, false);
      await updateV3ModuleInCourse(db, 'm_owner', 'c1', 'M02', {action: 'include'});
      assert.deepEqual((await readV3StudentCourse(db, 's1', 'c1', 's1')).modules.map((m: any) => m.id), ['M01', 'M02']);

      await updateV3ModuleInCourse(db, 'm_owner', 'c1', 'M02', {action: 'move', direction: 'up'});
      assert.deepEqual((await readV3StudentCourse(db, 's1', 'c1', 's1')).modules.map((m: any) => m.id), ['M02', 'M01']);

      await updateV3ModuleInCourse(db, 'm_owner', 'c1', 'M02', {action: 'exclude'});
      assert.deepEqual((await readV3StudentCourse(db, 's1', 'c1', 's1')).modules.map((m: any) => m.id), ['M01']);
      assert.deepEqual((await readV3Graph(db, 's1', 'c1')).modules.map((m: any) => m.id), ['M01']);

      await updateV3ModuleInCourse(db, 'm_owner', 'c1', 'M02', {action: 'include'});
      assert.equal((await readV3StudentCourse(db, 's1', 'c1', 's1')).modules.length, 2);
    } finally {
      db.release();
    }
  } finally {
    if (appPool) await appPool.end();
    await adminPool.end();
    await admin.query(`DROP DATABASE "${dbName}"`);
    await admin.query(`DROP ROLE IF EXISTS "${roleName}"`);
    await admin.end();
  }
});
