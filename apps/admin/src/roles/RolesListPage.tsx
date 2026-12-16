import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import { useSession } from '../auth/session';
import { strings } from '../strings/strings';
import { isSystemRole, listStaffRoles, roleError, rolesListKey } from './api';
import { RoleEditor } from './RoleEditor';
import { useRoleWrite } from './useRoleWrite';

const copy = strings.roles;

export function RolesListPage() {
  const client = useQueryClient();
  const { data: me } = useSession();
  const navigate = useNavigate();
  const location = useLocation();
  const state = location.state as { roleDeleted?: boolean } | null;
  const roleDeleted = state?.roleDeleted === true;
  const [announcedDeletion, setAnnouncedDeletion] = useState<string>();
  const write = useRoleWrite(rolesListKey);
  const roles = useQuery({ queryKey: rolesListKey, queryFn: () => listStaffRoles(client), retry: false });
  const items = roles.data?.items;

  useEffect(() => {
    if (!roleDeleted) return;
    // The live region must be present before the confirmation is inserted.
    const frame = requestAnimationFrame(() => setAnnouncedDeletion(location.key));
    return () => cancelAnimationFrame(frame);
  }, [location.key, roleDeleted]);

  const status = roleDeleted && announcedDeletion === location.key ? copy.deleted
    : roles.isPending ? copy.loadingList
      : items?.length === 0 ? copy.empty : '';

  return (
    <div className="staff-page">
      <title>{strings.app.title(copy.list)}</title>
      <h1 tabIndex={-1}>{copy.list}</h1>
      <p className="staff-status" role="status">{status}</p>
      {roles.isError && <p role="alert">{roleError(roles.error)}</p>}
      {!!items?.length && (
        <div className="staff-table" role="region" aria-label={copy.list} tabIndex={0}>
          <table>
            <caption>{copy.list}</caption>
            <thead>
              <tr>
                <th scope="col">{copy.name}</th>
                <th scope="col">{copy.slug}</th>
                <th scope="col">{copy.type}</th>
                <th scope="col">{copy.permissions}</th>
                <th scope="col">{copy.assignedStaff}</th>
              </tr>
            </thead>
            <tbody>
              {items.map((role) => (
                <tr key={role.id}>
                  <th scope="row"><Link to={`/roles/${role.id}`}>{role.name}</Link></th>
                  <td>{role.slug}</td>
                  <td>{isSystemRole(role) ? copy.system : copy.custom}</td>
                  <td>{role.permissions.length}</td>
                  <td>{role.assignedStaffCount}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {me?.staff.permissions.includes('roles.manage') && (
        <RoleEditor
          staff={me.staff}
          write={write}
          onCreate={(role) => { void navigate(`/roles/${role.id}`); }}
        />
      )}
    </div>
  );
}
