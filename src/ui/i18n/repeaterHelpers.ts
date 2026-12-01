import type { RepeaterRun } from '../../shared/model';
import type { Analysis, EditorIssue, LineEndings, RunComparison } from '../repeater/model';
import type { Locale } from './locale';
import type { MessageKey } from './index';

type Translator = (key: MessageKey, params?: Readonly<Record<string, string | number>>) => string;

export function translateLintIssue(issue: EditorIssue, locale: Locale): string {
  if (locale === 'en') return issue.message;
  const header = issue.header ?? '';
  switch (issue.code) {
    case 'HOST_MISMATCH':
      return issue.header
        ? 'Заголовок Host отличается от выбранного назначения.'
        : 'Абсолютный URL запроса указывает на другую схему или хост/порт, чем выбранное назначение.';
    case 'DOT_SEGMENTS':
      return issue.message.includes('backslash')
        ? 'Браузер заменяет обратный слэш в пути на прямой слэш.'
        : 'Браузер нормализует сегменты . и .. в этом пути.';
    case 'BODY_ON_GET_HEAD':
      return 'Браузер не может отправить тело в запросах GET или HEAD.';
    case 'FORBIDDEN_METHOD':
      return 'Браузер запрещает этот HTTP-метод.';
    case 'DUPLICATE_CONTENT_LENGTH':
      return 'Найдено несколько заголовков Content-Length.';
    case 'CONTENT_LENGTH_MISMATCH':
      return 'Content-Length отличается от фактического размера тела.';
    case 'INVALID_HEADER':
      return issue.message.includes('CR, LF or NUL')
        ? `fetch отклоняет значение с CR, LF или NUL в заголовке ${header}.`
        : `fetch отклоняет имя заголовка «${header}» (пустое, некорректный токен или псевдозаголовок HTTP/2).`;
    case 'UNOVERRIDABLE_HEADER':
      return `Браузерный транспорт не может переопределить заголовок ${header}.`;
    case 'BROWSER_MANAGED_HEADER':
      return `Браузер сам управляет заголовком ${header}.`;
    case 'REDIRECT_BODY_UNAVAILABLE':
      return 'Браузер не раскрывает тела ответов-редиректов.';
    case 'PARSE_ERROR':
      return `Запрос не удалось разобрать: ${issue.message.replace(/^The request cannot be parsed:\s*/, '')}`;
    case 'INVALID_TARGET':
      return 'Некорректное назначение: укажите только имя хоста (без порта, пути и userinfo) и порт от 1 до 65535.';
    case 'BAD_REQUEST_TARGET':
      return issue.message.includes('valid URL')
        ? 'Цель запроса не образует корректный URL.'
        : 'Цель запроса должна быть абсолютным http(s) URL или начинаться с «/».';
    default:
      return issue.message;
  }
}

export function localizeAnalysisExplanation(analysis: Analysis, locale: Locale): string {
  if (!analysis.blocking || locale === 'en') return analysis.explanation;
  const errors = analysis.issues.filter(issue => issue.severity === 'error');
  const messages = errors.map(issue => translateLintIssue(issue, locale)).join(' ');
  return errors.length === 1
    ? `Отправка отключена, пока не исправлена ошибка: ${messages}`
    : `Отправка отключена, пока не исправлены ошибки (${errors.length}): ${messages}`;
}

export function localizeLineEndings(
  endings: LineEndings,
  t: Translator,
  locale: Locale,
): { label: string; detail: string } {
  if (locale === 'en') return { label: endings.label, detail: endings.detail };
  const labelKey = ({
    none: 'repeater.eol.none',
    crlf: 'repeater.eol.crlf',
    lf: 'repeater.eol.lf',
    cr: 'repeater.eol.cr',
    mixed: 'repeater.eol.mixed',
  } as const)[endings.kind];
  const parts = [
    endings.crlf > 0 ? `${endings.crlf} CRLF` : '',
    endings.lf > 0 ? t('repeater.eol.loneLf', { count: endings.lf }) : '',
    endings.cr > 0 ? t('repeater.eol.loneCr', { count: endings.cr }) : '',
  ].filter(Boolean);
  return { label: t(labelKey), detail: parts.join(', ') };
}

export function localizeRunStatus(
  run: Pick<RepeaterRun, 'status' | 'blockReason' | 'error'>,
  t: Translator,
): { label: string; detail?: string } {
  switch (run.status) {
    case 'pending':
      return { label: t('repeater.status.pending'), detail: t('repeater.status.pendingDetail') };
    case 'completed':
      return { label: t('repeater.status.completed') };
    case 'failed':
      return { label: t('repeater.status.failed'), detail: run.error || t('repeater.status.failedDetail') };
    case 'blocked':
      return { label: t('repeater.status.blocked'), detail: run.blockReason || t('repeater.status.blockedDetail') };
    case 'outcome-unknown':
      return { label: t('repeater.status.unknown'), detail: t('repeater.status.unknownDetail') };
  }
}

export function localizeResponseNotes(run: Pick<RepeaterRun, 'response'>, t: Translator): string[] {
  const response = run.response;
  if (!response) return [];
  const notes: string[] = [];
  if (response.bodyState === 'unavailable-redirect') {
    notes.push(t('repeater.note.redirectBody'));
    if (response.redirectLocation) {
      notes.push(t('repeater.note.redirectTarget', { location: response.redirectLocation }));
    }
  } else if (response.bodyState === 'error') {
    notes.push(t('repeater.note.bodyReadErr'));
  } else if (response.bodyState !== 'captured' && response.bodyState !== 'none') {
    notes.push(t('repeater.note.bodyState', { state: response.bodyState }));
  }
  if (response.truncated) notes.push(t('repeater.note.truncated'));
  return notes;
}

export function localizeTruncationNote(
  truncatedRuns: readonly ('older' | 'newer')[],
  locale: Locale,
  englishFallback: string,
): string {
  if (locale === 'en') return englishFallback;
  if (truncatedRuns.length === 0) return '';
  const who = truncatedRuns.length === 2
    ? 'У обоих запусков'
    : truncatedRuns[0] === 'older'
      ? 'У старого запуска'
      : 'У нового запуска';
  return `${who} сохранена только часть тела (обрезано по лимиту размера в Настройках), поэтому отличия после обрезки не видны.`;
}

export function localizeComparisonLimits(comparison: RunComparison, locale: Locale): string {
  if (locale === 'en') return comparison.limits.join(' ');
  const parts: string[] = [];
  const hasBodyUnavailable = comparison.limits.some(l => l.startsWith('A response body is not available'));
  if (hasBodyUnavailable) {
    parts.push('Тело одного из ответов недоступно, поэтому тела не сравнивались.');
  }
  if (comparison.truncatedRuns.length > 0) {
    parts.push(localizeTruncationNote(comparison.truncatedRuns, locale, ''));
  }
  return parts.join(' ');
}
