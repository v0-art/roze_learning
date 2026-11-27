import React, {useCallback, useEffect, useMemo, useState} from 'react';
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  BookOpen,
  ChevronDown,
  ChevronRight,
  Download,
  Eye,
  EyeOff,
  FileArchive,
  FileText,
  Folder,
  FolderOpen,
  Layers,
  Plus,
  Search,
  ShieldAlert,
  Trash2,
} from 'lucide-react';
import {part, relationalRequest} from '../services/relational';
import {RelationalV3Content} from './RelationalV3Content';
import {RelationalFirstLessonInstruction} from './RelationalFirstLessonInstruction';
import {RelationalLibrary} from './RelationalLibrary';

type WorkspaceModule = {
  id: string;
  title: string;
  description: string;
  goal: string;
  position: number | null;
  published: boolean;
  publishedRevision: number | null;
  latestRevision: number;
  contractVersion: string;
  planId: string | null;
  planPublished: boolean;
  planRevision: number | null;
  contractVersionsInModule: string[];
};

type WorkspaceTopic = {
  id: string;
  title: string;
  moduleId: string;
  description: string;
  position: number | null;
  published: boolean;
  publishedRevision: number | null;
  latestRevision: number;
  contractVersion: string;
  contractVersionsInTopic: string[];
};

type WorkspaceItem = {
  id: string;
  title: string;
  kind: 'lesson' | 'remedial' | 'control_work' | 'exam';
  moduleId: string;
  topicIds: string[];
  published: boolean;
  publishedRevision: number | null;
  latestRevision: number;
  contractVersion: string;
  inPlan: boolean;
  listedInPlanDraft: boolean;
  planId: string | null;
  planPosition: number | null;
  required: boolean;
  blocksNext: boolean;
  draftRubric: boolean;
};

type WorkspaceEntity = {
  id: string;
  kind: string;
  title: string;
  moduleId: string | null;
  topicIds: string[] | null;
  publishedRevision: number | null;
  latestRevision: number;
  contractVersion: string;
};

type MentorWorkspace = {
  canManageContent: boolean;
  hasLegacyLessons: boolean;
  legacyLibraryFilesCount: number;
  contractVersions: string[];
  regulations: Array<{id: string; title: string; published: boolean; publishedRevision: number | null; latestRevision: number; contractVersion: string}>;
  modules: WorkspaceModule[];
  topics: WorkspaceTopic[];
  items: WorkspaceItem[];
  summary: {
    total: number;
    published: number;
    modules: number;
    topics: number;
    lessons: number;
    remedials: number;
    controlWorks: number;
    exams: number;
    assessmentBanks: number;
    skills: number;
    relations: number;
    regulations: number;
    plans: number;
  };
  entities: WorkspaceEntity[];
};

type EntityDetail = {
  id: string;
  kind: string;
  title: string;
  moduleId: string | null;
  topicIds: string[];
  publishedRevision: number | null;
  latestRevision: number;
  activeRevision: number;
  contractVersion: string;
  studentSessionsCount: number;
  studentReportsCount: number;
  description: string;
  goal: string;
  learningGoals: string[];
  skillIds: string[];
  blocks: Array<{blockId: string; role: string; order: number; title: string; text: string}>;
  blocksNext: boolean;
  rubric: any;
  assessmentBankId: string | null;
  tickets: Array<{ticketId: string; topicId?: string; theory1: string; theory2: string; practical: string}>;
  regulationText: string | null;
  firstLessonInstruction: string | null;
};

type Selection =
  | {type: 'course'}
  | {type: 'module'; id: string}
  | {type: 'topic'; id: string}
  | {type: 'item'; id: string};

const panel = 'rounded-2xl border border-violet-300/20 bg-[#1b1429] p-5';
const btn =
  'inline-flex items-center justify-center rounded-lg border border-violet-300/25 px-3 py-2 text-sm text-violet-100 hover:bg-violet-300/10 disabled:opacity-45';
const primaryBtn =
  'inline-flex items-center justify-center rounded-lg bg-violet-300 px-4 py-2 text-sm font-semibold text-[#171127] hover:bg-violet-200 disabled:opacity-45';
const dangerBtn =
  'inline-flex items-center justify-center rounded-lg border border-rose-400/35 bg-rose-950/30 px-3 py-2 text-sm text-rose-200 hover:bg-rose-900/40 disabled:opacity-45';
const smallBtn =
  'inline-flex items-center justify-center rounded-md border border-violet-300/20 px-2.5 py-1 text-xs text-violet-100 hover:bg-violet-300/10 disabled:opacity-40';

const kindName: Record<string, string> = {
  lesson: 'Занятие',
  remedial: 'Доп. занятие',
  control_work: 'Контрольная работа',
  exam: 'Экзамен',
  module: 'Модуль',
  topic: 'Тема',
  assessment_bank: 'Банк билетов',
  skill: 'Навык',
  relation: 'Связь',
  regulation: 'Регламент',
  curriculum_plan: 'Учебный план',
  course: 'Курс',
};

const blockRoleLabel: Record<string, string> = {
  intro_problem: 'Вводная задача',
  theory: 'Теория',
  practice: 'Практика',
  diagnostic: 'Диагностика',
  homework: 'Домашнее задание',
  summary: 'Итоги',
  asset: 'Материал',
};

export function RelationalV3MentorWorkspace({
  courseId,
  onCourseChanged,
}: {
  courseId: string;
  onCourseChanged?: () => Promise<void>;
}) {
  const [workspace, setWorkspace] = useState<MentorWorkspace | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const [selected, setSelected] = useState<Selection>({type: 'course'});
  const [expandedModules, setExpandedModules] = useState<string[]>([]);
  const [expandedTopics, setExpandedTopics] = useState<string[]>([]);

  const [detail, setDetail] = useState<EntityDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [selectedTicketId, setSelectedTicketId] = useState('');
  const [confirmExcludeModule, setConfirmExcludeModule] = useState<string | null>(null);

  const [catalogFilter, setCatalogFilter] = useState<'all' | 'unplanned' | 'lessons' | 'assessments' | 'topics' | 'modules' | 'other'>('all');
  const [catalogSearch, setCatalogSearch] = useState('');

  const base = `/courses/${part(courseId)}`;

  const loadWorkspace = useCallback(async () => {
    const data = await relationalRequest<MentorWorkspace>(`${base}/mentor-v3`);
    setWorkspace(data);
    return data;
  }, [base]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setSelected({type: 'course'});
    setExpandedModules([]);
    setExpandedTopics([]);
    setDetail(null);
    setError('');
    setNotice('');
    void loadWorkspace()
      .catch((e) => {
        if (active) setError(e instanceof Error ? e.message : 'Не удалось загрузить структуру курса.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [courseId, loadWorkspace]);

  const reloadAll = useCallback(async () => {
    await loadWorkspace();
    await onCourseChanged?.();
  }, [loadWorkspace, onCourseChanged]);

  useEffect(() => {
    let active = true;
    setConfirmExcludeModule(null);
    if (selected.type === 'course') {
      setDetail(null);
      return;
    }
    setDetailLoading(true);
    setSelectedTicketId('');
    void relationalRequest<EntityDetail>(`${base}/content-v3/${part(selected.id)}/detail`)
      .then((d) => {
        if (!active) return;
        setDetail(d);
        if (d.tickets.length > 0) setSelectedTicketId(d.tickets[0].ticketId);
      })
      .catch((e) => {
        if (active) setError(e instanceof Error ? e.message : 'Не удалось загрузить карточку материала.');
      })
      .finally(() => {
        if (active) setDetailLoading(false);
      });
    return () => {
      active = false;
    };
  }, [base, selected, workspace?.summary.total, workspace?.summary.published]);

  function selectModuleNode(modId: string) {
    setError('');
    setNotice('');
    const isExpanded = expandedModules.includes(modId);
    const alreadySelected = selected.type === 'module' && selected.id === modId;
    if (!isExpanded) {
      setExpandedModules((prev) => [...prev, modId]);
      setSelected({type: 'module', id: modId});
    } else if (!alreadySelected) {
      setSelected({type: 'module', id: modId});
    } else {
      setExpandedModules((prev) => prev.filter((x) => x !== modId));
    }
  }

  function selectTopicNode(modId: string, topicId: string) {
    setError('');
    setNotice('');
    if (!expandedModules.includes(modId)) {
      setExpandedModules((prev) => [...prev, modId]);
    }
    const isExpanded = expandedTopics.includes(topicId);
    const alreadySelected = selected.type === 'topic' && selected.id === topicId;
    if (!isExpanded) {
      setExpandedTopics((prev) => [...prev, topicId]);
      setSelected({type: 'topic', id: topicId});
    } else if (!alreadySelected) {
      setSelected({type: 'topic', id: topicId});
    } else {
      setExpandedTopics((prev) => prev.filter((x) => x !== topicId));
    }
  }

  function openItemNode(item: WorkspaceItem) {
    setError('');
    setNotice('');
    if (item.moduleId && !expandedModules.includes(item.moduleId)) {
      setExpandedModules((prev) => [...prev, item.moduleId]);
    }
    if (item.topicIds.length === 1 && !expandedTopics.includes(item.topicIds[0])) {
      setExpandedTopics((prev) => [...prev, item.topicIds[0]]);
    }
    setSelected({type: 'item', id: item.id});
  }

  async function downloadArchive(url: string, fallbackName: string) {
    setBusy(true);
    setError('');
    try {
      const response = await fetch(url, {cache: 'no-store'});
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        throw new Error(body?.error || 'Не удалось подготовить архив.');
      }
      const blob = await response.blob();
      const objUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = objUrl;
      a.download = fallbackName;
      a.click();
      setTimeout(() => URL.revokeObjectURL(objUrl), 1000);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Не удалось скачать архив.');
    } finally {
      setBusy(false);
    }
  }

  function downloadContentZip(scope: 'course' | 'module' | 'topic' | 'item', targetId?: string, formatVersion?: string) {
    const params = new URLSearchParams();
    if (scope !== 'course') {
      params.set('scope', scope);
      if (targetId) params.set('targetId', targetId);
    }
    if (formatVersion) params.set('formatVersion', formatVersion);
    const qs = params.toString() ? `?${params.toString()}` : '';
    const fileName =
      scope === 'module' && targetId
        ? `rozephyr-module-${targetId}.zip`
        : scope === 'topic' && targetId
          ? `rozephyr-topic-${targetId}.zip`
          : scope === 'item' && targetId
            ? `rozephyr-item-${targetId}.zip`
            : formatVersion
              ? `rozephyr-content-${formatVersion}.zip`
              : 'rozephyr-content.zip';
    void downloadArchive(`/api/relational${base}/content-v3/export${qs}`, fileName);
  }

  function downloadSessionPreviewZip(itemId: string, ticketId?: string) {
    const params = new URLSearchParams();
    if (ticketId) params.set('ticketId', ticketId);
    const qs = params.toString() ? `?${params.toString()}` : '';
    void downloadArchive(`/api/relational${base}/items-v3/${part(itemId)}/session-preview${qs}`, `session-${itemId}.zip`);
  }

  async function runPlanUpsert(itemId: string, opts?: {position?: number; required?: boolean}, msg = 'Учебный план обновлён.') {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await relationalRequest(`${base}/mentor-v3/plan-items/upsert`, {itemId, ...opts});
      await reloadAll();
      setNotice(msg);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Не удалось обновить учебный план.');
    } finally {
      setBusy(false);
    }
  }

  async function runPlanRemove(itemId: string) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await relationalRequest(`${base}/mentor-v3/plan-items/remove`, {itemId, unpublish: true});
      await reloadAll();
      setNotice(`Материал ${itemId} убран из активного учебного плана. История учеников сохранена.`);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Не удалось убрать материал из плана.');
    } finally {
      setBusy(false);
    }
  }

  async function runTopicVisibility(topicId: string, action: 'include' | 'exclude') {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await relationalRequest(`${base}/mentor-v3/topics/${part(topicId)}/visibility`, {action});
      await reloadAll();
      setNotice(
        action === 'exclude'
          ? `Тема ${topicId} и её уроки убраны из активного учебного плана.`
          : `Тема ${topicId} и её уроки включены в учебный план.`
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Не удалось изменить статус темы.');
    } finally {
      setBusy(false);
    }
  }

  async function runModuleAction(moduleId: string, action: 'include' | 'exclude' | 'move', direction?: 'up' | 'down') {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await relationalRequest(`${base}/mentor-v3/modules/${part(moduleId)}`, {action, direction});
      setConfirmExcludeModule(null);
      await reloadAll();
      setNotice(
        action === 'exclude'
          ? `Модуль ${moduleId} скрыт из курса. Прошлые результаты учеников сохранены.`
          : action === 'include'
            ? `Модуль ${moduleId} опубликован и включён в курс.`
            : `Порядок модуля ${moduleId} обновлён.`
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Не удалось обновить модуль.');
    } finally {
      setBusy(false);
    }
  }

  const orderedSequenceItems = useMemo(() => {
    if (!workspace) return [];
    const active: WorkspaceItem[] = [];
    for (const mod of workspace.modules) {
      const modItems = workspace.items
        .filter((i) => i.moduleId === mod.id)
        .sort(
          (a, b) =>
            (a.inPlan === b.inPlan ? 0 : a.inPlan ? -1 : 1) ||
            (a.planPosition ?? Number.MAX_SAFE_INTEGER) - (b.planPosition ?? Number.MAX_SAFE_INTEGER) ||
            a.id.localeCompare(b.id)
        );
      active.push(...modItems);
    }
    return active;
  }, [workspace]);

  const filteredCatalog = useMemo(() => {
    if (!workspace) return [];
    const unplannedIds = new Set(workspace.items.filter((i) => !i.inPlan).map((i) => i.id));
    const q = catalogSearch.trim().toLowerCase();
    return workspace.entities.filter((e) => {
      if (catalogFilter === 'unplanned' && !unplannedIds.has(e.id) && e.publishedRevision !== null) return false;
      if (catalogFilter === 'lessons' && !['lesson', 'remedial'].includes(e.kind)) return false;
      if (catalogFilter === 'assessments' && !['control_work', 'exam'].includes(e.kind)) return false;
      if (catalogFilter === 'topics' && e.kind !== 'topic') return false;
      if (catalogFilter === 'modules' && e.kind !== 'module') return false;
      if (catalogFilter === 'other' && ['module', 'topic', 'lesson', 'remedial', 'control_work', 'exam'].includes(e.kind)) return false;
      if (q && !e.id.toLowerCase().includes(q) && !e.title.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [workspace, catalogFilter, catalogSearch]);

  if (loading && !workspace) {
    return <p className="text-violet-200">Загружаем структуру курса…</p>;
  }
  if (!workspace) {
    return <p role="alert" className="text-rose-300">{error || 'Не удалось загрузить данные курса.'}</p>;
  }

  const publishedModules = workspace.modules.filter((m) => m.published);
  const currentModule =
    selected.type === 'module'
      ? workspace.modules.find((m) => m.id === selected.id) || null
      : selected.type === 'topic'
        ? workspace.modules.find((m) => m.id === workspace.topics.find((t) => t.id === selected.id)?.moduleId) || null
        : selected.type === 'item'
          ? workspace.modules.find((m) => m.id === workspace.items.find((i) => i.id === selected.id)?.moduleId) || null
          : null;
  const currentTopic = selected.type === 'topic' ? workspace.topics.find((t) => t.id === selected.id) || null : null;
  const currentItem = selected.type === 'item' ? workspace.items.find((i) => i.id === selected.id) || null : null;

  const seqIndex = currentItem ? orderedSequenceItems.findIndex((i) => i.id === currentItem.id) : -1;
  const prevItem = seqIndex > 0 ? orderedSequenceItems[seqIndex - 1] : null;
  const nextItem = seqIndex >= 0 && seqIndex < orderedSequenceItems.length - 1 ? orderedSequenceItems[seqIndex + 1] : null;

  return (
    <div className="grid items-start gap-5 lg:grid-cols-[minmax(16rem,23rem)_minmax(0,1fr)]">
      {/* LEFT INTERACTIVE TREE */}
      <aside
        aria-label="Проводник учебного плана"
        className="rounded-2xl border border-violet-300/25 bg-[#171127] p-3 shadow-lg lg:sticky lg:top-20"
      >
        <div className="flex items-center justify-between gap-2 px-2 py-2">
          <h2 className="font-semibold text-violet-100">Учебный план</h2>
          <button
            type="button"
            onClick={() => {
              setSelected({type: 'course'});
              setError('');
              setNotice('');
            }}
            className={`rounded-md px-2 py-1 text-xs ${selected.type === 'course' ? 'bg-violet-300/20 font-semibold text-violet-100' : 'text-violet-200 underline hover:text-white'}`}
          >
            Весь курс
          </button>
        </div>

        <div className="flex flex-wrap gap-x-3 gap-y-1 border-b border-violet-300/15 px-2 pb-3 pt-1 text-xs">
          <span className="text-violet-200">● Модули</span>
          <span className="text-sky-200">● Темы</span>
          <span className="text-indigo-200">● Занятия и КР</span>
        </div>

        <nav aria-label="Модули, темы и занятия" className="max-h-[68vh] overflow-auto pr-0.5">
          {workspace.modules.map((m) => {
            const modOpen = expandedModules.includes(m.id);
            const modSelected = selected.type === 'module' && selected.id === m.id;
            const modTopics = workspace.topics.filter((t) => t.moduleId === m.id);
            const topicIdSet = new Set(modTopics.map((t) => t.id));
            const moduleLevelItems = workspace.items.filter(
              (item) =>
                item.moduleId === m.id &&
                (item.topicIds.length !== 1 || !topicIdSet.has(item.topicIds[0]))
            );

            return (
              <details
                key={m.id}
                open={modOpen}
                className={`mt-2 rounded-lg p-2 transition-colors ${modSelected ? 'bg-[#49345f] ring-1 ring-violet-300/50' : m.published ? 'bg-[#30213f]' : 'bg-[#22192e] opacity-80'}`}
              >
                <summary
                  onClick={(e) => {
                    e.preventDefault();
                    selectModuleNode(m.id);
                  }}
                  className="flex cursor-pointer list-none items-start gap-2 text-sm font-semibold text-violet-50"
                >
                  {modOpen ? (
                    <ChevronDown size={16} className="mt-0.5 shrink-0 text-violet-200" />
                  ) : (
                    <ChevronRight size={16} className="mt-0.5 shrink-0 text-violet-200" />
                  )}
                  <Folder size={16} className="mt-0.5 shrink-0 text-violet-300" />
                  <span className="min-w-0 flex-1">
                    <span className="block">
                      {m.id} · {m.title}
                    </span>
                    {!m.published && <span className="mt-0.5 inline-block text-[11px] font-normal text-amber-200">Скрыт из курса</span>}
                  </span>
                </summary>

                {modOpen && (
                  <div className="ml-3 mt-2 space-y-1.5 border-l-2 border-sky-300/25 pl-2">
                    {modTopics.map((t) => {
                      const topOpen = expandedTopics.includes(t.id);
                      const topSelected = selected.type === 'topic' && selected.id === t.id;
                      const topicItems = workspace.items.filter(
                        (item) => item.moduleId === m.id && item.topicIds.length === 1 && item.topicIds[0] === t.id
                      );
                      return (
                        <details
                          key={t.id}
                          open={topOpen}
                          className={`rounded-lg p-2 transition-colors ${topSelected ? 'bg-[#313c60] ring-1 ring-sky-300/50' : t.published ? 'bg-[#1c2c40]' : 'bg-[#182130] opacity-80'}`}
                        >
                          <summary
                            onClick={(e) => {
                              e.preventDefault();
                              selectTopicNode(m.id, t.id);
                            }}
                            className="flex cursor-pointer list-none items-start gap-1.5 text-sm font-semibold text-sky-50"
                          >
                            {topOpen ? (
                              <ChevronDown size={15} className="mt-0.5 shrink-0 text-sky-200" />
                            ) : (
                              <ChevronRight size={15} className="mt-0.5 shrink-0 text-sky-200" />
                            )}
                            <FolderOpen size={15} className="mt-0.5 shrink-0 text-sky-300" />
                            <span className="min-w-0 flex-1">
                              <span className="block">
                                {t.id} · {t.title}
                              </span>
                              <span className="mt-0.5 block text-[11px] font-normal text-sky-200/80">
                                Занятий: {topicItems.length}
                                {!t.published ? ' · вне плана' : ''}
                              </span>
                            </span>
                          </summary>

                          {topOpen && (
                            <div className="ml-2 mt-1.5 space-y-1 border-l border-sky-300/20 pl-2">
                              {topicItems.map((item) => {
                                const isSel = selected.type === 'item' && selected.id === item.id;
                                return (
                                  <button
                                    key={item.id}
                                    type="button"
                                    onClick={() => openItemNode(item)}
                                    className={`flex w-full items-start gap-2 rounded-lg border-l-[3px] px-2.5 py-2 text-left text-sm transition-colors ${
                                      item.inPlan
                                        ? 'border-sky-300 bg-[#1c2943] text-slate-100 hover:bg-[#293b5a]'
                                        : 'border-amber-300/60 bg-[#232238] text-slate-200 hover:bg-[#2d2b47]'
                                    } ${isSel ? 'ring-2 ring-inset ring-sky-200' : ''}`}
                                  >
                                    <FileText size={14} className="mt-0.5 shrink-0 text-sky-200" />
                                    <span className="min-w-0 flex-1">
                                      <span className="block font-semibold">
                                        {item.id} · {item.title}
                                      </span>
                                      <span className="mt-0.5 block text-xs text-sky-200">
                                        {item.inPlan ? `#${item.planPosition} в плане` : 'Вне плана'}
                                        {!item.required ? ' · доп.' : ''}
                                      </span>
                                    </span>
                                  </button>
                                );
                              })}
                              {!topicItems.length && (
                                <p className="px-2 py-1 text-xs text-slate-400">В этой теме пока нет занятий.</p>
                              )}
                            </div>
                          )}
                        </details>
                      );
                    })}

                    {moduleLevelItems.map((item) => {
                      const isSel = selected.type === 'item' && selected.id === item.id;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() => openItemNode(item)}
                          className={`flex w-full items-start gap-2 rounded-lg border-l-[3px] px-2.5 py-2 text-left text-sm transition-colors ${
                            item.inPlan
                              ? 'border-indigo-300 bg-[#292544] text-indigo-100 hover:bg-[#37315a]'
                              : 'border-amber-300/60 bg-[#262038] text-slate-200 hover:bg-[#322949]'
                          } ${isSel ? 'ring-2 ring-inset ring-sky-200' : ''}`}
                        >
                          <FileText size={14} className="mt-0.5 shrink-0 text-indigo-200" />
                          <span className="min-w-0 flex-1">
                            <span className="block font-semibold">
                              {item.id} · {item.title}
                            </span>
                            <span className="mt-0.5 block text-xs text-indigo-200">
                              {kindName[item.kind] || item.kind} · {item.inPlan ? `#${item.planPosition} в плане` : 'Вне плана'}
                            </span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </details>
            );
          })}

          {!workspace.modules.length && (
            <p className="px-2 py-3 text-sm text-slate-400">В курсе пока нет модулей.</p>
          )}
        </nav>
      </aside>

      {/* RIGHT CONTEXTUAL WORKSPACE */}
      <div className="min-w-0 space-y-5">
        {error && (
          <p role="alert" className="rounded-xl border border-rose-400/30 bg-rose-950/40 p-4 text-sm text-rose-200">
            {error}
          </p>
        )}
        {notice && (
          <p role="status" className="rounded-xl border border-sky-400/30 bg-sky-950/35 p-4 text-sm text-sky-200">
            {notice}
          </p>
        )}

        {/* ==================== 1. COURSE LEVEL ==================== */}
        {selected.type === 'course' && (
          <>
            {workspace.canManageContent && (
              <RelationalV3Content
                key={`upload-course-${courseId}`}
                courseId={courseId}
                onUpdated={reloadAll}
              />
            )}

            {workspace.summary.total > 0 && (
              <section className={panel}>
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <h2 className="text-lg font-semibold text-violet-100">Экспорт архивов курса и модулей</h2>
                    <p className="mt-1.5 text-sm leading-relaxed text-slate-300">
                      Каждый модуль можно скачать отдельным независимым архивом <code className="text-violet-200">Content ZIP</code> (удобно при нескольких модулях), либо выгрузить весь курс единым пакетом.
                    </p>
                  </div>
                </div>

                {workspace.modules.length > 0 && (
                  <div className="mt-4 space-y-2">
                    <p className="text-xs font-semibold uppercase tracking-wider text-violet-200">По модулям</p>
                    <div className="flex flex-wrap gap-2">
                      {workspace.modules.map((m) =>
                        m.contractVersionsInModule.length > 1 ? (
                          m.contractVersionsInModule.map((ver) => (
                            <button
                              key={`${m.id}-${ver}`}
                              type="button"
                              disabled={busy || !workspace.canManageContent}
                              onClick={() => downloadContentZip('module', m.id, ver)}
                              className={btn}
                            >
                              <Download size={15} className="mr-1.5" />
                              Скачать модуль {m.id} ({ver})
                            </button>
                          ))
                        ) : (
                          <button
                            key={m.id}
                            type="button"
                            disabled={busy || !workspace.canManageContent}
                            onClick={() => downloadContentZip('module', m.id)}
                            className={btn}
                          >
                            <Download size={15} className="mr-1.5" />
                            Скачать модуль {m.id}
                          </button>
                        )
                      )}
                    </div>
                  </div>
                )}

                <div className="mt-4 border-t border-violet-300/15 pt-4">
                  <p className="text-xs font-semibold uppercase tracking-wider text-slate-300">Весь курс целиком</p>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    {workspace.contractVersions.length > 1 ? (
                      <>
                        {workspace.contractVersions.map((ver) => (
                          <button
                            key={ver}
                            type="button"
                            disabled={busy || !workspace.canManageContent}
                            onClick={() => downloadContentZip('course', undefined, ver)}
                            className={btn}
                          >
                            <Download size={15} className="mr-1.5" />
                            Скачать пакет курса ({ver})
                          </button>
                        ))}
                        <span className="text-xs text-slate-400">
                          В курсе есть материалы версий 1.0 и 1.1 — они выгружаются раздельно по версиям контракта.
                        </span>
                      </>
                    ) : (
                      <button
                        type="button"
                        disabled={busy || !workspace.canManageContent}
                        onClick={() => downloadContentZip('course')}
                        className={btn}
                      >
                        <Download size={15} className="mr-1.5" />
                        Скачать пакет курса
                      </button>
                    )}
                  </div>
                </div>
              </section>
            )}

            {workspace.summary.total > 0 && (
              <section className={panel}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="text-lg font-semibold text-violet-100">Структура и состав материалов курса</h2>
                    <p className="mt-1 text-sm text-slate-300">
                      Выберите модуль, тему или занятие в дереве слева либо в списке ниже, чтобы открыть карточку, скачать архив занятия или изменить учебный план.
                    </p>
                  </div>
                </div>

                <div className="mt-4 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                  <div className="rounded-xl bg-[#151022] p-3">
                    <span className="text-xs text-slate-400">Модули</span>
                    <p className="mt-1 text-xl font-semibold text-violet-100">
                      {publishedModules.length} / {workspace.summary.modules}
                    </p>
                  </div>
                  <div className="rounded-xl bg-[#151022] p-3">
                    <span className="text-xs text-slate-400">Темы</span>
                    <p className="mt-1 text-xl font-semibold text-sky-100">{workspace.summary.topics}</p>
                  </div>
                  <div className="rounded-xl bg-[#151022] p-3">
                    <span className="text-xs text-slate-400">Уроки (в плане / всего)</span>
                    <p className="mt-1 text-xl font-semibold text-sky-200">
                      {workspace.items.filter((i) => ['lesson', 'remedial'].includes(i.kind) && i.inPlan).length} /{' '}
                      {workspace.summary.lessons + workspace.summary.remedials}
                    </p>
                  </div>
                  <div className="rounded-xl bg-[#151022] p-3">
                    <span className="text-xs text-slate-400">КР и экзамены</span>
                    <p className="mt-1 text-xl font-semibold text-indigo-200">
                      {workspace.summary.controlWorks + workspace.summary.exams}
                    </p>
                  </div>
                </div>

                {workspace.modules.length > 0 && (
                  <div className="mt-4 space-y-2">
                    <h3 className="text-xs font-semibold uppercase tracking-wider text-violet-200">Модули курса и их порядок</h3>
                    {workspace.modules.map((m) => {
                      const pubIdx = publishedModules.findIndex((pm) => pm.id === m.id);
                      const modLessons = workspace.items.filter((i) => i.moduleId === m.id);
                      const activeCount = modLessons.filter((i) => i.inPlan).length;
                      return (
                        <div
                          key={m.id}
                          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-violet-300/15 bg-[#151022] p-3.5"
                        >
                          <div className="min-w-48 flex-1">
                            <button
                              type="button"
                              onClick={() => selectModuleNode(m.id)}
                              className="text-left font-semibold text-violet-100 hover:text-sky-200 hover:underline"
                            >
                              {m.id} · {m.title}
                            </button>
                            <p className="mt-1 text-xs text-slate-400">
                              {m.published ? 'Опубликован в курсе' : 'Скрыт из курса'} · В плане: {activeCount} из {modLessons.length} мероприятий · Контракт {m.contractVersion}
                            </p>
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5">
                            {workspace.canManageContent && m.published && publishedModules.length > 1 && (
                              <>
                                <button
                                  type="button"
                                  aria-label={`Переместить модуль ${m.id} выше`}
                                  disabled={busy || pubIdx <= 0}
                                  onClick={() => void runModuleAction(m.id, 'move', 'up')}
                                  className={smallBtn}
                                >
                                  <ArrowUp size={14} />
                                </button>
                                <button
                                  type="button"
                                  aria-label={`Переместить модуль ${m.id} ниже`}
                                  disabled={busy || pubIdx < 0 || pubIdx >= publishedModules.length - 1}
                                  onClick={() => void runModuleAction(m.id, 'move', 'down')}
                                  className={smallBtn}
                                >
                                  <ArrowDown size={14} />
                                </button>
                              </>
                            )}
                            <button type="button" onClick={() => selectModuleNode(m.id)} className={smallBtn}>
                              Открыть
                            </button>
                            {workspace.canManageContent &&
                              (m.published ? (
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() => void runModuleAction(m.id, 'exclude')}
                                  className={smallBtn}
                                >
                                  <EyeOff size={13} className="mr-1" />
                                  Скрыть
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() => void runModuleAction(m.id, 'include')}
                                  className={smallBtn}
                                >
                                  <Eye size={13} className="mr-1" />
                                  Включить в курс
                                </button>
                              ))}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

                <details className="mt-4 rounded-xl border border-violet-300/15 bg-[#151022] p-3.5 text-sm">
                  <summary className="cursor-pointer font-medium text-violet-200">
                    Подробный реестр сущностей пакета ({workspace.summary.total} · навыки: {workspace.summary.skills}, связи: {workspace.summary.relations}, банки: {workspace.summary.assessmentBanks})
                  </summary>
                  <div className="mt-3 space-y-3">
                    <div className="flex flex-wrap items-center gap-2">
                      {(
                        [
                          ['all', 'Все'],
                          ['unplanned', 'Вне плана / скрытые'],
                          ['lessons', 'Уроки'],
                          ['assessments', 'КР и экзамены'],
                          ['topics', 'Темы'],
                          ['modules', 'Модули'],
                          ['other', 'Навыки, связи, банки'],
                        ] as const
                      ).map(([id, label]) => (
                        <button
                          key={id}
                          type="button"
                          onClick={() => setCatalogFilter(id)}
                          className={`rounded-md px-2.5 py-1 text-xs ${
                            catalogFilter === id ? 'bg-violet-300 text-[#171127] font-semibold' : 'bg-[#211934] text-slate-300 hover:bg-violet-300/15'
                          }`}
                        >
                          {label}
                        </button>
                      ))}
                      <div className="relative ml-auto min-w-48 flex-1 sm:max-w-xs">
                        <Search size={14} className="pointer-events-none absolute left-2.5 top-2.5 text-slate-400" />
                        <input
                          value={catalogSearch}
                          onChange={(e) => setCatalogSearch(e.target.value)}
                          placeholder="Поиск по коду или названию…"
                          aria-label="Поиск материала"
                          className="w-full rounded-lg border border-violet-300/20 bg-[#110d1b] py-1.5 pl-8 pr-3 text-xs text-white"
                        />
                      </div>
                    </div>

                    <ul className="max-h-64 space-y-1 overflow-auto text-xs text-slate-300">
                      {filteredCatalog.map((entry) => {
                        const clickable = ['module', 'topic', 'lesson', 'remedial', 'control_work', 'exam'].includes(entry.kind);
                        return (
                          <li
                            key={entry.id}
                            className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-[#1b1429] px-3 py-2"
                          >
                            <div className="min-w-0 flex-1">
                              {clickable ? (
                                <button
                                  type="button"
                                  onClick={() => {
                                    if (entry.kind === 'module') selectModuleNode(entry.id);
                                    else if (entry.kind === 'topic') selectTopicNode(entry.moduleId || '', entry.id);
                                    else {
                                      const found = workspace.items.find((i) => i.id === entry.id);
                                      if (found) openItemNode(found);
                                    }
                                  }}
                                  className="text-left font-semibold text-sky-200 hover:underline"
                                >
                                  {entry.id} · {entry.title}
                                </button>
                              ) : (
                                <span className="font-medium text-slate-200">
                                  {entry.id} · {entry.title}
                                </span>
                              )}
                            </div>
                            <div className="flex items-center gap-2 text-[11px] text-slate-400">
                              <span>{kindName[entry.kind] || entry.kind}</span>
                              <span>ред. {entry.latestRevision}</span>
                              <span>v{entry.contractVersion}</span>
                              <span className={entry.publishedRevision !== null ? 'text-emerald-300' : 'text-amber-300'}>
                                {entry.publishedRevision !== null ? 'опубликован' : 'скрыт'}
                              </span>
                            </div>
                          </li>
                        );
                      })}
                      {!filteredCatalog.length && <li className="py-2 text-slate-400">Ничего не найдено.</li>}
                    </ul>
                  </div>
                </details>
              </section>
            )}

            {workspace.canManageContent && <RelationalFirstLessonInstruction key={`first-${courseId}`} courseId={courseId} />}

            {workspace.legacyLibraryFilesCount > 0 && (
              <details className="rounded-2xl border border-sky-300/25 bg-[#1c263c] p-5">
                <summary className="cursor-pointer font-semibold text-sky-100">
                  <BookOpen size={17} className="mr-2 inline text-sky-200" />
                  Архивные файлы старой библиотеки ({workspace.legacyLibraryFilesCount})
                </summary>
                <div className="mt-4">
                  <RelationalLibrary key={`${courseId}-GLOBAL`} courseId={courseId} initialEntity="GLOBAL" />
                </div>
              </details>
            )}
          </>
        )}

        {/* ==================== 2. MODULE LEVEL ==================== */}
        {selected.type === 'module' && currentModule && (
          <>
            <div className="flex flex-wrap items-center gap-2 text-xs text-violet-200">
              <button type="button" onClick={() => setSelected({type: 'course'})} className={smallBtn}>
                <ArrowLeft size={13} className="mr-1" />
                Весь курс
              </button>
              <span>/</span>
              <span className="font-semibold text-white">{currentModule.id}</span>
            </div>

            <section className="rounded-2xl border border-violet-300/30 bg-[#261b36] p-5">
              <div className="flex flex-wrap items-center gap-2 text-xs font-semibold uppercase tracking-wider text-violet-200">
                <span>Модуль</span>
                <span>·</span>
                <span className={currentModule.published ? 'text-emerald-300' : 'text-amber-300'}>
                  {currentModule.published ? 'Опубликован в курсе' : 'Скрыт из курса'}
                </span>
                <span>·</span>
                <span>Редакция #{currentModule.latestRevision}</span>
                <span>·</span>
                <span>Контракт {currentModule.contractVersion}</span>
              </div>
              <h2 className="mt-2 text-2xl font-semibold text-white">
                {currentModule.id} · {currentModule.title}
              </h2>
              {currentModule.description && (
                <p className="mt-3 text-sm leading-relaxed text-slate-200">{currentModule.description}</p>
              )}
              {currentModule.goal && (
                <p className="mt-2 text-xs leading-relaxed text-violet-200">Цель: {currentModule.goal}</p>
              )}

              <div className="mt-4 flex flex-wrap gap-2">
                {currentModule.contractVersionsInModule.length > 1 ? (
                  currentModule.contractVersionsInModule.map((ver) => (
                    <button
                      key={ver}
                      type="button"
                      disabled={busy || !workspace.canManageContent}
                      onClick={() => downloadContentZip('module', currentModule.id, ver)}
                      className={primaryBtn}
                    >
                      <Download size={15} className="mr-1.5" />
                      Скачать архив модуля ({ver})
                    </button>
                  ))
                ) : (
                  <button
                    type="button"
                    disabled={busy || !workspace.canManageContent}
                    onClick={() => downloadContentZip('module', currentModule.id)}
                    className={primaryBtn}
                  >
                    <Download size={15} className="mr-1.5" />
                    Скачать архив модуля (Content ZIP)
                  </button>
                )}

                {workspace.canManageContent &&
                  (currentModule.published ? (
                    confirmExcludeModule === currentModule.id ? (
                      <div className="flex flex-wrap items-center gap-2 rounded-lg border border-rose-400/35 bg-rose-950/40 px-3 py-1.5 text-xs text-rose-100">
                        <span>Скрыть модуль из курса учеников? (История отчётов сохранится)</span>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void runModuleAction(currentModule.id, 'exclude')}
                          className={dangerBtn}
                        >
                          Подтвердить скрытие
                        </button>
                        <button type="button" onClick={() => setConfirmExcludeModule(null)} className={smallBtn}>
                          Отмена
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => setConfirmExcludeModule(currentModule.id)}
                        className={dangerBtn}
                      >
                        <EyeOff size={15} className="mr-1.5" />
                        Убрать модуль из курса
                      </button>
                    )
                  ) : (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void runModuleAction(currentModule.id, 'include')}
                      className={btn}
                    >
                      <Eye size={15} className="mr-1.5" />
                      Опубликовать и включить модуль в курс
                    </button>
                  ))}
              </div>
            </section>

            {/* Module Plan Management */}
            {(() => {
              const modPlanItems = workspace.items
                .filter((i) => i.moduleId === currentModule.id && i.inPlan)
                .sort((a, b) => (a.planPosition ?? 0) - (b.planPosition ?? 0));
              const modUnplannedItems = workspace.items.filter((i) => i.moduleId === currentModule.id && !i.inPlan);
              const modTopics = workspace.topics.filter((t) => t.moduleId === currentModule.id);

              return (
                <>
                  <section className={panel}>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <h3 className="text-lg font-semibold text-violet-100">
                          Темы модуля ({modTopics.length})
                        </h3>
                        <p className="mt-1 text-xs text-slate-400">
                          Нажмите на тему, чтобы перейти к её занятиям, скачать архив темы или управлять её включением в план.
                        </p>
                      </div>
                    </div>
                    <div className="mt-3 grid gap-2 sm:grid-cols-2">
                      {modTopics.map((t) => {
                        const count = workspace.items.filter((i) => i.topicIds.includes(t.id)).length;
                        return (
                          <button
                            key={t.id}
                            type="button"
                            onClick={() => selectTopicNode(currentModule.id, t.id)}
                            className="flex items-start justify-between gap-2 rounded-xl border border-sky-300/20 bg-[#162235] p-3 text-left hover:border-sky-300/50"
                          >
                            <div>
                              <p className="font-semibold text-sky-100">
                                {t.id} · {t.title}
                              </p>
                              <p className="mt-1 text-xs text-slate-300">
                                Связанных мероприятий: {count} · {t.published ? 'Активна' : 'Вне плана'}
                              </p>
                            </div>
                            <ArrowRight size={15} className="mt-1 shrink-0 text-sky-300" />
                          </button>
                        );
                      })}
                    </div>
                  </section>

                  <section className={panel}>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <h3 className="text-lg font-semibold text-violet-100">
                          Учебный план модуля ({modPlanItems.length})
                        </h3>
                        <p className="mt-1 text-xs text-slate-400">
                          Управляет точной последовательностью прохождения уроков, контрольных и экзаменов учениками.
                        </p>
                      </div>
                      {workspace.canManageContent && !modPlanItems.length && modUnplannedItems.length > 0 && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void runModuleAction(currentModule.id, 'include')}
                          className={primaryBtn}
                        >
                          <Layers size={15} className="mr-1.5" />
                          Сформировать и опубликовать план модуля
                        </button>
                      )}
                    </div>

                    {modPlanItems.length > 0 ? (
                      <div className="mt-3 max-h-96 space-y-1.5 overflow-auto pr-1">
                        {modPlanItems.map((item, idx) => (
                          <div
                            key={item.id}
                            className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-violet-300/15 bg-[#151022] px-3 py-2.5 text-sm"
                          >
                            <div className="min-w-48 flex-1">
                              <button
                                type="button"
                                onClick={() => openItemNode(item)}
                                className="text-left font-semibold text-sky-100 hover:text-sky-300 hover:underline"
                              >
                                #{item.planPosition} · {item.id} · {item.title}
                              </button>
                              <p className="mt-0.5 text-xs text-slate-400">
                                {kindName[item.kind] || item.kind} · {item.required ? 'Обязательное' : 'Дополнительное'}
                                {item.blocksNext ? ' · Блокирует дальше' : ''}
                              </p>
                            </div>
                            <div className="flex flex-wrap items-center gap-1.5">
                              <button
                                type="button"
                                title="Скачать учебный архив занятия (Session ZIP)"
                                disabled={busy}
                                onClick={() => downloadSessionPreviewZip(item.id)}
                                className={smallBtn}
                              >
                                <Download size={13} className="mr-1" />
                                Session ZIP
                              </button>
                              {workspace.canManageContent && (
                                <>
                                  <button
                                    type="button"
                                    aria-label={`Переместить ${item.id} выше`}
                                    disabled={busy || idx === 0}
                                    onClick={() => void runPlanUpsert(item.id, {position: idx})}
                                    className={smallBtn}
                                  >
                                    <ArrowUp size={13} />
                                  </button>
                                  <button
                                    type="button"
                                    aria-label={`Переместить ${item.id} ниже`}
                                    disabled={busy || idx === modPlanItems.length - 1}
                                    onClick={() => void runPlanUpsert(item.id, {position: idx + 2})}
                                    className={smallBtn}
                                  >
                                    <ArrowDown size={13} />
                                  </button>
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => void runPlanRemove(item.id)}
                                    className={smallBtn}
                                    title="Убрать из учебного плана"
                                  >
                                    <Trash2 size={13} className="text-rose-300" />
                                  </button>
                                </>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <p className="mt-3 text-sm text-slate-400">Активный учебный план для модуля пока не опубликован.</p>
                    )}

                    {modUnplannedItems.length > 0 && (
                      <div className="mt-4 border-t border-violet-300/15 pt-4">
                        <h4 className="text-xs font-semibold uppercase tracking-wider text-amber-200">
                          Загруженные материалы вне учебного плана ({modUnplannedItems.length})
                        </h4>
                        <div className="mt-2 space-y-1.5">
                          {modUnplannedItems.map((item) => (
                            <div
                              key={item.id}
                              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-300/20 bg-[#20192b] px-3 py-2 text-sm"
                            >
                              <div>
                                <button
                                  type="button"
                                  onClick={() => openItemNode(item)}
                                  className="text-left font-semibold text-amber-100 hover:underline"
                                >
                                  {item.id} · {item.title}
                                </button>
                                <p className="text-xs text-slate-400">
                                  {kindName[item.kind] || item.kind}
                                  {item.draftRubric ? ' · Черновые критерии (draftOnly)' : ''}
                                </p>
                              </div>
                              {workspace.canManageContent && (
                                <button
                                  type="button"
                                  disabled={busy || item.draftRubric}
                                  onClick={() => void runPlanUpsert(item.id, undefined, `Материал ${item.id} добавлен в учебный план.`)}
                                  className={smallBtn}
                                >
                                  <Plus size={13} className="mr-1" />В учебный план
                                </button>
                              )}
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </section>
                </>
              );
            })()}

            {workspace.canManageContent && (
              <RelationalV3Content
                key={`upload-mod-${currentModule.id}`}
                courseId={courseId}
                title={`Загрузить обновление модуля ${currentModule.id} или новую тему (ZIP)`}
                hint="Загрузите обновлённый архив модуля, отдельной темы или нового занятия. После проверки появится сводка изменений."
                onUpdated={reloadAll}
              />
            )}
          </>
        )}

        {/* ==================== 3. TOPIC LEVEL ==================== */}
        {selected.type === 'topic' && currentTopic && (
          <>
            <div className="flex flex-wrap items-center gap-2 text-xs text-sky-200">
              <button type="button" onClick={() => setSelected({type: 'course'})} className={smallBtn}>
                <ArrowLeft size={13} className="mr-1" />
                Весь курс
              </button>
              {currentModule && (
                <>
                  <span>/</span>
                  <button type="button" onClick={() => selectModuleNode(currentModule.id)} className={smallBtn}>
                    {currentModule.id}
                  </button>
                </>
              )}
              <span>/</span>
              <span className="font-semibold text-white">{currentTopic.id}</span>
            </div>

            <section className="rounded-2xl border border-sky-300/30 bg-[#1b2a3d] p-5">
              <div className="flex flex-wrap items-center gap-2 text-xs font-semibold uppercase tracking-wider text-sky-200">
                <span>Тема модуля {currentTopic.moduleId}</span>
                <span>·</span>
                <span className={currentTopic.published ? 'text-emerald-300' : 'text-amber-300'}>
                  {currentTopic.published ? 'В курсе' : 'Снята с публикации'}
                </span>
                <span>·</span>
                <span>Редакция #{currentTopic.latestRevision}</span>
                <span>·</span>
                <span>Контракт {currentTopic.contractVersion}</span>
              </div>
              <h2 className="mt-2 text-2xl font-semibold text-white">
                {currentTopic.id} · {currentTopic.title}
              </h2>
              {(detail?.id === currentTopic.id ? detail.description : currentTopic.description) && (
                <p className="mt-3 text-sm leading-relaxed text-slate-200">
                  {detail?.id === currentTopic.id ? detail.description : currentTopic.description}
                </p>
              )}
              {detail?.id === currentTopic.id && detail.learningGoals.length > 0 && (
                <ul className="mt-3 list-inside list-disc space-y-1 text-xs text-sky-100/90">
                  {detail.learningGoals.map((g) => (
                    <li key={g}>{g}</li>
                  ))}
                </ul>
              )}

              <div className="mt-4 flex flex-wrap gap-2">
                {currentTopic.contractVersionsInTopic.length > 1 ? (
                  currentTopic.contractVersionsInTopic.map((ver) => (
                    <button
                      key={ver}
                      type="button"
                      disabled={busy || !workspace.canManageContent}
                      onClick={() => downloadContentZip('topic', currentTopic.id, ver)}
                      className={primaryBtn}
                    >
                      <Download size={15} className="mr-1.5" />
                      Скачать тему ({ver})
                    </button>
                  ))
                ) : (
                  <button
                    type="button"
                    disabled={busy || !workspace.canManageContent}
                    onClick={() => downloadContentZip('topic', currentTopic.id)}
                    className={primaryBtn}
                  >
                    <Download size={15} className="mr-1.5" />
                    Скачать архив темы (Content ZIP)
                  </button>
                )}

                {workspace.canManageContent &&
                  (currentTopic.published &&
                  workspace.items.some((i) => i.topicIds.length === 1 && i.topicIds[0] === currentTopic.id && i.inPlan) ? (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void runTopicVisibility(currentTopic.id, 'exclude')}
                      className={dangerBtn}
                    >
                      <EyeOff size={15} className="mr-1.5" />
                      Убрать тему из учебного плана
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void runTopicVisibility(currentTopic.id, 'include')}
                      className={btn}
                    >
                      <Plus size={15} className="mr-1.5" />
                      Включить тему и её занятия в учебный план
                    </button>
                  ))}
              </div>
            </section>

            <section className={panel}>
              <h3 className="text-lg font-semibold text-violet-100">Занятия темы {currentTopic.id}</h3>
              <p className="mt-1 text-xs text-slate-400">
                Откройте любое занятие для просмотра теории и заданий либо сразу скачайте его учебный архив.
              </p>
              <div className="mt-3 space-y-2">
                {workspace.items
                  .filter((i) => i.topicIds.length === 1 && i.topicIds[0] === currentTopic.id)
                  .map((item) => (
                    <div
                      key={item.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-sky-300/20 bg-[#151e30] p-3 text-sm"
                    >
                      <div className="min-w-48 flex-1">
                        <button
                          type="button"
                          onClick={() => openItemNode(item)}
                          className="text-left font-semibold text-sky-100 hover:text-sky-300 hover:underline"
                        >
                          {item.id} · {item.title}
                        </button>
                        <p className="mt-0.5 text-xs text-slate-400">
                          {kindName[item.kind] || item.kind} ·{' '}
                          {item.inPlan ? `В плане (#${item.planPosition})` : 'Вне учебного плана'} · Контракт {item.contractVersion}
                        </p>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => downloadSessionPreviewZip(item.id)}
                          className={smallBtn}
                        >
                          <Download size={13} className="mr-1" />
                          Скачать Session ZIP
                        </button>
                        <button type="button" onClick={() => openItemNode(item)} className={smallBtn}>
                          Открыть
                        </button>
                        {workspace.canManageContent &&
                          (item.inPlan ? (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void runPlanRemove(item.id)}
                              className={smallBtn}
                            >
                              Убрать из плана
                            </button>
                          ) : (
                            <button
                              type="button"
                              disabled={busy || item.draftRubric}
                              onClick={() => void runPlanUpsert(item.id, undefined, `Занятие ${item.id} добавлено в план.`)}
                              className={smallBtn}
                            >
                              <Plus size={13} className="mr-1" />В план
                            </button>
                          ))}
                      </div>
                    </div>
                  ))}
                {!workspace.items.some((i) => i.topicIds.length === 1 && i.topicIds[0] === currentTopic.id) && (
                  <p className="text-sm text-slate-400">В этой теме пока нет отдельных занятий.</p>
                )}
              </div>
            </section>

            {workspace.canManageContent && (
              <RelationalV3Content
                key={`upload-topic-${currentTopic.id}`}
                courseId={courseId}
                title={`Загрузить архив темы ${currentTopic.id} или новое занятие (ZIP)`}
                hint="Загрузите обновлённый пакет темы или отдельного занятия. Если новое занятие загружено без обновления плана, вы сможете включить его кнопкой «В план» выше."
                onUpdated={reloadAll}
              />
            )}
          </>
        )}

        {/* ==================== 4. ITEM LEVEL (LESSON / CONTROL / EXAM) ==================== */}
        {selected.type === 'item' && currentItem && (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-sky-200">
              <div className="flex flex-wrap items-center gap-1.5">
                <button type="button" onClick={() => setSelected({type: 'course'})} className={smallBtn}>
                  <ArrowLeft size={13} className="mr-1" />
                  Весь курс
                </button>
                {currentModule && (
                  <>
                    <span>/</span>
                    <button type="button" onClick={() => selectModuleNode(currentModule.id)} className={smallBtn}>
                      {currentModule.id}
                    </button>
                  </>
                )}
                {currentItem.topicIds.length === 1 && (
                  <>
                    <span>/</span>
                    <button
                      type="button"
                      onClick={() => selectTopicNode(currentItem.moduleId, currentItem.topicIds[0])}
                      className={smallBtn}
                    >
                      {currentItem.topicIds[0]}
                    </button>
                  </>
                )}
              </div>

              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={!prevItem}
                  onClick={() => prevItem && openItemNode(prevItem)}
                  className={smallBtn}
                >
                  <ArrowLeft size={13} className="mr-1" />
                  Предыдущее
                </button>
                <button
                  type="button"
                  disabled={!nextItem}
                  onClick={() => nextItem && openItemNode(nextItem)}
                  className={smallBtn}
                >
                  Следующее
                  <ArrowRight size={13} className="ml-1" />
                </button>
              </div>
            </div>

            <section className="rounded-2xl border border-sky-300/30 bg-[#1e2942] p-5">
              <div className="flex flex-wrap items-center gap-2 text-xs font-semibold text-sky-200">
                <span>{kindName[currentItem.kind] || currentItem.kind}</span>
                <span>·</span>
                <span className={currentItem.inPlan ? 'text-emerald-300' : 'text-amber-300'}>
                  {currentItem.inPlan ? `В учебном плане · позиция #${currentItem.planPosition}` : 'Вне учебного плана'}
                </span>
                <span>·</span>
                <span>{currentItem.required ? 'Обязательное' : 'Дополнительное'}</span>
                <span>·</span>
                <span>Редакция #{currentItem.latestRevision}</span>
                <span>·</span>
                <span>Контракт {currentItem.contractVersion}</span>
                {detail?.id === currentItem.id && (
                  <>
                    <span>·</span>
                    <span>Сессий учеников: {detail.studentSessionsCount}</span>
                  </>
                )}
              </div>
              <h2 className="mt-2 text-2xl font-semibold text-white">
                {currentItem.id} · {currentItem.title}
              </h2>
              {currentItem.topicIds.length > 0 && (
                <p className="mt-2 text-xs text-slate-300">Темы: {currentItem.topicIds.join(', ')}</p>
              )}
            </section>

            {/* Student-equivalent Session ZIP + Source Content ZIP */}
            <section className={panel}>
              <h3 className="text-lg font-semibold text-violet-100">Архивы занятия (режим ученика и исходный пакет)</h3>
              <p className="mt-2 text-sm leading-relaxed text-slate-300">
                <strong>Учебный архив (Session ZIP)</strong> формируется точно так же, как для ученика при прохождении в ChatGPT (с регламентом, инструкцией и материалами), но в режиме чтения — без создания фиктивных попыток в базе данных.
              </p>

              {detail?.id === currentItem.id && detail.tickets.length > 0 && (
                <label className="mt-3 block max-w-sm text-xs text-violet-200">
                  Билет для проверочного архива
                  <select
                    aria-label="Билет для проверочного архива"
                    value={selectedTicketId}
                    onChange={(e) => setSelectedTicketId(e.target.value)}
                    className="mt-1.5 w-full rounded-lg border border-violet-300/20 bg-[#120d1c] px-3 py-2 text-sm text-white"
                  >
                    {detail.tickets.map((t) => (
                      <option key={t.ticketId} value={t.ticketId}>
                        {t.ticketId}
                        {t.topicId ? ` (${t.topicId})` : ''}
                      </option>
                    ))}
                  </select>
                </label>
              )}

              <div className="mt-4 flex flex-wrap gap-2.5">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => downloadSessionPreviewZip(currentItem.id, selectedTicketId || undefined)}
                  className={primaryBtn}
                >
                  <Download size={15} className="mr-2" />
                  Скачать архив занятия (Session ZIP)
                </button>
                {workspace.canManageContent && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => downloadContentZip('item', currentItem.id)}
                    className={btn}
                  >
                    <FileArchive size={15} className="mr-2" />
                    Скачать исходник (Content ZIP)
                  </button>
                )}
              </div>

              {detail?.id === currentItem.id && detail.firstLessonInstruction && (
                <details className="mt-4 rounded-xl border border-violet-300/15 bg-[#140f20] p-3 text-xs text-slate-300">
                  <summary className="cursor-pointer font-medium text-violet-200">
                    Прикрепляемая инструкция первого занятия курса
                  </summary>
                  <pre className="mt-2 whitespace-pre-wrap font-sans leading-relaxed text-slate-300">
                    {detail.firstLessonInstruction}
                  </pre>
                </details>
              )}
            </section>

            {/* Plan Controls for this Item */}
            {workspace.canManageContent && (
              <section className={panel}>
                <h3 className="text-base font-semibold text-violet-100">Управление в учебном плане</h3>
                {currentItem.draftRubric && (
                  <p className="mt-2 flex items-center gap-2 text-xs text-amber-200">
                    <ShieldAlert size={15} />В рубрике этой аттестации указан флаг черновика (draftOnly). Загрузите архив с утверждёнными параметрами для включения в план.
                  </p>
                )}
                {detail?.id === currentItem.id && detail.studentSessionsCount > 0 && (
                  <p className="mt-2 text-xs text-slate-400">
                    По этому материалу у учеников уже есть сессии ({detail.studentSessionsCount}, сданных отчётов: {detail.studentReportsCount}). Исключение из плана скроет занятие из текущей программы, но все прошлые результаты учеников останутся в истории.
                  </p>
                )}
                <div className="mt-3 flex flex-wrap gap-2">
                  {currentItem.inPlan ? (
                    <>
                      <button
                        type="button"
                        disabled={busy || (currentItem.planPosition ?? 1) <= 1}
                        onClick={() =>
                          void runPlanUpsert(currentItem.id, {position: Math.max(1, (currentItem.planPosition ?? 2) - 1)})
                        }
                        className={btn}
                      >
                        <ArrowUp size={15} className="mr-1.5" />
                        Выше в плане
                      </button>
                      <button
                        type="button"
                        disabled={
                          busy ||
                          (currentItem.planPosition ?? 1) >=
                            workspace.items.filter((i) => i.moduleId === currentItem.moduleId && i.inPlan).length
                        }
                        onClick={() => void runPlanUpsert(currentItem.id, {position: (currentItem.planPosition ?? 1) + 1})}
                        className={btn}
                      >
                        <ArrowDown size={15} className="mr-1.5" />
                        Ниже в плане
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void runPlanUpsert(currentItem.id, {required: !currentItem.required})}
                        className={btn}
                      >
                        {currentItem.required ? 'Сделать дополнительным' : 'Сделать обязательным'}
                      </button>
                      <button type="button" disabled={busy} onClick={() => void runPlanRemove(currentItem.id)} className={dangerBtn}>
                        <Trash2 size={15} className="mr-1.5" />
                        Убрать из учебного плана
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      disabled={busy || currentItem.draftRubric}
                      onClick={() => void runPlanUpsert(currentItem.id, undefined, `Материал ${currentItem.id} добавлен в учебный план.`)}
                      className={primaryBtn}
                    >
                      <Plus size={15} className="mr-1.5" />
                      Добавить в учебный план
                    </button>
                  )}
                </div>
              </section>
            )}

            {/* Content Reader */}
            <section className={panel}>
              <h3 className="text-lg font-semibold text-violet-100">Содержимое материала</h3>
              {detailLoading && <p className="mt-3 text-sm text-violet-200">Загружаем содержимое…</p>}
              {!detailLoading && detail?.id === currentItem.id && (
                <div className="mt-3 space-y-3">
                  {detail.blocks.length > 0 &&
                    detail.blocks.map((b, idx) => (
                      <details
                        key={`${b.blockId}-${idx}`}
                        open={idx === 0}
                        className="rounded-xl border border-violet-300/15 bg-[#140f20] p-3.5 text-sm"
                      >
                        <summary className="cursor-pointer font-semibold text-sky-200">
                          {b.order}. {blockRoleLabel[b.role] || b.role} · {b.blockId}
                          {b.title ? ` — ${b.title}` : ''}
                        </summary>
                        <pre className="mt-3 max-h-96 overflow-auto whitespace-pre-wrap font-sans text-sm leading-relaxed text-slate-200">
                          {b.text || '(пусто)'}
                        </pre>
                      </details>
                    ))}

                  {detail.rubric && (
                    <div className="rounded-xl border border-indigo-300/20 bg-[#171329] p-3.5 text-sm">
                      <p className="font-semibold text-indigo-200">
                        Параметры и рубрика оценивания · {detail.blocksNext ? 'Блокирует следующие занятия' : 'Не блокирует следующие занятия'}
                      </p>
                      <pre className="mt-2 overflow-auto whitespace-pre-wrap font-mono text-xs text-slate-300">
                        {JSON.stringify(detail.rubric, null, 2)}
                      </pre>
                    </div>
                  )}

                  {detail.tickets.length > 0 && (
                    <div className="space-y-2">
                      <p className="text-xs font-semibold uppercase tracking-wider text-indigo-200">
                        Билеты банка {detail.assessmentBankId} ({detail.tickets.length})
                      </p>
                      {detail.tickets.map((t) => (
                        <details key={t.ticketId} className="rounded-xl border border-violet-300/15 bg-[#140f20] p-3 text-sm">
                          <summary className="cursor-pointer font-medium text-violet-100">
                            {t.ticketId}
                            {t.topicId ? ` · тема ${t.topicId}` : ''}
                          </summary>
                          <div className="mt-2 space-y-2 text-xs leading-relaxed text-slate-300">
                            <p>
                              <strong className="text-sky-200">1. Теория 1:</strong> {t.theory1}
                            </p>
                            <p>
                              <strong className="text-sky-200">2. Теория 2:</strong> {t.theory2}
                            </p>
                            <p>
                              <strong className="text-sky-200">3. Практика:</strong> {t.practical}
                            </p>
                          </div>
                        </details>
                      ))}
                    </div>
                  )}

                  {detail.skillIds.length > 0 && (
                    <p className="text-xs text-slate-400">Проверяемые навыки: {detail.skillIds.join(', ')}</p>
                  )}
                </div>
              )}
            </section>

            {workspace.canManageContent && (
              <RelationalV3Content
                key={`upload-item-${currentItem.id}`}
                courseId={courseId}
                title={`Загрузить обновлённый архив материала ${currentItem.id} (ZIP)`}
                hint="Вы можете скачать исходник (Content ZIP) выше, внести правки и загрузить обновлённый архив здесь."
                onUpdated={reloadAll}
              />
            )}
          </>
        )}
      </div>
    </div>
  );
}
