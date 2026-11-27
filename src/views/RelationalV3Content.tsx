import React, {useRef, useState} from 'react';
import {CheckCircle2, Download, FileArchive, Upload, X} from 'lucide-react';
import {part, relationalRequest} from '../services/relational';

type Change = {id: string; kind: string; action: 'create' | 'update' | 'unchanged'; revision: number};
type Preview = {
  packageId: string;
  formatVersion?: string;
  scope?: string;
  changes: Change[];
  warnings?: string[];
  blockedByDraftAssessments?: string[];
};
type Entry = {id: string; kind: string; title: string; latestRevision: number; publishedRevision: number | null};
type Publication = {published: string[]; skipped: Array<{id: string; reason: string}>};

const button =
  'rounded-lg border border-violet-300/25 px-3 py-2 text-sm text-violet-100 hover:bg-violet-300/10 disabled:opacity-50';
const primaryButton =
  'rounded-lg bg-violet-300 px-4 py-2 text-sm font-semibold text-[#171127] hover:bg-violet-200 disabled:opacity-50';

const scopeLabel: Record<string, string> = {
  course: 'Курс',
  module: 'Модуль',
  topic: 'Тема',
  item: 'Занятие / аттестация',
  assessment_bank: 'Банк билетов',
  mixed: 'Комбинированный пакет',
};

const kindLabel: Record<string, string> = {
  course: 'Курс',
  module: 'Модуль',
  topic: 'Тема',
  lesson: 'Урок',
  remedial: 'Доп. занятие',
  control_work: 'Контрольная',
  exam: 'Экзамен',
  assessment_bank: 'Банк билетов',
  skill: 'Навык',
  relation: 'Связь',
  regulation: 'Регламент',
  curriculum_plan: 'Учебный план',
};

function encodeBytesBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
}

export function RelationalV3Content({
  courseId,
  onUpdated,
  title = 'Загрузить учебный пакет',
  hint = 'Выберите подготовленный ZIP модуля, темы, отдельного занятия или комбинированный архив. Сначала откроется сводка изменений, после чего вы подтвердите публикацию.',
  defaultOpen = false,
  showCourseExport = false,
  contractVersions = [],
}: {
  courseId: string;
  onUpdated?: () => Promise<void>;
  title?: string;
  hint?: string;
  defaultOpen?: boolean;
  showCourseExport?: boolean;
  contractVersions?: string[];
}) {
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [warnings, setWarnings] = useState<string[]>([]);
  const [pendingZip, setPendingZip] = useState<{fileName: string; zipBase64: string; preview: Preview} | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const base = `/courses/${part(courseId)}/content-v3`;

  async function refresh() {
    setEntries(await relationalRequest<Entry[]>(base));
  }

  async function open(e: React.SyntheticEvent<HTMLDetailsElement>) {
    if (!e.currentTarget.open || entries !== null || !showCourseExport) return;
    try {
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось загрузить материалы.');
    }
  }

  async function choose(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    setError('');
    setNotice('');
    setWarnings([]);
    setPendingZip(null);
    if (!file) return;
    if (file.size > 8 * 1024 * 1024) {
      setError('Размер ZIP не должен превышать 8 МиБ.');
      return;
    }
    setBusy(true);
    try {
      const zipBase64 = encodeBytesBase64(new Uint8Array(await file.arrayBuffer()));
      const check = await relationalRequest<Preview>(`${base}/preview`, {zipBase64});
      if (check.blockedByDraftAssessments && check.blockedByDraftAssessments.length > 0) {
        setError(
          `Архив содержит тестовые критерии аттестаций: ${check.blockedByDraftAssessments.join(', ')}. Загрузите исправленный архив с утверждёнными правилами.`
        );
        return;
      }
      setPendingZip({fileName: file.name, zipBase64, preview: check});
      setWarnings(check.warnings || []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось проверить пакет.');
    } finally {
      setBusy(false);
    }
  }

  async function confirmImport() {
    if (!pendingZip) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await relationalRequest<Preview & {publication: Publication}>(`${base}/import`, {
        zipBase64: pendingZip.zipBase64,
      });
      const previewWarnings = pendingZip.preview.warnings || [];
      setPendingZip(null);
      if (showCourseExport) await refresh();
      await onUpdated?.();
      setWarnings(previewWarnings);
      const changedLessons = result.changes.filter((c) => c.action === 'update' && c.kind === 'lesson').length;
      setNotice(
        `Пакет загружен и опубликован. Новых материалов: ${result.changes.filter((c) => c.action === 'create').length}, обновлено: ${result.changes.filter((c) => c.action === 'update').length}, без изменений: ${result.changes.filter((c) => c.action === 'unchanged').length}.${changedLessons ? ` Из обновлённых материалов занятий: ${changedLessons}.` : ''} Подсчитаны элементы пакета, а не файлы.`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось загрузить и опубликовать пакет.');
    } finally {
      setBusy(false);
    }
  }

  async function publishAll() {
    setBusy(true);
    setError('');
    setNotice('');
    setWarnings([]);
    try {
      const result = await relationalRequest<Publication>(`${base}/publish-all`, {});
      if (showCourseExport) await refresh();
      await onUpdated?.();
      setNotice(`Опубликовано материалов: ${result.published.length}.`);
      setWarnings(result.skipped.map((item) => `${item.id}: ${item.reason}`));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось опубликовать материалы.');
    } finally {
      setBusy(false);
    }
  }

  async function downloadCourse(formatVersion?: string) {
    setBusy(true);
    setError('');
    try {
      const qs = formatVersion ? `?formatVersion=${encodeURIComponent(formatVersion)}` : '';
      const response = await fetch(`/api/relational${base}/export${qs}`, {cache: 'no-store'});
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        throw new Error(body?.error || 'Не удалось выгрузить пакет.');
      }
      const url = URL.createObjectURL(await response.blob());
      const a = document.createElement('a');
      a.href = url;
      a.download = formatVersion ? `rozephyr-content-${formatVersion}.zip` : 'rozephyr-content.zip';
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось выгрузить пакет.');
    } finally {
      setBusy(false);
    }
  }

  const createdCount = pendingZip?.preview.changes.filter((c) => c.action === 'create').length || 0;
  const updatedCount = pendingZip?.preview.changes.filter((c) => c.action === 'update').length || 0;
  const unchangedCount = pendingZip?.preview.changes.filter((c) => c.action === 'unchanged').length || 0;
  const activeChanges = pendingZip?.preview.changes.filter((c) => c.action !== 'unchanged') || [];

  return (
    <details
      open={defaultOpen || undefined}
      className="rounded-2xl border border-violet-300/20 bg-[#1b1429] p-5"
      onToggle={(e) => void open(e)}
    >
      <summary className="cursor-pointer font-semibold text-violet-100">{title}</summary>
      <div className="mt-4 space-y-4 text-sm">
        <p className="leading-relaxed text-slate-300">{hint}</p>

        <div className="flex flex-wrap items-center gap-3">
          <input
            ref={inputRef}
            aria-label="ZIP-пакет"
            type="file"
            accept=".zip,application/zip"
            className="sr-only"
            disabled={busy}
            onChange={(e) => void choose(e)}
          />
          <button
            type="button"
            disabled={busy}
            onClick={() => inputRef.current?.click()}
            className={primaryButton}
          >
            <Upload size={15} className="mr-2 inline" />
            Выбрать ZIP-архив
          </button>
          {pendingZip && (
            <span className="inline-flex items-center gap-1.5 text-xs text-violet-200">
              <FileArchive size={15} />
              {pendingZip.fileName}
            </span>
          )}
        </div>

        {busy && <p role="status" className="text-violet-200">Обрабатываем архив…</p>}
        {error && (
          <p role="alert" className="rounded-xl border border-rose-400/30 bg-rose-950/40 p-3 text-rose-200">
            {error}
          </p>
        )}
        {notice && (
          <p role="status" className="rounded-xl border border-sky-400/30 bg-sky-950/35 p-3 text-sky-200">
            {notice}
          </p>
        )}
        {warnings.map((warning) => (
          <p key={warning} className="rounded-xl border border-amber-300/25 bg-amber-950/30 p-3 text-amber-200">
            {warning}
          </p>
        ))}

        {pendingZip && (
          <div className="space-y-3 rounded-xl border border-sky-300/30 bg-[#151d31] p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="font-semibold text-sky-100">
                Предпросмотр пакета · {pendingZip.preview.packageId}
              </p>
              <div className="flex flex-wrap gap-2 text-xs">
                {pendingZip.preview.scope && (
                  <span className="rounded-md bg-violet-300/15 px-2 py-1 text-violet-100">
                    {scopeLabel[pendingZip.preview.scope] || pendingZip.preview.scope}
                  </span>
                )}
                {pendingZip.preview.formatVersion && (
                  <span className="rounded-md bg-sky-300/15 px-2 py-1 text-sky-100">
                    Контракт {pendingZip.preview.formatVersion}
                  </span>
                )}
              </div>
            </div>

            <div className="grid gap-2 sm:grid-cols-3">
              <div className="rounded-lg bg-[#1b2742] px-3 py-2">
                <span className="text-xs text-slate-300">Будет создано</span>
                <p className="text-lg font-semibold text-emerald-200">{createdCount}</p>
              </div>
              <div className="rounded-lg bg-[#1b2742] px-3 py-2">
                <span className="text-xs text-slate-300">Будет обновлено</span>
                <p className="text-lg font-semibold text-sky-200">{updatedCount}</p>
              </div>
              <div className="rounded-lg bg-[#1b2742] px-3 py-2">
                <span className="text-xs text-slate-300">Без изменений</span>
                <p className="text-lg font-semibold text-slate-200">{unchangedCount}</p>
              </div>
            </div>

            {activeChanges.length > 0 && (
              <details className="text-xs text-slate-300">
                <summary className="cursor-pointer text-sky-200">
                  Показать изменяемые элементы ({activeChanges.length})
                </summary>
                <ul className="mt-2 max-h-44 space-y-1 overflow-auto rounded-lg bg-[#101626] p-2.5">
                  {activeChanges.map((item) => (
                    <li key={item.id} className="flex flex-wrap items-center justify-between gap-2">
                      <span>
                        <strong className="text-slate-100">{item.id}</strong> · {kindLabel[item.kind] || item.kind}
                      </span>
                      <span className={item.action === 'create' ? 'text-emerald-300' : 'text-sky-300'}>
                        {item.action === 'create' ? `создать (ред. ${item.revision})` : `обновить → ред. ${item.revision}`}
                      </span>
                    </li>
                  ))}
                </ul>
              </details>
            )}

            <div className="flex flex-wrap gap-2 pt-1">
              <button type="button" disabled={busy} onClick={() => void confirmImport()} className={primaryButton}>
                <CheckCircle2 size={15} className="mr-1.5 inline" />
                Загрузить и опубликовать
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setPendingZip(null);
                  setWarnings([]);
                }}
                className={button}
              >
                <X size={15} className="mr-1 inline" />
                Отмена
              </button>
            </div>
          </div>
        )}

        {showCourseExport && entries && entries.length > 0 && (
          <div className="flex flex-wrap gap-2 pt-1">
            {entries.some((item) => item.latestRevision !== item.publishedRevision) && (
              <button type="button" className={button} disabled={busy} onClick={() => void publishAll()}>
                Опубликовать ранее загруженные материалы
              </button>
            )}
            {contractVersions.length > 1 ? (
              contractVersions.map((ver) => (
                <button key={ver} type="button" className={button} disabled={busy} onClick={() => void downloadCourse(ver)}>
                  <Download size={15} className="mr-1.5 inline" />
                  Скачать пакет курса ({ver})
                </button>
              ))
            ) : (
              <button type="button" className={button} disabled={busy} onClick={() => void downloadCourse()}>
                <Download size={15} className="mr-1.5 inline" />
                Скачать пакет курса
              </button>
            )}
          </div>
        )}
      </div>
    </details>
  );
}
