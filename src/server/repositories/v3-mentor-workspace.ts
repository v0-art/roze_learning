import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';
import type {PoolClient} from 'pg';
import {AccessDenied, requireMentor} from './courses';
import {contentHash, validateV3} from '../v3-contracts';
import {DEFAULT_FIRST_LESSON_INSTRUCTION} from '../first-lesson-instruction';
import {readV3Plan} from './v3-sessions';

const invalid = (message: string) => Object.assign(new Error(message), {code: 'INVALID_INPUT'});
const missing = (message: string) => Object.assign(new Error(message), {code: 'NOT_FOUND'});
const ITEM_KINDS = ['lesson', 'remedial', 'control_work', 'exam'] as const;

export async function requireCourseMentorRead(db: PoolClient, actorId: string, courseId: string): Promise<{canManageContent: boolean}> {
  const res = await db.query(
    `SELECT cm.can_manage_content
     FROM course_mentors cm
     JOIN platform_accounts a ON a.id = cm.mentor_id
     JOIN platform_account_roles role ON role.account_id = a.id AND role.role = 'mentor' AND role.enabled
     WHERE cm.course_id = $1
       AND cm.mentor_id = $2
       AND a.active
       AND a.archived_at IS NULL
       AND (cm.can_manage_content OR cm.can_review OR cm.can_manage_students OR cm.can_manage_mentors)`,
    [courseId, actorId]
  );
  if (!res.rowCount) throw new AccessDenied();
  return {canManageContent: Boolean(res.rows[0].can_manage_content)};
}

type EntityRow = {
  id: string;
  kind: string;
  published_revision: number | null;
  latest_revision: number;
  active_revision: number;
  content: any;
  assets: Record<string, string>;
  content_contract_version: string;
  latest_content: any;
  latest_assets: Record<string, string>;
  latest_sha256: Buffer;
  latest_contract_version: string;
};

async function loadCourseEntities(db: PoolClient, courseId: string): Promise<EntityRow[]> {
  const res = await db.query(
    `SELECT
       e.id,
       e.kind,
       e.published_revision,
       latest.revision AS latest_revision,
       active.revision AS active_revision,
       active.content AS content,
       active.assets AS assets,
       active.content_contract_version AS content_contract_version,
       latest.content AS latest_content,
       latest.assets AS latest_assets,
       latest.content_sha256 AS latest_sha256,
       latest.content_contract_version AS latest_contract_version
     FROM v3_content_entities e
     JOIN LATERAL (
       SELECT revision, content, assets, content_sha256, content_contract_version
       FROM v3_content_revisions
       WHERE course_id = e.course_id AND entity_id = e.id
       ORDER BY revision DESC
       LIMIT 1
     ) latest ON true
     JOIN LATERAL (
       SELECT revision, content, assets, content_contract_version
       FROM v3_content_revisions
       WHERE course_id = e.course_id
         AND entity_id = e.id
         AND revision = COALESCE(e.published_revision, latest.revision)
       LIMIT 1
     ) active ON true
     WHERE e.course_id = $1
     ORDER BY e.id`,
    [courseId]
  );
  return res.rows;
}

export async function readV3MentorWorkspace(db: PoolClient, actorId: string, courseId: string) {
  await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    const {canManageContent} = await requireCourseMentorRead(db, actorId, courseId);
    const meta = (
      await db.query(
        `SELECT
           EXISTS(SELECT 1 FROM course_lessons WHERE course_id = $1) AS has_legacy_lessons,
           (SELECT count(*)::int FROM course_library_files WHERE course_id = $1 AND archived_at IS NULL) AS legacy_files`,
        [courseId]
      )
    ).rows[0];

    const rows = await loadCourseEntities(db, courseId);
    const contractVersions = [...new Set(rows.map((r) => r.latest_contract_version))].sort();

    const plansByModule = new Map<string, EntityRow>();
    for (const row of rows.filter((r) => r.kind === 'curriculum_plan')) {
      const modId = row.content?.moduleId;
      if (typeof modId === 'string' && (!plansByModule.has(modId) || row.published_revision !== null)) {
        plansByModule.set(modId, row);
      }
    }

    const planItemsMap = new Map<string, {planId: string; planPublished: boolean; position: number; required: boolean; blocksNext: boolean; moduleId: string; topicIds: string[]}>();
    for (const [modId, planRow] of plansByModule.entries()) {
      const planPublished = planRow.published_revision !== null;
      const items = Array.isArray(planRow.content?.items) ? [...planRow.content.items].sort((a, b) => a.position - b.position) : [];
      for (const item of items) {
        if (planPublished || !planItemsMap.has(item.id)) {
          planItemsMap.set(item.id, {
            planId: planRow.id,
            planPublished,
            position: item.position,
            required: Boolean(item.required),
            blocksNext: Boolean(item.blocksNext),
            moduleId: modId,
            topicIds: Array.isArray(item.topicIds) ? item.topicIds : [],
          });
        }
      }
    }

    const modules = rows
      .filter((r) => r.kind === 'module')
      .map((r) => {
        const rawPos = r.content?.content?.position;
        const position = typeof rawPos === 'number' && Number.isSafeInteger(rawPos) ? rawPos : null;
        const planRow = plansByModule.get(r.id) || null;
        const modEntities = rows.filter((x) => x.id === r.id || x.latest_content?.moduleId === r.id);
        return {
          id: r.id,
          title: r.content?.title || r.id,
          description: typeof r.content?.content?.description === 'string' ? r.content.content.description : '',
          goal: typeof r.content?.content?.goal === 'string' ? r.content.content.goal : '',
          position,
          published: r.published_revision !== null,
          publishedRevision: r.published_revision,
          latestRevision: r.latest_revision,
          contractVersion: r.latest_contract_version,
          planId: planRow?.id || null,
          planPublished: planRow ? planRow.published_revision !== null : false,
          planRevision: planRow ? planRow.active_revision : null,
          contractVersionsInModule: [...new Set(modEntities.map((x) => x.latest_contract_version))].sort(),
        };
      })
      .sort(
        (a, b) =>
          (a.published === b.published ? 0 : a.published ? -1 : 1) ||
          (a.position ?? Number.MAX_SAFE_INTEGER) - (b.position ?? Number.MAX_SAFE_INTEGER) ||
          a.id.localeCompare(b.id)
      );

    const topics = rows
      .filter((r) => r.kind === 'topic')
      .map((r) => {
        const rawPos = r.content?.content?.position;
        const position = typeof rawPos === 'number' && Number.isSafeInteger(rawPos) ? rawPos : null;
        const topicId = r.id;
        const topicEntities = rows.filter(
          (x) =>
            x.id === topicId ||
            (Array.isArray(x.latest_content?.topicIds) && x.latest_content.topicIds.length === 1 && x.latest_content.topicIds[0] === topicId)
        );
        return {
          id: r.id,
          title: r.content?.title || r.id,
          moduleId: typeof r.content?.moduleId === 'string' ? r.content.moduleId : '',
          description: typeof r.content?.content?.description === 'string' ? r.content.content.description : '',
          position,
          published: r.published_revision !== null,
          publishedRevision: r.published_revision,
          latestRevision: r.latest_revision,
          contractVersion: r.latest_contract_version,
          contractVersionsInTopic: [...new Set(topicEntities.map((x) => x.latest_contract_version))].sort(),
        };
      })
      .sort((a, b) => (a.position ?? Number.MAX_SAFE_INTEGER) - (b.position ?? Number.MAX_SAFE_INTEGER) || a.id.localeCompare(b.id));

    const items = rows
      .filter((r) => (ITEM_KINDS as readonly string[]).includes(r.kind))
      .map((r) => {
        const planEntry = planItemsMap.get(r.id) || null;
        const inActivePlan = Boolean(planEntry && planEntry.planPublished && r.published_revision !== null);
        const entityTopics = Array.isArray(r.content?.topicIds) ? r.content.topicIds : [];
        const blocksNext =
          r.kind === 'control_work' || r.kind === 'exam'
            ? Boolean(r.content?.content?.blocksNext)
            : false;
        return {
          id: r.id,
          title: r.content?.title || r.id,
          kind: r.kind as (typeof ITEM_KINDS)[number],
          moduleId: typeof r.content?.moduleId === 'string' ? r.content.moduleId : planEntry?.moduleId || '',
          topicIds: entityTopics.length ? entityTopics : planEntry?.topicIds || [],
          published: r.published_revision !== null,
          publishedRevision: r.published_revision,
          latestRevision: r.latest_revision,
          contractVersion: r.latest_contract_version,
          inPlan: inActivePlan,
          listedInPlanDraft: Boolean(planEntry),
          planId: planEntry?.planId || null,
          planPosition: planEntry?.position ?? null,
          required: planEntry ? planEntry.required : true,
          blocksNext,
          draftRubric: Boolean((r.kind === 'control_work' || r.kind === 'exam') && r.latest_content?.content?.rubric?.draftOnly === true),
        };
      })
      .sort(
        (a, b) =>
          (a.inPlan === b.inPlan ? 0 : a.inPlan ? -1 : 1) ||
          (a.planPosition ?? Number.MAX_SAFE_INTEGER) - (b.planPosition ?? Number.MAX_SAFE_INTEGER) ||
          a.id.localeCompare(b.id)
      );

    const regulations = rows
      .filter((r) => r.kind === 'regulation')
      .map((r) => ({
        id: r.id,
        title: r.content?.title || r.id,
        published: r.published_revision !== null,
        publishedRevision: r.published_revision,
        latestRevision: r.latest_revision,
        contractVersion: r.latest_contract_version,
      }));

    const countKind = (kind: string) => rows.filter((r) => r.kind === kind).length;
    const summary = {
      total: rows.length,
      published: rows.filter((r) => r.published_revision !== null).length,
      modules: countKind('module'),
      topics: countKind('topic'),
      lessons: countKind('lesson'),
      remedials: countKind('remedial'),
      controlWorks: countKind('control_work'),
      exams: countKind('exam'),
      assessmentBanks: countKind('assessment_bank'),
      skills: countKind('skill'),
      relations: countKind('relation'),
      regulations: countKind('regulation'),
      plans: countKind('curriculum_plan'),
    };

    const entities = rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      title: r.content?.title || r.id,
      moduleId: r.content?.moduleId || null,
      topicIds: Array.isArray(r.content?.topicIds) ? r.content.topicIds : null,
      publishedRevision: r.published_revision,
      latestRevision: r.latest_revision,
      contractVersion: r.latest_contract_version,
    }));

    await db.query('COMMIT');
    return {
      canManageContent,
      hasLegacyLessons: Boolean(meta.has_legacy_lessons),
      legacyLibraryFilesCount: Number(meta.legacy_files) || 0,
      contractVersions,
      regulations,
      modules,
      topics,
      items,
      summary,
      entities,
    };
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}

export async function readV3EntityDetail(db: PoolClient, actorId: string, courseId: string, entityId: string) {
  await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    await requireCourseMentorRead(db, actorId, courseId);
    const res = await db.query(
      `SELECT
         e.id,
         e.kind,
         e.published_revision,
         latest.revision AS latest_revision,
         active.revision AS active_revision,
         active.content,
         active.assets,
         active.content_contract_version
       FROM v3_content_entities e
       JOIN LATERAL (
         SELECT revision FROM v3_content_revisions
         WHERE course_id = e.course_id AND entity_id = e.id
         ORDER BY revision DESC LIMIT 1
       ) latest ON true
       JOIN LATERAL (
         SELECT revision, content, assets, content_contract_version
         FROM v3_content_revisions
         WHERE course_id = e.course_id AND entity_id = e.id AND revision = COALESCE(e.published_revision, latest.revision)
         LIMIT 1
       ) active ON true
       WHERE e.course_id = $1 AND e.id = $2`,
      [courseId, entityId]
    );
    if (!res.rowCount) throw missing('Материал не найден.');
    const row = res.rows[0];
    const assets = (row.assets || {}) as Record<string, string>;
    const c = row.content?.content || {};

    const stats = (
      await db.query(
        `SELECT
           (SELECT count(*)::int FROM v3_sessions WHERE course_id = $1 AND item_id = $2) AS sessions,
           (SELECT count(*)::int FROM v3_sessions s JOIN v3_reports r ON r.session_id = s.id WHERE s.course_id = $1 AND s.item_id = $2) AS reports`,
        [courseId, entityId]
      )
    ).rows[0];

    const blocks = Array.isArray(c.blocks)
      ? [...c.blocks]
          .sort((a: any, b: any) => (a.order ?? 0) - (b.order ?? 0))
          .map((b: any) => ({
            blockId: b.blockId || '',
            role: b.role || '',
            order: b.order ?? 0,
            title: b.title || '',
            text: typeof b.textPath === 'string' ? assets[b.textPath] ?? '' : typeof b.text === 'string' ? b.text : '',
          }))
      : Object.entries(assets).map(([name, text], idx) => ({
          blockId: name,
          role: 'asset',
          order: idx + 1,
          title: name,
          text,
        }));

    let tickets: Array<{ticketId: string; topicId?: string; theory1: string; theory2: string; practical: string}> = [];
    if ((row.kind === 'control_work' || row.kind === 'exam') && typeof c.assessmentBankId === 'string') {
      const bankRes = await db.query(
        `SELECT active.content
         FROM v3_content_entities e
         JOIN LATERAL (
           SELECT revision FROM v3_content_revisions WHERE course_id = e.course_id AND entity_id = e.id ORDER BY revision DESC LIMIT 1
         ) latest ON true
         JOIN LATERAL (
           SELECT content FROM v3_content_revisions WHERE course_id = e.course_id AND entity_id = e.id AND revision = COALESCE(e.published_revision, latest.revision) LIMIT 1
         ) active ON true
         WHERE e.course_id = $1 AND e.id = $2 AND e.kind = 'assessment_bank'`,
        [courseId, c.assessmentBankId]
      );
      const rawTickets = bankRes.rows[0]?.content?.content?.tickets;
      if (Array.isArray(rawTickets)) {
        tickets = rawTickets.map((t: any) => ({
          ticketId: t.ticketId,
          topicId: t.topicId,
          theory1: t.theory1,
          theory2: t.theory2,
          practical: t.practical,
        }));
      }
    }

    let firstLessonInstruction: string | null = null;
    if (row.kind === 'lesson') {
      try {
        const plan = await readV3Plan(db, courseId);
        if (plan.find((entry) => entry.kind === 'lesson')?.id === entityId) {
          const settings = await db.query('SELECT first_lesson_instruction FROM courses WHERE id = $1', [courseId]);
          firstLessonInstruction = settings.rows[0]?.first_lesson_instruction ?? DEFAULT_FIRST_LESSON_INSTRUCTION;
        }
      } catch {
        // Ignore if plan is not yet published
      }
    }

    await db.query('COMMIT');
    return {
      id: row.id,
      kind: row.kind,
      title: row.content?.title || row.id,
      moduleId: row.content?.moduleId || null,
      topicIds: Array.isArray(row.content?.topicIds) ? row.content.topicIds : [],
      publishedRevision: row.published_revision,
      latestRevision: row.latest_revision,
      activeRevision: row.active_revision,
      contractVersion: row.content_contract_version,
      studentSessionsCount: stats.sessions,
      studentReportsCount: stats.reports,
      description: typeof c.description === 'string' ? c.description : '',
      goal: typeof c.goal === 'string' ? c.goal : '',
      learningGoals: Array.isArray(c.learningGoals) ? c.learningGoals : [],
      skillIds: Array.isArray(c.skillIds) ? c.skillIds : [],
      blocks,
      blocksNext: typeof c.blocksNext === 'boolean' ? c.blocksNext : false,
      rubric: c.rubric ?? null,
      assessmentBankId: typeof c.assessmentBankId === 'string' ? c.assessmentBankId : null,
      tickets,
      regulationText: row.kind === 'regulation' ? (typeof c.textPath === 'string' ? assets[c.textPath] ?? '' : c.text ?? '') : null,
      firstLessonInstruction,
    };
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}

/** Build a read-only student-equivalent Session ZIP for mentor inspection without writing to v3_sessions. */
export async function previewMentorV3Session(
  db: PoolClient,
  actorId: string,
  courseId: string,
  itemId: string,
  options?: {regulationId?: unknown; ticketId?: unknown}
): Promise<{bytes: Buffer; filename: string}> {
  await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    await requireCourseMentorRead(db, actorId, courseId);
    const itemRes = await db.query(
      `SELECT e.kind, active.revision, active.content, active.assets, active.content_contract_version
       FROM v3_content_entities e
       JOIN LATERAL (SELECT revision FROM v3_content_revisions WHERE course_id = e.course_id AND entity_id = e.id ORDER BY revision DESC LIMIT 1) latest ON true
       JOIN LATERAL (
         SELECT revision, content, assets, content_contract_version
         FROM v3_content_revisions
         WHERE course_id = e.course_id AND entity_id = e.id AND revision = COALESCE(e.published_revision, latest.revision)
         LIMIT 1
       ) active ON true
       WHERE e.course_id = $1 AND e.id = $2`,
      [courseId, itemId]
    );
    const item = itemRes.rows[0];
    if (!item || !(ITEM_KINDS as readonly string[]).includes(item.kind)) {
      throw missing('Занятие или аттестация не найдены.');
    }

    const requestedRegId = typeof options?.regulationId === 'string' && options.regulationId.trim() ? options.regulationId.trim() : null;
    const regRes = await db.query(
      `SELECT e.id, active.revision, active.content, active.assets
       FROM v3_content_entities e
       JOIN LATERAL (SELECT revision FROM v3_content_revisions WHERE course_id = e.course_id AND entity_id = e.id ORDER BY revision DESC LIMIT 1) latest ON true
       JOIN LATERAL (
         SELECT revision, content, assets
         FROM v3_content_revisions
         WHERE course_id = e.course_id AND entity_id = e.id AND revision = COALESCE(e.published_revision, latest.revision)
         LIMIT 1
       ) active ON true
       WHERE e.course_id = $1 AND e.kind = 'regulation'
         AND ($2::text IS NULL OR e.id = $2)
       ORDER BY (e.published_revision IS NOT NULL) DESC, e.id
       LIMIT 1`,
      [courseId, requestedRegId]
    );
    const regulation = regRes.rows[0];
    const regulationText = regulation
      ? typeof regulation.content?.content?.textPath === 'string'
        ? regulation.assets?.[regulation.content.content.textPath]
        : regulation.content?.content?.text
      : fs.readFileSync(path.join(process.cwd(), 'contracts/rozephyr-v1/docs/01_REGULATION_V3.md'), 'utf8');
    if (typeof regulationText !== 'string' || !regulationText.trim()) {
      throw invalid('Текст регламента отсутствует.');
    }
    const regulationRevision = regulation ? String(regulation.revision) : '1';

    let isFirstLesson = false;
    try {
      const plan = await readV3Plan(db, courseId);
      isFirstLesson = plan.find((entry) => entry.kind === 'lesson')?.id === itemId;
    } catch {
      isFirstLesson = false;
    }
    const settings = isFirstLesson
      ? (await db.query('SELECT first_lesson_instruction FROM courses WHERE id = $1', [courseId])).rows[0]
      : null;
    const instruction = isFirstLesson ? (settings?.first_lesson_instruction ?? DEFAULT_FIRST_LESSON_INSTRUCTION) : null;

    let ticket: any = null;
    let bankRevision: number | null = null;
    if (item.kind === 'exam' || item.kind === 'control_work') {
      const bankId = item.content?.content?.assessmentBankId;
      const bankRes = await db.query(
        `SELECT active.revision, active.content
         FROM v3_content_entities e
         JOIN LATERAL (SELECT revision FROM v3_content_revisions WHERE course_id = e.course_id AND entity_id = e.id ORDER BY revision DESC LIMIT 1) latest ON true
         JOIN LATERAL (
           SELECT revision, content
           FROM v3_content_revisions
           WHERE course_id = e.course_id AND entity_id = e.id AND revision = COALESCE(e.published_revision, latest.revision)
           LIMIT 1
         ) active ON true
         WHERE e.course_id = $1 AND e.id = $2 AND e.kind = 'assessment_bank'`,
        [courseId, bankId]
      );
      const bank = bankRes.rows[0];
      if (!bank) throw invalid('Банк билетов для аттестации не найден.');
      const tickets = bank.content?.content?.tickets;
      if (!Array.isArray(tickets) || !tickets.length) throw invalid('В банке билетов нет билетов.');
      const requestedTicketId = typeof options?.ticketId === 'string' && options.ticketId.trim() ? options.ticketId.trim() : null;
      ticket = requestedTicketId ? tickets.find((t: any) => t.ticketId === requestedTicketId) : tickets[0];
      if (!ticket) throw missing('Выбранный билет не найден в банке.');
      bankRevision = bank.revision;
    }

    const sessionId = crypto.randomUUID();
    const context = {
      sessionId,
      openHomework: [],
      mandatoryRechecks: [],
      relevantSkills: item.content?.content?.skillIds || [],
      priorSummary: '',
    };
    validateV3('session-context-1.1.schema.json', context);

    const zip = new JSZip();
    const files = ['START_HERE.md', 'regulation.md', 'activity.md', 'context.json', 'report.schema.json'];
    const start =
      'Прочитайте manifest.json, regulation.md, activity.md, context.json и файлы content/. До новой темы проверяйте только переданные условия, исходные критерии и сданные ответы; не просите повторного ввода и не засчитывайте практику или диагностику как ДЗ. Объясните ошибки и включите результат каждой проверки с точным submissionId в report.json. Затем выполните обязательные перепроверки пробелов, перейдите к вводной задаче и теории. На контрольной проверяйте ДЗ до неё отдельно, не включая баллы ДЗ в результат КР. Для экзамена следуйте утверждённому регламенту. После лекционных фрагментов не устраивайте инициативных проверок. По report.schema.json верните session-result.zip с report.json либо report.json. Для ошибок указывайте исходный вопрос или разбор; не выдумывайте отсутствующие данные.';
    const noPractice =
      item.kind === 'lesson' && item.content_contract_version === '1.1'
        ? ' Для обычного урока не создавайте отдельную практическую работу после теории. После последнего фрагмента ожидайте отдельной команды допуска, установленной регламентом; команда «Дальше» не запускает диагностику.'
        : '';
    zip.file('START_HERE.md', (instruction?.trim() ? `${instruction}\n\n---\n\n${start}` : start) + noPractice);
    zip.file('report.schema.json', fs.readFileSync(path.join(process.cwd(), 'contracts/rozephyr-v1/schemas/report-1.1.schema.json'), 'utf8'));
    zip.file('regulation.md', regulationText);
    zip.file('context.json', JSON.stringify(context, null, 2));

    let instructions = `# ${item.content.title}\n\nВид: ${item.kind}\nИдентификатор: ${itemId}\n`;
    const assetFiles = new Map<string, string>();
    for (const [index, [name, text]] of Object.entries((item.assets || {}) as Record<string, string>).entries()) {
      const file = `content/${index + 1}.md`;
      zip.file(file, text);
      files.push(file);
      assetFiles.set(name, file);
    }
    const blocks = item.content?.content?.blocks;
    if (Array.isArray(blocks)) {
      instructions += '\n## Блоки занятия в заданном порядке\n';
      for (const block of [...blocks].sort((a: any, b: any) => a.order - b.order)) {
        const file = assetFiles.get(block.textPath);
        if (!file) throw invalid('Текст блока занятия отсутствует.');
        instructions += `\n${block.order}. ${block.role} · ${block.blockId}: ${file}`;
      }
    } else {
      for (const [name, file] of assetFiles) instructions += `\n- ${file} (${name})`;
    }
    zip.file('activity.md', instructions);

    if (ticket) {
      const file = 'assessment/assignment.md';
      zip.file(
        file,
        `# Билет ${ticket.ticketId}\n\nВерсия банка: ${bankRevision}\n\n1. ${ticket.theory1}\n\n2. ${ticket.theory2}\n\n3. ${ticket.practical}\n\nРубрика:\n${JSON.stringify(item.content.content.rubric, null, 2)}`
      );
      files.push(file);
    }

    const manifest = {
      format: 'rozephyr-session',
      formatVersion: '1.1',
      sessionId,
      studentRef: crypto.randomUUID(),
      courseId,
      itemId,
      itemType: item.kind,
      itemRevision: item.revision,
      regulationRevision,
      createdAt: new Date().toISOString(),
      files,
    };
    validateV3('session-manifest-1.1.schema.json', manifest);
    zip.file('manifest.json', JSON.stringify(manifest, null, 2));
    const bytes = await zip.generateAsync({type: 'nodebuffer', compression: 'DEFLATE'});
    await db.query('COMMIT');
    return {bytes, filename: `session-${itemId}.zip`};
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}

async function ensurePublishedRegulationIfMissing(db: PoolClient, actorId: string, courseId: string) {
  const regs = await db.query(
    `SELECT e.id, e.published_revision, latest.revision
     FROM v3_content_entities e
     JOIN LATERAL (SELECT revision FROM v3_content_revisions WHERE course_id = e.course_id AND entity_id = e.id ORDER BY revision DESC LIMIT 1) latest ON true
     WHERE e.course_id = $1 AND e.kind = 'regulation'
     ORDER BY (e.published_revision IS NOT NULL) DESC, e.id`,
    [courseId]
  );
  if (regs.rows.some((r) => r.published_revision !== null)) return;
  if (regs.rowCount === 1) {
    await db.query('UPDATE v3_content_entities SET published_revision = $3 WHERE course_id = $1 AND id = $2', [
      courseId,
      regs.rows[0].id,
      regs.rows[0].revision,
    ]);
    return;
  }
  if (regs.rowCount === 0) {
    let regId = 'ROZEPHYR-REGULATION-3';
    if ((await db.query('SELECT 1 FROM v3_content_entities WHERE course_id = $1 AND id = $2', [courseId, regId])).rowCount) {
      regId = `ROZEPHYR-REGULATION-3-${crypto.randomBytes(3).toString('hex')}`;
    }
    const text = fs.readFileSync(path.join(process.cwd(), 'contracts/rozephyr-v1/docs/01_REGULATION_V3.md'), 'utf8');
    const content = {id: regId, kind: 'regulation', title: 'Регламент Rozephyr Learning 3.0', version: 1, status: 'draft', content: {textPath: 'regulation.md'}};
    const assets = {'regulation.md': text};
    validateV3('content-entity.schema.json', content);
    await db.query("INSERT INTO v3_content_entities(course_id, id, kind, published_revision) VALUES($1, $2, 'regulation', NULL)", [courseId, regId]);
    await db.query(
      "INSERT INTO v3_content_revisions(course_id, entity_id, revision, kind, content, assets, content_sha256, author_id, content_contract_version) VALUES($1, $2, 1, 'regulation', $3, $4, $5, $6, '1.0')",
      [courseId, regId, JSON.stringify(content), JSON.stringify(assets), contentHash(content, assets), actorId]
    );
    await db.query('UPDATE v3_content_entities SET published_revision = 1 WHERE course_id = $1 AND id = $2', [courseId, regId]);
  }
}

async function saveAndPublishPlanRevision(
  db: PoolClient,
  actorId: string,
  courseId: string,
  moduleId: string,
  existingPlan: EntityRow | null,
  rawItems: Array<{id: string; kind: string; required: boolean; blocksNext: boolean; topicIds: string[]}>
) {
  const normalizedItems = rawItems.map((item, idx) => ({
    id: item.id,
    kind: item.kind,
    position: idx + 1,
    required: Boolean(item.required),
    blocksNext: Boolean(item.blocksNext),
    topicIds: [...new Set(item.topicIds)],
  }));
  const planCourseId = existingPlan?.latest_content?.courseId || courseId;
  const nextPlan = {
    format: 'rozephyr-curriculum-plan',
    formatVersion: '1.0',
    courseId: planCourseId,
    moduleId,
    items: normalizedItems,
  };
  validateV3('curriculum-plan.schema.json', nextPlan);
  const nextHash = contentHash(nextPlan, {});

  let planId = existingPlan?.id || `${moduleId}-PLAN`;
  if (!existingPlan) {
    if ((await db.query('SELECT 1 FROM v3_content_entities WHERE course_id = $1 AND id = $2', [courseId, planId])).rowCount) {
      planId = `${moduleId}-CURRICULUM-PLAN`;
    }
    await db.query("INSERT INTO v3_content_entities(course_id, id, kind) VALUES($1, $2, 'curriculum_plan')", [courseId, planId]);
    await db.query(
      "INSERT INTO v3_content_revisions(course_id, entity_id, revision, kind, content, assets, content_sha256, author_id, content_contract_version) VALUES($1, $2, 1, 'curriculum_plan', $3, '{}'::jsonb, $4, $5, '1.0')",
      [courseId, planId, JSON.stringify(nextPlan), nextHash, actorId]
    );
    await db.query('UPDATE v3_content_entities SET published_revision = 1 WHERE course_id = $1 AND id = $2', [courseId, planId]);
    return {planId, revision: 1};
  }

  let revision = existingPlan.latest_revision;
  if (!Buffer.from(existingPlan.latest_sha256).equals(nextHash)) {
    revision = existingPlan.latest_revision + 1;
    await db.query(
      "INSERT INTO v3_content_revisions(course_id, entity_id, revision, kind, content, assets, content_sha256, author_id, content_contract_version) VALUES($1, $2, $3, 'curriculum_plan', $4, '{}'::jsonb, $5, $6, '1.0')",
      [courseId, planId, revision, JSON.stringify(nextPlan), nextHash, actorId]
    );
  }
  await db.query('UPDATE v3_content_entities SET published_revision = $3 WHERE course_id = $1 AND id = $2', [courseId, planId, revision]);
  return {planId, revision};
}

async function ensureModulePublishedWithUniquePosition(db: PoolClient, actorId: string, courseId: string, modRow: EntityRow, allRows: EntityRow[]) {
  const otherPublishedModules = allRows.filter((r) => r.kind === 'module' && r.id !== modRow.id && r.published_revision !== null);
  const usedPositions = new Set<number>();
  let maxPos = 0;
  for (const other of otherPublishedModules) {
    const pos = other.content?.content?.position;
    if (typeof pos === 'number' && Number.isSafeInteger(pos) && pos >= 0) {
      usedPositions.add(pos);
      if (pos > maxPos) maxPos = pos;
    }
  }

  const currentPos = modRow.latest_content?.content?.position;
  const modHasValidPos = typeof currentPos === 'number' && Number.isSafeInteger(currentPos) && currentPos >= 0;

  if (otherPublishedModules.length > 0) {
    let nextAssigned = 1;
    for (const other of otherPublishedModules) {
      const pos = other.content?.content?.position;
      if (typeof pos !== 'number' || !Number.isSafeInteger(pos) || pos < 0) {
        while (usedPositions.has(nextAssigned) || (modHasValidPos && nextAssigned === currentPos)) nextAssigned++;
        usedPositions.add(nextAssigned);
        if (nextAssigned > maxPos) maxPos = nextAssigned;
        const updatedOther = {
          ...other.latest_content,
          version: other.latest_revision + 1,
          status: 'draft',
          content: {...(other.latest_content?.content || {}), position: nextAssigned},
        };
        validateV3(other.latest_contract_version === '1.1' ? 'content-entity-1.1.schema.json' : 'content-entity.schema.json', updatedOther);
        const rev = other.latest_revision + 1;
        await db.query(
          'INSERT INTO v3_content_revisions(course_id, entity_id, revision, kind, content, assets, content_sha256, author_id, content_contract_version) VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9)',
          [
            courseId,
            other.id,
            rev,
            other.kind,
            JSON.stringify(updatedOther),
            JSON.stringify(other.latest_assets),
            contentHash(updatedOther, other.latest_assets),
            actorId,
            other.latest_contract_version,
          ]
        );
        await db.query('UPDATE v3_content_entities SET published_revision = $3 WHERE course_id = $1 AND id = $2', [courseId, other.id, rev]);
      }
    }
  }

  const needsPositionFix = otherPublishedModules.length > 0 && (!modHasValidPos || usedPositions.has(currentPos));
  if (!needsPositionFix) {
    await db.query('UPDATE v3_content_entities SET published_revision = $3 WHERE course_id = $1 AND id = $2', [
      courseId,
      modRow.id,
      modRow.latest_revision,
    ]);
    return;
  }

  const newPos = maxPos + 1;
  const updatedMod = {
    ...modRow.latest_content,
    version: modRow.latest_revision + 1,
    status: 'draft',
    content: {...(modRow.latest_content?.content || {}), position: newPos},
  };
  validateV3(modRow.latest_contract_version === '1.1' ? 'content-entity-1.1.schema.json' : 'content-entity.schema.json', updatedMod);
  const newRev = modRow.latest_revision + 1;
  await db.query(
    'INSERT INTO v3_content_revisions(course_id, entity_id, revision, kind, content, assets, content_sha256, author_id, content_contract_version) VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9)',
    [
      courseId,
      modRow.id,
      newRev,
      modRow.kind,
      JSON.stringify(updatedMod),
      JSON.stringify(modRow.latest_assets),
      contentHash(updatedMod, modRow.latest_assets),
      actorId,
      modRow.latest_contract_version,
    ]
  );
  await db.query('UPDATE v3_content_entities SET published_revision = $3 WHERE course_id = $1 AND id = $2', [courseId, modRow.id, newRev]);
}

async function validateCoursePlansIfAny(db: PoolClient, courseId: string) {
  const count = await db.query(
    "SELECT count(*)::int AS n FROM v3_content_entities WHERE course_id = $1 AND kind = 'curriculum_plan' AND published_revision IS NOT NULL",
    [courseId]
  );
  if (count.rows[0].n > 0) {
    await readV3Plan(db, courseId);
  }
}

export async function upsertV3PlanItem(
  db: PoolClient,
  actorId: string,
  courseId: string,
  input: {itemId?: unknown; position?: unknown; required?: unknown}
) {
  const itemId = typeof input?.itemId === 'string' ? input.itemId : '';
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,119}$/.test(itemId)) throw invalid('Некорректный идентификатор занятия.');
  if (input?.position !== undefined && (!Number.isSafeInteger(input.position) || Number(input.position) < 1)) {
    throw invalid('Позиция в плане должна быть целым положительным числом.');
  }
  if (input?.required !== undefined && typeof input.required !== 'boolean') {
    throw invalid('Укажите корректный признак обязательности.');
  }

  await db.query('BEGIN');
  try {
    await requireMentor(db, actorId, courseId, 'can_manage_content');
    await db.query('SELECT 1 FROM courses WHERE id = $1 FOR UPDATE', [courseId]);
    const rows = await loadCourseEntities(db, courseId);
    const byId = new Map(rows.map((r) => [r.id, r]));
    const itemRow = byId.get(itemId);
    if (!itemRow || !(ITEM_KINDS as readonly string[]).includes(itemRow.kind)) {
      throw missing('Мероприятие не найдено.');
    }
    if ((itemRow.kind === 'control_work' || itemRow.kind === 'exam') && itemRow.latest_content?.content?.rubric?.draftOnly === true) {
      throw invalid(`В ${itemId} указаны черновые критерии (draftOnly). Загрузите архив с утверждёнными критериями.`);
    }
    const moduleId = itemRow.latest_content?.moduleId;
    const modRow = typeof moduleId === 'string' ? byId.get(moduleId) : undefined;
    if (!modRow || modRow.kind !== 'module') throw invalid('Для мероприятия не найден модуль.');

    await ensureModulePublishedWithUniquePosition(db, actorId, courseId, modRow, rows);
    for (const topicId of itemRow.latest_content?.topicIds || []) {
      const tRow = byId.get(topicId);
      if (tRow && tRow.kind === 'topic') {
        await db.query('UPDATE v3_content_entities SET published_revision = $3 WHERE course_id = $1 AND id = $2', [
          courseId,
          tRow.id,
          tRow.latest_revision,
        ]);
      }
    }
    if ((itemRow.kind === 'control_work' || itemRow.kind === 'exam') && typeof itemRow.latest_content?.content?.assessmentBankId === 'string') {
      const bankRow = byId.get(itemRow.latest_content.content.assessmentBankId);
      if (!bankRow || bankRow.kind !== 'assessment_bank') throw invalid('Для аттестации не найден банк билетов.');
      await db.query('UPDATE v3_content_entities SET published_revision = $3 WHERE course_id = $1 AND id = $2', [
        courseId,
        bankRow.id,
        bankRow.latest_revision,
      ]);
    }
    for (const skillId of itemRow.latest_content?.content?.skillIds || []) {
      const sRow = byId.get(skillId);
      if (sRow && sRow.kind === 'skill' && sRow.published_revision === null) {
        await db.query('UPDATE v3_content_entities SET published_revision = $3 WHERE course_id = $1 AND id = $2', [
          courseId,
          sRow.id,
          sRow.latest_revision,
        ]);
      }
    }
    await db.query('UPDATE v3_content_entities SET published_revision = $3 WHERE course_id = $1 AND id = $2', [
      courseId,
      itemRow.id,
      itemRow.latest_revision,
    ]);
    await ensurePublishedRegulationIfMissing(db, actorId, courseId);

    const existingPlan =
      rows.find((r) => r.kind === 'curriculum_plan' && r.content?.moduleId === moduleId && r.published_revision !== null) ||
      rows.find((r) => r.kind === 'curriculum_plan' && r.latest_content?.moduleId === moduleId) ||
      null;

    const currentItems: Array<any> =
      existingPlan && existingPlan.published_revision !== null && Array.isArray(existingPlan.content?.items)
        ? [...existingPlan.content.items].sort((a, b) => a.position - b.position)
        : [];

    const existingEntry = currentItems.find((x) => x.id === itemId);
    const filtered = currentItems.filter((x) => x.id !== itemId);
    const blocksNext =
      itemRow.kind === 'control_work' || itemRow.kind === 'exam' ? Boolean(itemRow.latest_content?.content?.blocksNext) : false;
    const required = typeof input.required === 'boolean' ? input.required : existingEntry ? Boolean(existingEntry.required) : true;
    const topicIds = Array.isArray(itemRow.latest_content?.topicIds) ? itemRow.latest_content.topicIds : existingEntry?.topicIds || [];

    const newEntry = {id: itemId, kind: itemRow.kind, required, blocksNext, topicIds};
    let insertIndex = filtered.length;
    if (typeof input.position === 'number') {
      insertIndex = Math.max(0, Math.min(filtered.length, input.position - 1));
    } else if (existingEntry) {
      insertIndex = Math.max(0, Math.min(filtered.length, currentItems.findIndex((x) => x.id === itemId)));
    } else if (topicIds.length === 1) {
      // Default placement: right after the last item of the same topic, or before module-wide control/exam
      const lastSameTopicIdx = filtered.reduce((acc, cur, idx) => (cur.topicIds?.length === 1 && cur.topicIds[0] === topicIds[0] ? idx : acc), -1);
      if (lastSameTopicIdx >= 0) insertIndex = lastSameTopicIdx + 1;
    }
    filtered.splice(insertIndex, 0, newEntry);

    const saved = await saveAndPublishPlanRevision(db, actorId, courseId, moduleId, existingPlan, filtered);
    await validateCoursePlansIfAny(db, courseId);
    await db.query(
      "INSERT INTO course_audit_events(course_id, actor_id, action, target_type, target_id, new_value) VALUES($1, $2, 'UPSERT_V3_PLAN_ITEM', 'CONTENT', $3, $4)",
      [courseId, actorId, itemId, JSON.stringify({planId: saved.planId, position: insertIndex + 1, required})]
    );
    await db.query('COMMIT');
    return {itemId, planId: saved.planId, position: insertIndex + 1};
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}

export async function removeV3PlanItem(db: PoolClient, actorId: string, courseId: string, itemId: string, unpublish = true) {
  await db.query('BEGIN');
  try {
    await requireMentor(db, actorId, courseId, 'can_manage_content');
    await db.query('SELECT 1 FROM courses WHERE id = $1 FOR UPDATE', [courseId]);
    const rows = await loadCourseEntities(db, courseId);
    const byId = new Map(rows.map((r) => [r.id, r]));
    const itemRow = byId.get(itemId);
    if (!itemRow) throw missing('Материал не найден.');

    const moduleId = itemRow.content?.moduleId || itemRow.latest_content?.moduleId;
    const activePlans = rows.filter(
      (r) =>
        r.kind === 'curriculum_plan' &&
        r.published_revision !== null &&
        Array.isArray(r.content?.items) &&
        r.content.items.some((x: any) => x.id === itemId)
    );

    for (const planRow of activePlans) {
      const remaining = [...planRow.content.items]
        .sort((a: any, b: any) => a.position - b.position)
        .filter((x: any) => x.id !== itemId);
      if (remaining.length >= 1) {
        await saveAndPublishPlanRevision(db, actorId, courseId, planRow.content.moduleId || moduleId, planRow, remaining);
      } else {
        await db.query('UPDATE v3_content_entities SET published_revision = NULL WHERE course_id = $1 AND id = $2', [courseId, planRow.id]);
      }
    }

    if (unpublish) {
      await db.query('UPDATE v3_content_entities SET published_revision = NULL WHERE course_id = $1 AND id = $2', [courseId, itemId]);
    }

    await validateCoursePlansIfAny(db, courseId);
    await db.query(
      "INSERT INTO course_audit_events(course_id, actor_id, action, target_type, target_id, reason) VALUES($1, $2, 'REMOVE_V3_PLAN_ITEM', 'CONTENT', $3, $4)",
      [courseId, actorId, itemId, unpublish ? 'removed_and_unpublished' : 'removed_from_plan']
    );
    await db.query('COMMIT');
    return {itemId};
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}

export async function updateV3TopicInPlan(db: PoolClient, actorId: string, courseId: string, topicId: string, action: unknown) {
  if (action !== 'include' && action !== 'exclude') throw invalid('Некорректное действие для темы.');
  await db.query('BEGIN');
  try {
    await requireMentor(db, actorId, courseId, 'can_manage_content');
    await db.query('SELECT 1 FROM courses WHERE id = $1 FOR UPDATE', [courseId]);
    const rows = await loadCourseEntities(db, courseId);
    const byId = new Map(rows.map((r) => [r.id, r]));
    const topicRow = byId.get(topicId);
    if (!topicRow || topicRow.kind !== 'topic') throw missing('Тема не найдена.');
    const moduleId = topicRow.latest_content?.moduleId;
    const modRow = typeof moduleId === 'string' ? byId.get(moduleId) : undefined;
    if (!modRow || modRow.kind !== 'module') throw invalid('Модуль темы не найден.');

    const existingPlan =
      rows.find((r) => r.kind === 'curriculum_plan' && r.content?.moduleId === moduleId && r.published_revision !== null) ||
      rows.find((r) => r.kind === 'curriculum_plan' && r.latest_content?.moduleId === moduleId) ||
      null;

    const singleTopicItems = rows.filter(
      (r) =>
        (ITEM_KINDS as readonly string[]).includes(r.kind) &&
        Array.isArray(r.latest_content?.topicIds) &&
        r.latest_content.topicIds.length === 1 &&
        r.latest_content.topicIds[0] === topicId
    );
    const singleTopicIds = new Set(singleTopicItems.map((r) => r.id));

    if (action === 'exclude') {
      if (existingPlan && existingPlan.published_revision !== null && Array.isArray(existingPlan.content?.items)) {
        const remaining = [...existingPlan.content.items]
          .sort((a: any, b: any) => a.position - b.position)
          .filter((x: any) => !singleTopicIds.has(x.id))
          .map((x: any) => ({
            ...x,
            topicIds: Array.isArray(x.topicIds) ? x.topicIds.filter((id: string) => id !== topicId) : [],
          }))
          .filter((x: any) => x.kind === 'exam' || x.kind === 'control_work' ? x.topicIds.length > 0 || !Array.isArray(byId.get(x.id)?.latest_content?.topicIds) || byId.get(x.id)!.latest_content.topicIds.length === 0 : true);

        if (remaining.length >= 1) {
          await saveAndPublishPlanRevision(db, actorId, courseId, moduleId, existingPlan, remaining);
        } else {
          await db.query('UPDATE v3_content_entities SET published_revision = NULL WHERE course_id = $1 AND id = $2', [
            courseId,
            existingPlan.id,
          ]);
        }
      }
      await db.query('UPDATE v3_content_entities SET published_revision = NULL WHERE course_id = $1 AND id = ANY($2::text[])', [
        courseId,
        [topicId, ...singleTopicIds],
      ]);
    } else {
      const eligibleItems = singleTopicItems
        .filter((r) => !((r.kind === 'control_work' || r.kind === 'exam') && r.latest_content?.content?.rubric?.draftOnly === true))
        .sort((a, b) => a.id.localeCompare(b.id));
      if (!eligibleItems.length) {
        await ensureModulePublishedWithUniquePosition(db, actorId, courseId, modRow, rows);
        await db.query('UPDATE v3_content_entities SET published_revision = $3 WHERE course_id = $1 AND id = $2', [
          courseId,
          topicId,
          topicRow.latest_revision,
        ]);
      } else {
        await ensureModulePublishedWithUniquePosition(db, actorId, courseId, modRow, rows);
        await db.query('UPDATE v3_content_entities SET published_revision = $3 WHERE course_id = $1 AND id = $2', [
          courseId,
          topicId,
          topicRow.latest_revision,
        ]);
        for (const itemRow of eligibleItems) {
          if (
            (itemRow.kind === 'control_work' || itemRow.kind === 'exam') &&
            typeof itemRow.latest_content?.content?.assessmentBankId === 'string'
          ) {
            const bankRow = byId.get(itemRow.latest_content.content.assessmentBankId);
            if (bankRow) {
              await db.query('UPDATE v3_content_entities SET published_revision = $3 WHERE course_id = $1 AND id = $2', [
                courseId,
                bankRow.id,
                bankRow.latest_revision,
              ]);
            }
          }
          await db.query('UPDATE v3_content_entities SET published_revision = $3 WHERE course_id = $1 AND id = $2', [
            courseId,
            itemRow.id,
            itemRow.latest_revision,
          ]);
        }
        await ensurePublishedRegulationIfMissing(db, actorId, courseId);

        const currentItems: Array<any> =
          existingPlan && existingPlan.published_revision !== null && Array.isArray(existingPlan.content?.items)
            ? [...existingPlan.content.items].sort((a, b) => a.position - b.position)
            : [];

        const restored = currentItems.map((x) => {
          const entity = byId.get(x.id);
          if (entity && Array.isArray(entity.latest_content?.topicIds) && entity.latest_content.topicIds.includes(topicId)) {
            return {...x, topicIds: [...new Set([...(x.topicIds || []), topicId])]};
          }
          return x;
        });

        const presentIds = new Set(restored.map((x) => x.id));
        const toAppend = eligibleItems
          .filter((r) => !presentIds.has(r.id))
          .map((r) => ({
            id: r.id,
            kind: r.kind,
            required: true,
            blocksNext: r.kind === 'control_work' || r.kind === 'exam' ? Boolean(r.latest_content?.content?.blocksNext) : false,
            topicIds: [topicId],
          }));

        // Insert before module-ending multi-topic assessments if present
        const firstMultiAssessmentIdx = restored.findIndex(
          (x) => (x.kind === 'control_work' || x.kind === 'exam') && Array.isArray(x.topicIds) && x.topicIds.length > 1
        );
        if (firstMultiAssessmentIdx >= 0) {
          restored.splice(firstMultiAssessmentIdx, 0, ...toAppend);
        } else {
          restored.push(...toAppend);
        }
        await saveAndPublishPlanRevision(db, actorId, courseId, moduleId, existingPlan, restored);
      }
    }

    await validateCoursePlansIfAny(db, courseId);
    await db.query(
      "INSERT INTO course_audit_events(course_id, actor_id, action, target_type, target_id, reason) VALUES($1, $2, 'UPDATE_V3_TOPIC_VISIBILITY', 'CONTENT', $3, $4)",
      [courseId, actorId, topicId, action]
    );
    await db.query('COMMIT');
    return {topicId, action};
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}

export async function updateV3ModuleInCourse(
  db: PoolClient,
  actorId: string,
  courseId: string,
  moduleId: string,
  input: {action?: unknown; direction?: unknown}
) {
  const action = input?.action;
  if (action !== 'include' && action !== 'exclude' && action !== 'move') throw invalid('Некорректное действие для модуля.');

  await db.query('BEGIN');
  try {
    await requireMentor(db, actorId, courseId, 'can_manage_content');
    await db.query('SELECT 1 FROM courses WHERE id = $1 FOR UPDATE', [courseId]);
    const rows = await loadCourseEntities(db, courseId);
    const byId = new Map(rows.map((r) => [r.id, r]));
    const modRow = byId.get(moduleId);
    if (!modRow || modRow.kind !== 'module') throw missing('Модуль не найден.');

    if (action === 'exclude') {
      const moduleEntities = rows
        .filter((r) => r.id === moduleId || r.content?.moduleId === moduleId || r.latest_content?.moduleId === moduleId)
        .map((r) => r.id);
      await db.query('UPDATE v3_content_entities SET published_revision = NULL WHERE course_id = $1 AND id = ANY($2::text[])', [
        courseId,
        moduleEntities,
      ]);
    } else if (action === 'include') {
      await ensureModulePublishedWithUniquePosition(db, actorId, courseId, modRow, rows);
      const related = rows.filter(
        (r) =>
          r.id !== moduleId &&
          r.kind !== 'curriculum_plan' &&
          r.latest_content?.moduleId === moduleId &&
          !((r.kind === 'control_work' || r.kind === 'exam') && r.latest_content?.content?.rubric?.draftOnly === true)
      );
      for (const rel of related) {
        await db.query('UPDATE v3_content_entities SET published_revision = $3 WHERE course_id = $1 AND id = $2', [
          courseId,
          rel.id,
          rel.latest_revision,
        ]);
      }
      await ensurePublishedRegulationIfMissing(db, actorId, courseId);

      const planRow = rows.find((r) => r.kind === 'curriculum_plan' && r.latest_content?.moduleId === moduleId) || null;
      const eligibleIds = new Set(related.filter((r) => (ITEM_KINDS as readonly string[]).includes(r.kind)).map((r) => r.id));
      if (planRow && Array.isArray(planRow.latest_content?.items)) {
        const validItems = [...planRow.latest_content.items]
          .sort((a: any, b: any) => a.position - b.position)
          .filter((x: any) => eligibleIds.has(x.id))
          .map((x: any) => {
            const entity = byId.get(x.id)!;
            return {
              id: x.id,
              kind: entity.kind,
              required: Boolean(x.required),
              blocksNext:
                entity.kind === 'control_work' || entity.kind === 'exam' ? Boolean(entity.latest_content?.content?.blocksNext) : false,
              topicIds: Array.isArray(x.topicIds) ? x.topicIds : entity.latest_content?.topicIds || [],
            };
          });
        if (validItems.length >= 1) {
          await saveAndPublishPlanRevision(db, actorId, courseId, moduleId, planRow, validItems);
        }
      } else if (eligibleIds.size >= 1) {
        const autoItems = related
          .filter((r) => (ITEM_KINDS as readonly string[]).includes(r.kind))
          .sort((a, b) => a.id.localeCompare(b.id))
          .map((r) => ({
            id: r.id,
            kind: r.kind,
            required: true,
            blocksNext: r.kind === 'control_work' || r.kind === 'exam' ? Boolean(r.latest_content?.content?.blocksNext) : false,
            topicIds: Array.isArray(r.latest_content?.topicIds) ? r.latest_content.topicIds : [],
          }));
        await saveAndPublishPlanRevision(db, actorId, courseId, moduleId, null, autoItems);
      }
    } else if (action === 'move') {
      const direction = input?.direction;
      if (direction !== 'up' && direction !== 'down') throw invalid('Укажите направление перемещения модуля.');
      const publishedMods = rows
        .filter((r) => r.kind === 'module' && r.published_revision !== null)
        .sort((a, b) => {
          const pa = typeof a.content?.content?.position === 'number' ? a.content.content.position : Number.MAX_SAFE_INTEGER;
          const pb = typeof b.content?.content?.position === 'number' ? b.content.content.position : Number.MAX_SAFE_INTEGER;
          return pa - pb || a.id.localeCompare(b.id);
        });
      const idx = publishedMods.findIndex((m) => m.id === moduleId);
      if (idx < 0) throw invalid('Перемещать можно только опубликованный модуль.');
      const swapIdx = direction === 'up' ? idx - 1 : idx + 1;
      if (swapIdx >= 0 && swapIdx < publishedMods.length) {
        const tmp = publishedMods[idx];
        publishedMods[idx] = publishedMods[swapIdx];
        publishedMods[swapIdx] = tmp;
        for (let i = 0; i < publishedMods.length; i++) {
          const m = publishedMods[i];
          const desiredPos = i + 1;
          if (m.latest_content?.content?.position === desiredPos && m.published_revision === m.latest_revision) continue;
          const nextMod = {
            ...m.latest_content,
            version: m.latest_revision + 1,
            status: 'draft',
            content: {...(m.latest_content?.content || {}), position: desiredPos},
          };
          validateV3(m.latest_contract_version === '1.1' ? 'content-entity-1.1.schema.json' : 'content-entity.schema.json', nextMod);
          const nextHash = contentHash(nextMod, m.latest_assets);
          let rev = m.latest_revision;
          if (!Buffer.from(m.latest_sha256).equals(nextHash)) {
            rev = m.latest_revision + 1;
            await db.query(
              'INSERT INTO v3_content_revisions(course_id, entity_id, revision, kind, content, assets, content_sha256, author_id, content_contract_version) VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9)',
              [
                courseId,
                m.id,
                rev,
                m.kind,
                JSON.stringify(nextMod),
                JSON.stringify(m.latest_assets),
                nextHash,
                actorId,
                m.latest_contract_version,
              ]
            );
          }
          await db.query('UPDATE v3_content_entities SET published_revision = $3 WHERE course_id = $1 AND id = $2', [courseId, m.id, rev]);
        }
      }
    }

    await validateCoursePlansIfAny(db, courseId);
    await db.query(
      "INSERT INTO course_audit_events(course_id, actor_id, action, target_type, target_id, reason) VALUES($1, $2, 'UPDATE_V3_MODULE', 'CONTENT', $3, $4)",
      [courseId, actorId, moduleId, String(action)]
    );
    await db.query('COMMIT');
    return {moduleId, action};
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}
