import { deleteStaffRoleSchema, staffRoleDetailSchema } from '@lern/contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useLayoutEffect, useRef, type SubmitEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { ApiError } from '../auth/api';
import { useSession } from '../auth/session';
import { NotFoundPage } from '../layout/NotFoundPage';
import { strings } from '../strings/strings';
import { getRole, isSystemRole, roleDetailKey, roleError } from './api';
import { RoleEditor } from './RoleEditor';
import { useRoleWrite } from './useRoleWrite';

const copy = strings.roles;

export function RoleDetailPage() {
  const { id } = useParams<'id'>();
  const parsed = staffRoleDetailSchema.shape.id.safeParse(id);
  if (!parsed.success) return <NotFoundPage />;
  const roleId = parsed.data.toLowerCase();
  return <RoleDetail key={roleId} id={roleId} />;
}

function RoleDetail({ id }: { id: string }) {
  const client = useQueryClient();
  const { data: me } = useSession();
  const navigate = useNavigate();
  const queryKey = roleDetailKey(id);
  const write = useRoleWrite(queryKey);
  const detail = useQuery({
    queryKey,
    queryFn: () => getRole(client, id),
    enabled: !write.deleting,
    retry: false,
  });
  const role = detail.data;
  const notFound = detail.error instanceof ApiError && detail.error.status === 404;
  const canManage = role && !isSystemRole(role) && !notFound && me?.staff.permissions.includes('roles.manage');
  const title = role?.name ?? copy.detail;
  const error = !canManage && write.error ? write.error.message : detail.error && roleError(detail.error);
  const heading = useRef<HTMLHeadingElement>(null);

  useLayoutEffect(() => {
    if (write.savedRole) heading.current?.focus();
  }, [write.savedRole]);

  function remove(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canManage || write.isPending) return;
    const reason = new FormData(event.currentTarget).get('reason');
    const parsed = deleteStaffRoleSchema.safeParse({ reason });
    if (!parsed.success) return write.reject('DELETE', parsed.error.issues[0]);
    write.submit({ method: 'DELETE', id, body: parsed.data }, () => {
      void navigate('/roles', { replace: true, state: { roleDeleted: true } });
    });
  }

  return (
    <div className="staff-page">
      <title>{strings.app.title(title)}</title>
      <Link to="/roles">{copy.back}</Link>
      <h1 ref={heading} tabIndex={-1}>{title}</h1>
      <p className="staff-status" role="status">{detail.isPending && !write.deleting ? copy.loadingDetail : write.savedRole && copy.saved}</p>
      {error && <p role="alert">{error}</p>}
      {role && (
        <>
          {isSystemRole(role) && <p>{copy.systemReadOnly}</p>}
          <dl>
            {!canManage && (
              <>
                <dt>{copy.slug}</dt>
                <dd>{role.slug}</dd>
                <dt>{copy.description}</dt>
                <dd>{role.description || copy.none}</dd>
              </>
            )}
            <dt>{copy.assignedStaff}</dt>
            <dd>{role.assignedStaffCount}</dd>
          </dl>
          {canManage && me ? (
            <>
              <RoleEditor
                key={JSON.stringify([role.name, role.slug, role.description, role.permissions, role.assignableByRoleIds, role.updatedAt])}
                role={role}
                staff={me.staff}
                write={write}
              />
              <form className="auth-form staff-form" noValidate onSubmit={remove}>
                <h2>{copy.delete}</h2>
                <label>
                  {copy.deleteReason(role.name)}
                  <textarea name="reason" rows={3} required maxLength={1000} disabled={write.isPending} />
                </label>
                {write.error?.method === 'DELETE' && <p role="alert">{write.error.message}</p>}
                <button className="auth-button" type="submit" aria-label={copy.actionFor(copy.delete, role.name)} disabled={write.isPending}>
                  {copy.delete}
                </button>
              </form>
            </>
          ) : (
            <>
              <h2>{copy.permissions}</h2>
              {role.permissions.length > 0
                ? <ul>{role.permissions.map((permission) => <li key={permission}>{permission}</li>)}</ul>
                : <p>{copy.none}</p>}
            </>
          )}
        </>
      )}
    </div>
  );
}
