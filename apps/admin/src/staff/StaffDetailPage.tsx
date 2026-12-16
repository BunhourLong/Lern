import { disableStaffSchema, replaceStaffRolesSchema, staffAccountItemSchema, updateStaffLinkedUserSchema } from '@lern/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState, type SubmitEvent } from 'react';
import { Link, useParams } from 'react-router';
import { useSession } from '../auth/session';
import { NotFoundPage } from '../layout/NotFoundPage';
import { listStaffRoles, rolesListKey } from '../roles/api';
import { strings } from '../strings/strings';
import { getStaff, staffDetailKey, staffError, staffListKey, writeStaff, type StaffAction } from './api';

const copy = strings.staff;
const roleList = new Intl.ListFormat();
type InvalidField = 'disableReason' | 'roles' | 'rolesReason' | 'linkedUserId' | 'linkedUserReason';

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
  const [invalidField, setInvalidField] = useState<InvalidField | null>(null);
  const inFlight = useRef(false);
  const queryKey = staffDetailKey(id);
  const detail = useQuery({ queryKey, queryFn: () => getStaff(client, id), retry: false });
  const account = detail.data;
  const canManage = account && !detail.isError && me?.staff.id.toLowerCase() !== account.id.toLowerCase()
    && me?.staff.permissions.includes('staff.manage');
  const roles = useQuery({
    queryKey: rolesListKey,
    queryFn: () => listStaffRoles(client),
    enabled: !!canManage,
    retry: false,
  });
  const assignedRoleIds = account?.roles.map((role) => role.id.toLowerCase()) ?? [];
  const catalogRoleIds = new Set(roles.data?.items.map((role) => role.id.toLowerCase()));
  const missingAssignedRoles = roles.isSuccess && assignedRoleIds.some((id) => !catalogRoleIds.has(id));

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
  const rolesDisabled = write.isPending || !roles.isSuccess || missingAssignedRoles;

  function act(action: StaffAction) {
    if (!canManage || inFlight.current || write.isPending) return;
    const key = crypto.randomUUID();
    inFlight.current = true;
    setInvalidField(null);
    write.mutate({ action, key });
  }

  function rejectInput(field: InvalidField) {
    write.reset();
    setInvalidField(field);
  }

  function disable(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canManage || inFlight.current || write.isPending) return;
    const reason = new FormData(event.currentTarget).get('reason');
    const parsed = disableStaffSchema.safeParse({ reason });
    if (parsed.success) {
      act({ type: 'disable', body: parsed.data });
    } else {
      rejectInput('disableReason');
    }
  }

  function replaceRoles(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canManage || inFlight.current || rolesDisabled) return;
    const form = new FormData(event.currentTarget);
    const parsed = replaceStaffRolesSchema.safeParse({ roleIds: form.getAll('roleIds'), reason: form.get('reason') });
    if (parsed.success) {
      act({ type: 'roles', body: parsed.data });
    } else {
      rejectInput(parsed.error.issues[0]?.path[0] === 'reason' ? 'rolesReason' : 'roles');
    }
  }

  function updateLinkedUser(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canManage || inFlight.current || write.isPending) return;
    const form = new FormData(event.currentTarget);
    const linkedUserId = form.get('linkedUserId');
    const reason = form.get('reason');
    const parsed = updateStaffLinkedUserSchema.safeParse({
      linkedUserId: typeof linkedUserId === 'string' ? linkedUserId.trim() || null : undefined,
      reason: typeof reason === 'string' ? reason.trim() || undefined : reason ?? undefined,
    });
    if (parsed.success) {
      act({ type: 'linkedUser', body: parsed.data });
    } else {
      rejectInput(parsed.error.issues[0]?.path[0] === 'reason' ? 'linkedUserReason' : 'linkedUserId');
    }
  }

  const invalidReason = invalidField === 'disableReason';
  const title = account?.displayName || account?.email || copy.detail;
  const error = detail.error
    ? staffError(detail.error)
    : write.error && staffError(write.error, write.variables?.action.type);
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
      {error && <p role="alert">{error}</p>}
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
          {canManage && (
            <>
              <form
                className="auth-form staff-form"
                key={account.roles.map((role) => role.id).join(',')}
                noValidate
                onSubmit={replaceRoles}
              >
                <fieldset disabled={rolesDisabled} aria-describedby={invalidField === 'roles' ? 'staff-roles-error' : undefined}>
                  <legend>{copy.assignRoles}</legend>
                  {roles.isPending && <p>{copy.loadingRoles}</p>}
                  {roles.isError && <p role="alert">{staffError(roles.error)}</p>}
                  {missingAssignedRoles && <p role="alert">{copy.missingAssignedRoles}</p>}
                  {roles.data?.items.map((role) => (
                    <label key={role.id} className="staff-role-option">
                      <input
                        type="checkbox"
                        name="roleIds"
                        value={role.id}
                        defaultChecked={assignedRoleIds.includes(role.id.toLowerCase())}
                      />
                      {role.name}
                    </label>
                  ))}
                  {invalidField === 'roles' && <p id="staff-roles-error" role="alert">{copy.invalidRoles}</p>}
                </fieldset>
                <label>
                  {copy.rolesReason}
                  <textarea
                    name="reason"
                    rows={3}
                    required
                    maxLength={1000}
                    disabled={rolesDisabled}
                    aria-invalid={invalidField === 'rolesReason'}
                    aria-describedby={invalidField === 'rolesReason' ? 'staff-roles-reason-error' : undefined}
                  />
                </label>
                {invalidField === 'rolesReason' && <p id="staff-roles-reason-error" role="alert">{copy.invalidReason}</p>}
                <button className="auth-button" type="submit" disabled={rolesDisabled}>
                  {copy.saveRoles}
                </button>
              </form>
              <form className="auth-form staff-form" key={account.linkedUserId ?? 'unlinked'} noValidate onSubmit={updateLinkedUser}>
                <label>
                  {copy.linkedUser}
                  <input
                    name="linkedUserId"
                    type="text"
                    defaultValue={account.linkedUserId ?? ''}
                    disabled={write.isPending}
                    aria-invalid={invalidField === 'linkedUserId'}
                    aria-describedby={invalidField === 'linkedUserId' ? 'staff-linked-user-error' : undefined}
                  />
                </label>
                {invalidField === 'linkedUserId' && <p id="staff-linked-user-error" role="alert">{copy.invalidLinkedUser}</p>}
                <label>
                  {copy.linkedUserReason}
                  <textarea
                    name="reason"
                    rows={3}
                    maxLength={1000}
                    disabled={write.isPending}
                    aria-invalid={invalidField === 'linkedUserReason'}
                    aria-describedby={invalidField === 'linkedUserReason' ? 'staff-linked-user-reason-error' : undefined}
                  />
                </label>
                {invalidField === 'linkedUserReason' && <p id="staff-linked-user-reason-error" role="alert">{copy.invalidReason}</p>}
                <button className="auth-button" type="submit" disabled={write.isPending}>{copy.saveLinkedUser}</button>
              </form>
            </>
          )}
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
