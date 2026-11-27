import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import {parse} from 'dotenv';
import pg from 'pg';
import JSZip from 'jszip';
import {spawn, type ChildProcess} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium} from 'playwright';
import {applyRelationalMigrations} from '../src/server/relational-migrations';
import {configureRelationalRuntimeRole} from '../src/server/relational-permissions';
import {createCourse, enrollStudent} from '../src/server/repositories/courses';
import {createAccountSession} from '../src/server/repositories/sessions';

test('browser: mentor v3 workspace navigates lessons/topics/modules, downloads session & content zips, and edits plan safely', {timeout: 120_000}, async () => {
  const c = parse(fs.readFileSync('.env.postgres'));
  const host = process.env.NEXUS_TEST_POSTGRES_HOST || '127.0.0.1';
  const pgPort = process.env.NEXUS_TEST_POSTGRES_PORT || '55432';
  const prefix = `postgresql://${encodeURIComponent(c.POSTGRES_USER)}:${encodeURIComponent(c.POSTGRES_PASSWORD)}@${host}:${pgPort}/`;
  const admin = new pg.Client({connectionString: prefix + encodeURIComponent(c.POSTGRES_DB)});
  await admin.connect();

  const suffix = crypto.randomBytes(5).toString('hex');
  const dbName = `nexus_mws_ui_${suffix}`;
  const role = `nexus_mwsui_r_${suffix}`;
  const password = crypto.randomBytes(32).toString('base64url');
  await admin.query(`CREATE DATABASE "${dbName}"`);

  const pool = new pg.Pool({connectionString: prefix + dbName});
  const db = await pool.connect();
  let server: ChildProcess | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;

  try {
    await applyRelationalMigrations(db);
    await db.query("INSERT INTO platform_accounts(id,username,display_name) VALUES('mentor','mentor','Mentor'),('student','student','Student')");
    await db.query("INSERT INTO platform_account_roles(account_id,role) VALUES('mentor','mentor'),('student','student')");
    await createCourse(db, 'mentor', 'course1', 'Кабинет ментора V3');
    await enrollStudent(db, 'mentor', 'course1', 'student', 'mentor');

    const mentorToken = await createAccountSession(db, 'mentor');
    const studentToken = await createAccountSession(db, 'student');
    await configureRelationalRuntimeRole(db, role, password);
    db.release();

    // Prepare synthetic package with 2 lessons + control work + regulation
    const pack = await JSZip.loadAsync(fs.readFileSync('contracts/rozephyr-v1/examples/content/example_content.zip'));
    const manifest = JSON.parse(await pack.file('manifest.json')!.async('string'));
    manifest.formatVersion = '1.1';
    const lessonTemplate = JSON.parse(await pack.file('entities/lesson.json')!.async('string'));
    const add = (id: string, kind: string, value: any) => {
      manifest.entries.push({id, kind, path: `entities/${id}.json`});
      pack.file(`entities/${id}.json`, JSON.stringify(value));
    };
    add('REG-3', 'regulation', {
      id: 'REG-3',
      kind: 'regulation',
      title: 'Регламент 3.0',
      version: 1,
      status: 'draft',
      content: {textPath: 'texts/reg.md'},
    });
    pack.file('texts/reg.md', 'Регламент для браузерного теста ментора.');
    add('M01-T01-U02', 'lesson', {...lessonTemplate, id: 'M01-T01-U02', title: 'Второе занятие темы'});
    add('BANK-1', 'assessment_bank', {
      id: 'BANK-1',
      kind: 'assessment_bank',
      title: 'Банк КР',
      version: 1,
      status: 'draft',
      moduleId: 'M01',
      content: {
        tickets: [
          {ticketId: 'TICKET-A', topicId: 'M01-T01', theory1: 'Теория А1', theory2: 'Теория А2', practical: 'Задача А'},
          {ticketId: 'TICKET-B', topicId: 'M01-T01', theory1: 'Теория Б1', theory2: 'Теория Б2', practical: 'Задача Б'},
        ],
      },
    });
    add('M01-KR01', 'control_work', {
      id: 'M01-KR01',
      kind: 'control_work',
      title: 'Рубежная контрольная 1',
      version: 1,
      status: 'draft',
      moduleId: 'M01',
      topicIds: ['M01-T01'],
      content: {assessmentBankId: 'BANK-1', rubric: {maxScore: 10}, blocksNext: true},
    });
    const plan = JSON.parse(await pack.file('curriculum-plan.json')!.async('string'));
    plan.items = [
      {id: 'M01-T01-U01', kind: 'lesson', position: 1, required: true, blocksNext: false, topicIds: ['M01-T01']},
      {id: 'M01-T01-U02', kind: 'lesson', position: 2, required: true, blocksNext: false, topicIds: ['M01-T01']},
      {id: 'M01-KR01', kind: 'control_work', position: 3, required: true, blocksNext: true, topicIds: ['M01-T01']},
    ];
    pack.file('curriculum-plan.json', JSON.stringify(plan));
    pack.file('manifest.json', JSON.stringify(manifest));
    const packageBuf = await pack.generateAsync({type: 'nodebuffer'});

    const port = 22000 + Math.floor(Math.random() * 15000);
    const base = `http://127.0.0.1:${port}`;
    const runtime = `postgresql://${encodeURIComponent(role)}:${encodeURIComponent(password)}@${host}:${pgPort}/${dbName}`;
    server = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
      env: {...process.env, PORT: String(port), NODE_ENV: 'production', NEXUS_STORAGE: 'relational', NEXUS_RELATIONAL_DATABASE_URL: runtime},
      stdio: 'pipe',
    });
    for (let i = 0; i < 200; i++) {
      if (server.exitCode !== null) throw new Error('Сервер остановился.');
      try {
        if ((await fetch(base + '/api/health')).ok) break;
      } catch {}
      await delay(100);
    }

    browser = await chromium.launch({headless: true});
    const mentorCtx = await browser.newContext({viewport: {width: 1440, height: 900}});
    await mentorCtx.addCookies([{name: 'rozephyr_relational_session', value: mentorToken, url: base}]);
    const page = await mentorCtx.newPage();

    await page.goto(base + '/mentor');
    await page.getByRole('button', {name: 'Мои курсы', exact: true}).click();
    await page.getByRole('button', {name: /Кабинет ментора V3/}).click();

    // Confusing legacy "Материалы курса" block is hidden on V3 course
    assert.equal(await page.getByText('Материалы курса', {exact: true}).count(), 0);

    // Two-step upload: select -> preview -> cancel -> select -> confirm
    await page.getByText('Загрузить учебный пакет').click();
    await page.getByRole('button', {name: 'Выбрать ZIP-архив'}).waitFor();
    await page.getByLabel('ZIP-пакет').setInputFiles({name: 'm01.zip', mimeType: 'application/zip', buffer: packageBuf});
    await page.getByText(/Предпросмотр пакета/).waitFor();
    await page.getByRole('button', {name: 'Отмена'}).click();
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM v3_content_entities')).rows[0].n, 0);

    await page.getByLabel('ZIP-пакет').setInputFiles({name: 'm01.zip', mimeType: 'application/zip', buffer: packageBuf});
    await page.getByRole('button', {name: 'Загрузить и опубликовать'}).click();
    await page.getByText(/Пакет загружен и опубликован/).waitFor();

    // Module-scoped export directly from Course view
    const [modDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', {name: 'Скачать модуль M01'}).click(),
    ]);
    assert.equal(modDownload.suggestedFilename(), 'rozephyr-module-M01.zip');

    // Interactive tree: click Module -> Topic -> Lesson
    const tree = page.getByRole('navigation', {name: 'Модули, темы и занятия'});
    await tree.locator('summary').filter({hasText: 'M01 ·'}).click();
    await page.getByRole('button', {name: 'Скачать архив модуля (Content ZIP)'}).waitFor();

    await tree.locator('summary').filter({hasText: 'M01-T01 ·'}).click();
    const [topicDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', {name: 'Скачать архив темы (Content ZIP)'}).click(),
    ]);
    assert.equal(topicDownload.suggestedFilename(), 'rozephyr-topic-M01-T01.zip');

    // Click lesson M01-T01-U01 in tree and download student-equivalent Session ZIP + source Content ZIP
    await tree.getByRole('button', {name: /M01-T01-U01 ·/}).click();
    await page.getByRole('heading', {name: /M01-T01-U01 ·/}).waitFor();
    const [sessionDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', {name: 'Скачать архив занятия (Session ZIP)'}).click(),
    ]);
    assert.equal(sessionDownload.suggestedFilename(), 'session-M01-T01-U01.zip');
    const sessionZip = await JSZip.loadAsync(fs.readFileSync((await sessionDownload.path())!));
    assert.equal(await sessionZip.file('regulation.md')!.async('string'), 'Регламент для браузерного теста ментора.');
    // Confirm read-only preview did NOT pollute v3_sessions
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM v3_sessions')).rows[0].n, 0);

    // Step through items using "Следующее" button -> M01-T01-U02 -> M01-KR01
    await page.getByRole('button', {name: 'Следующее'}).click();
    await page.getByRole('heading', {name: /M01-T01-U02 · Второе занятие темы/}).waitFor();

    // Remove M01-T01-U02 from plan via UI
    await page.getByRole('button', {name: 'Убрать из учебного плана'}).click();
    await page.getByText(/убран из активного учебного плана/).waitFor();

    // Verify student only sees U01 and KR01
    const studentCtx = await browser.newContext({viewport: {width: 1440, height: 900}});
    await studentCtx.addCookies([{name: 'rozephyr_relational_session', value: studentToken, url: base}]);
    const sp = await studentCtx.newPage();
    await sp.goto(base + '/dashboard');
    await sp.getByRole('button', {name: 'Перейти к занятиям'}).click();
    assert.equal(await sp.getByRole('button', {name: /M01-T01-U02/}).count(), 0);

    // Mentor re-adds M01-T01-U02 to plan and inspects M01-KR01 ticket B
    await page.getByRole('button', {name: 'Добавить в учебный план'}).click();
    await page.getByText(/добавлен в учебный план/).waitFor();

    await tree.getByRole('button', {name: /M01-KR01 ·/}).click();
    await page.getByLabel('Билет для проверочного архива').selectOption('TICKET-B');
    const [krSessionDl] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', {name: 'Скачать архив занятия (Session ZIP)'}).click(),
    ]);
    const krZip = await JSZip.loadAsync(fs.readFileSync((await krSessionDl.path())!));
    assert.match(await krZip.file('assessment/assignment.md')!.async('string'), /# Билет TICKET-B/);

    // Reload student page -> expand module & topic -> M01-T01-U02 is back!
    await sp.reload();
    await sp.getByText('M01 ·', {exact: false}).first().click();
    await sp.getByText('M01-T01 ·', {exact: false}).first().click();
    await sp.getByRole('button', {name: /M01-T01-U02/}).waitFor();

    // Responsive overflow check (desktop & mobile)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    await page.setViewportSize({width: 390, height: 844});
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);

    await studentCtx.close();
    await mentorCtx.close();
  } finally {
    try {
      db.release();
    } catch {}
    if (browser) await browser.close();
    if (server && server.exitCode === null) {
      const done = new Promise((resolve) => server!.once('exit', resolve));
      server.kill('SIGTERM');
      await done;
    }
    await pool.end();
    await admin.query(`DROP DATABASE "${dbName}"`);
    await admin.query(`DROP ROLE IF EXISTS "${role}"`);
    await admin.end();
  }
});
