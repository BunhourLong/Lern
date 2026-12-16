import { ADMIN_PERMISSIONS, adminAuditLogQuerySchema, type AdminAuditLogItem } from '@lern/contracts';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type SubmitEvent } from 'react';
import { strings } from '../strings/strings';
import { auditError, auditLogKey, listAuditLogs, type AuditFilters } from './api';

const copy = strings.audit;

function localMinute(value: string, end: boolean) {
  const date = new Date(value);
  date.setSeconds(end ? 59 : 0, end ? 999 : 0);
  return Number.isNaN(date.getTime()) ? value : date.toISOString();
}

function filterError(issue: { path: PropertyKey[]; message: string; code: string }) {
  const field = issue.path[0];
  if (field === 'staffUserId') return copy.validation.staffUserId;
  if (issue.message === 'from must not be after to') return copy.validation.range;
  if (field === 'from' || field === 'to') return copy.validation.date(copy[field]);
  if (field === 'action' || field === 'targetType' || field === 'targetId') {
    return issue.code === 'too_big' ? copy.validation.tooLong(copy[field]) : copy.validation.nul(copy[field]);
  }
  return copy.errors.badRequest;
}

function AuditRow({ entry }: { entry: AdminAuditLogItem }) {
  const localTime = new Date(entry.createdAt).toLocaleString();
  return (
    <tr>
      <th scope="row"><time dateTime={entry.createdAt}>{localTime}</time></th>
      <td><div>{entry.staffDisplayName}</div><div>{entry.staffEmail}</div></td>
      <td>{entry.action}</td>
      <td>{entry.permission}</td>
      <td><div>{entry.targetType}</div><div>{entry.targetId}</div></td>
      <td>{entry.reason || copy.missing}</td>
      <td>
        <details>
          <summary>
            {copy.showChanges(entry.action, localTime)}
            <span className="audit-entry-id">{copy.entryId(entry.id)}</span>
          </summary>
          <dl>
            <dt>{copy.ip}</dt><dd>{entry.ip ?? copy.missing}</dd>
            <dt>{copy.before}</dt><dd><pre>{entry.before === null ? copy.missing : JSON.stringify(entry.before, null, 2)}</pre></dd>
            <dt>{copy.after}</dt><dd><pre>{entry.after === null ? copy.missing : JSON.stringify(entry.after, null, 2)}</pre></dd>
          </dl>
        </details>
      </td>
    </tr>
  );
}

export function AuditLogPage() {
  const client = useQueryClient();
  const [filters, setFilters] = useState<AuditFilters>({});
  const [validationError, setValidationError] = useState('');
  const audit = useInfiniteQuery({
    queryKey: auditLogKey(filters),
    queryFn: ({ pageParam }) => listAuditLogs(client, filters, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
    retry: false,
  });
  const entries = audit.data?.pages.flatMap((page) => page.items);

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const draft: Record<string, string> = {};
    for (const [name, value] of new FormData(event.currentTarget)) {
      if (typeof value !== 'string') continue;
      const trimmed = value.trim();
      if (!trimmed) continue;
      draft[name] = name === 'from' || name === 'to' ? localMinute(trimmed, name === 'to') : trimmed;
    }

    const result = adminAuditLogQuerySchema.safeParse(draft);
    if (!result.success) {
      setValidationError(filterError(result.error.issues[0]));
      return;
    }

    setValidationError('');
    const { staffUserId, action, permission, targetType, targetId, from, to } = result.data;
    const applied = { staffUserId, action, permission, targetType, targetId, from, to };
    // Restart at page one even when these filters already have cached pages.
    void client.resetQueries({ queryKey: auditLogKey(applied), exact: true });
    setFilters(applied);
  }

  return (
    <div className="audit-page">
      <title>{strings.app.title(copy.title)}</title>
      <h1 tabIndex={-1}>{copy.title}</h1>
      <form className="auth-form audit-form" onSubmit={submit} role="search">
        <label>{copy.staffUserId}<input name="staffUserId" /></label>
        <label>{copy.action}<input name="action" /></label>
        <label>
          {copy.permission}
          <select name="permission">
            <option value="">{copy.anyPermission}</option>
            {ADMIN_PERMISSIONS.map((permission) => <option key={permission}>{permission}</option>)}
          </select>
        </label>
        <label>{copy.targetType}<input name="targetType" /></label>
        <label>{copy.targetId}<input name="targetId" /></label>
        <div>
          <label>{copy.from}<input name="from" type="datetime-local" aria-describedby="audit-from-hint" /></label>
          <small id="audit-from-hint">{copy.fromHint}</small>
        </div>
        <div>
          <label>{copy.to}<input name="to" type="datetime-local" aria-describedby="audit-to-hint" /></label>
          <small id="audit-to-hint">{copy.toHint}</small>
        </div>
        {validationError && <p role="alert">{validationError}</p>}
        <button className="auth-button" type="submit">{copy.search}</button>
      </form>
      <p role="status">
        {audit.isPending && copy.loading}
        {entries && (entries.length ? copy.count(entries.length) : copy.empty)}
      </p>
      {audit.isError && <p role="alert">{auditError(audit.error)}</p>}
      {!!entries?.length && (
        <div className="audit-table" role="region" aria-label={copy.title} tabIndex={0}>
          <table>
            <caption>{copy.title}</caption>
            <thead>
              <tr>
                <th scope="col">{copy.time}</th>
                <th scope="col">{copy.staff}</th>
                <th scope="col">{copy.action}</th>
                <th scope="col">{copy.permission}</th>
                <th scope="col">{copy.target}</th>
                <th scope="col">{copy.reason}</th>
                <th scope="col">{copy.changes}</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((entry) => <AuditRow key={entry.id} entry={entry} />)}
            </tbody>
          </table>
        </div>
      )}
      {audit.hasNextPage && (
        <button className="auth-button" type="button" disabled={audit.isFetching} onClick={() => void audit.fetchNextPage()}>
          {audit.isFetchingNextPage ? copy.loadingMore : copy.loadMore}
        </button>
      )}
    </div>
  );
}
