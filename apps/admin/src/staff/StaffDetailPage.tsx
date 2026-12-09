import { disableStaffSchema, staffAccountItemSchema } from '@lern/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState, type SubmitEvent } from 'react';
import { Link, useParams } from 'react-router';
import { useSession } from '../auth/session';
import { NotFoundPage } from '../layout/NotFoundPage';
import { strings } from '../strings/strings';
import { getStaff, staffDetailKey, staffError, staffListKey, writeStaff, type StaffAction } from './api';

const copy = strings.staff;
const roleList = new Intl.ListFormat();

function Timestamp({ value }: { value: string }) {
  return <time dateTime={value}>{new Date(value).toLocaleString()}</time>;
}

export function StaffDetailPage() {
  const { id } = useParams<'id'>();
  const parsed = staffAccountItemSchema.shape.id.safeParse(id);
  if (!parsed.success) return <NotFoundPage />;
  const targetId = parsed.data.toLowerCase();
  return <StaffDetail key={targetId} id={targetId} />;
}

function StaffDetail({ id }: { id: string }) {
  const client = useQueryClient();
  const { data: me } = useSession();
  const [invalidReason, setInvalidReason] = useState(false);
  const inFlight = useRef(false);
  const queryKey = staffDetailKey(id);
  const detail = useQuery({ queryKey, queryFn: () => getStaff(client, id), retry: false });
  const account = detail.data;
  const canManage = account && !detail.isError && me?.staff.id.toLowerCase() !== account.id.toLowerCase()
    && me?.staff.permissions.includes('staff.manage');

  const write = useMutation({
    mutationFn: ({ action, key }: { action: StaffAction; key: string }) => writeStaff(client, id, action, key),
    networkMode: 'always',
    onMutate: () => client.getQueryCache().find({ queryKey }),
    onSettled: async (result, _error, _variables, previousQuery) => {
      // Signing out or switching staff removes the previous session's queries.
      try {
        if (!previousQuery || client.getQueryCache().find({ queryKey }) !== previousQuery) return;
        const updated = result && 'detail' in result ? result.detail : undefined;
        if (updated) {
          await client.cancelQueries({ queryKey });
          if (client.getQueryCache().find({ queryKey }) !== previousQuery) return;
          client.setQueryData(queryKey, updated);
        }
        await Promise.all([
          client.invalidateQueries({ queryKey: staffListKey }),
          updated ? undefined : client.invalidateQueries({ queryKey }),
        ]);
      } finally {
        inFlight.current = false;
      }
    },
  });

  function act(action: StaffAction) {
    if (!canManage || inFlight.current || write.isPending) return;
    const key = crypto.randomUUID();
    inFlight.current = true;
    setInvalidReason(false);
    write.mutate({ action, key });
  }

  function disable(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canManage || inFlight.current || write.isPending) return;
    const reason = new FormData(event.currentTarget).get('reason');
    const parsed = disableStaffSchema.safeParse({ reason });
    if (parsed.success) {
      act({ type: 'disable', body: parsed.data });
    } else {
      write.reset();
      setInvalidReason(true);
    }
  }

  const title = account?.displayName || account?.email || copy.detail;
  const error = detail.error ?? write.error;
  const success = write.data && (
    write.data.type === 'revokeAll' ? copy.revoked(write.data.revokedCount)
      : copy.success[write.data.type]
  );

  return (
    <div className="staff-page">
      <title>{strings.app.title(title)}</title>
      <Link to="/staff">{copy.list}</Link>
      <h1>{title}</h1>
      <p className="staff-status" role="status">{detail.isPending ? copy.loading : success}</p>
      {error && <p role="alert">{staffError(error)}</p>}
      {account && (
        <>
          <p>{account.email}</p>
          <dl>
            <dt>{copy.status}</dt>
            <dd>{copy.statuses[account.status]}</dd>
            <dt>{copy.superAdmin}</dt>
            <dd>{account.isSuperAdmin ? copy.yes : copy.no}</dd>
            <dt>{copy.linkedUser}</dt>
            <dd>{account.linkedUserId ?? copy.none}</dd>
            <dt>{copy.disabledAt}</dt>
            <dd>{account.disabledAt ? <Timestamp value={account.disabledAt} /> : copy.none}</dd>
            <dt>{copy.created}</dt>
            <dd><Timestamp value={account.createdAt} /></dd>
            <dt>{copy.roles}</dt>
            <dd>{roleList.format(account.roles.map((role) => role.name)) || copy.none}</dd>
          </dl>
          {canManage && (account.status === 'active' ? (
            <form className="auth-form staff-form" noValidate onSubmit={disable}>
              <label>
                {copy.reason}
                <textarea
                  name="reason"
                  rows={3}
                  required
                  maxLength={1000}
                  disabled={write.isPending}
                  aria-invalid={invalidReason}
                  aria-describedby={invalidReason ? 'staff-reason-error' : undefined}
                />
              </label>
              {invalidReason && <p id="staff-reason-error" role="alert">{copy.invalidReason}</p>}
              <button
                className="auth-button"
                type="submit"
                disabled={write.isPending}
                aria-label={copy.actionFor(copy.disable, title)}
              >
                {copy.disable}
              </button>
            </form>
          ) : (
            <button
              className="auth-button"
              type="button"
              disabled={write.isPending}
              aria-label={copy.actionFor(copy.enable, title)}
              onClick={() => act({ type: 'enable' })}
            >
              {copy.enable}
            </button>
          ))}
          <div className="staff-table" role="region" aria-label={copy.sessions} tabIndex={0}>
            <table>
              <caption>{copy.sessions}</caption>
              <thead>
                <tr>
                  <th scope="col">{copy.created}</th>
                  <th scope="col">{copy.lastSeen}</th>
                  <th scope="col">{copy.expires}</th>
                  <th scope="col">{copy.ip}</th>
                  <th scope="col">{copy.userAgent}</th>
                  {canManage && <th scope="col">{copy.actions}</th>}
                </tr>
              </thead>
              <tbody>
                {!account.activeSessions.length && <tr><td colSpan={canManage ? 6 : 5}>{copy.noSessions}</td></tr>}
                {account.activeSessions.map((session) => {
                  const source = session.createdIp || session.userAgent || session.id;
                  return (
                    <tr key={session.id}>
                      <td><Timestamp value={session.createdAt} /></td>
                      <td><Timestamp value={session.lastSeenAt} /></td>
                      <td><Timestamp value={session.expiresAt} /></td>
                      <td>{session.createdIp ?? copy.unavailable}</td>
                      <td><bdi>{session.userAgent ?? copy.unavailable}</bdi></td>
                      {canManage && (
                        <td>
                          <button
                            className="auth-button"
                            type="button"
                            disabled={write.isPending}
                            aria-label={copy.killFrom(source, new Date(session.createdAt).toLocaleString())}
                            onClick={() => {
                              if (window.confirm(copy.confirmKill(title, source))) act({ type: 'kill', sessionId: session.id });
                            }}
                          >
                            {copy.kill}
                          </button>
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {canManage && (
            <button
              className="auth-button"
              type="button"
              disabled={write.isPending}
              aria-label={copy.actionFor(copy.revokeAll, title)}
              onClick={() => {
                if (window.confirm(copy.confirmRevoke(title))) act({ type: 'revokeAll' });
              }}
            >
              {copy.revokeAll}
            </button>
          )}
        </>
      )}
    </div>
  );
}
