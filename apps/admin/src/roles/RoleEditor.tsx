import {
  ADMIN_PERMISSIONS,
  createStaffRoleSchema,
  updateStaffRoleSchema,
  type AdminPermission,
  type StaffMeResponse,
  type StaffRoleDetail,
  type StaffRoleListResponse,
} from '@lern/contracts';
import { useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import { useId, useState, type SubmitEvent } from 'react';
import { strings } from '../strings/strings';
import { isSystemRole, listStaffRoles, rolesListKey } from './api';
import type { useRoleWrite } from './useRoleWrite';

const copy = strings.roles;
const permissionGroups: Record<string, AdminPermission[]> = {};
for (const permission of ADMIN_PERMISSIONS) {
  const group = permission.split('.', 1)[0];
  (permissionGroups[group] ??= []).push(permission);
}

function sameSet(left: readonly unknown[], right: readonly string[]) {
  const values = new Set(left);
  const other = new Set(right);
  return values.size === other.size && [...other].every((value) => values.has(value));
}

type RoleEditorProps = {
  role?: StaffRoleDetail;
  staff: StaffMeResponse['staff'];
  write: ReturnType<typeof useRoleWrite>;
  onCreate?: (role: StaffRoleDetail) => void;
};

export function RoleEditor(props: RoleEditorProps) {
  return props.staff.isSuperAdmin ? <EditorWithAssigners {...props} /> : <RoleForm {...props} />;
}

function EditorWithAssigners(props: RoleEditorProps) {
  const client = useQueryClient();
  const catalog = useQuery({ queryKey: rolesListKey, queryFn: () => listStaffRoles(client), retry: false });
  return <RoleForm {...props} catalog={catalog} />;
}

function RoleForm({ role, staff, catalog, write, onCreate }: RoleEditorProps & {
  catalog?: Pick<UseQueryResult<StaffRoleListResponse>, 'data' | 'isPending' | 'isError' | 'isSuccess'>;
}) {
  const slugHint = useId();
  const [name, setName] = useState(role?.name ?? '');
  const canGrant = (permission: AdminPermission) => staff.isSuperAdmin || staff.permissions.includes(permission);
  const assigners = catalog?.data?.items.filter((option) => !isSystemRole(option)) ?? [];
  const assigned = role?.assignableByRoleIds.map((id) => id.toLowerCase()) ?? [];

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (write.isPending) return;
    const form = new FormData(event.currentTarget);
    const reason = form.get('reason');
    const slug = form.get('slug');
    const description = form.get('description');
    const fields = {
      name: name.trim(),
      slug: typeof slug === 'string' ? slug : '',
      description: typeof description === 'string' ? description.trim() : '',
    };
    // FormData skips disabled checkboxes and selections missing from the current catalog.
    const permissions = [...form.getAll('permissions'), ...(role?.permissions.filter((permission) => !canGrant(permission)) ?? [])];
    const assignableByRoleIds = [
      ...form.getAll('assignableByRoleIds'),
      ...assigned.filter((id) => !assigners.some((option) => option.id.toLowerCase() === id)),
    ];

    if (role) {
      const parsed = updateStaffRoleSchema.safeParse({
        name: fields.name !== role.name ? fields.name : undefined,
        slug: fields.slug !== role.slug ? fields.slug : undefined,
        description: fields.description !== role.description ? fields.description : undefined,
        permissions: sameSet(permissions, role.permissions) ? undefined : permissions,
        assignableByRoleIds: staff.isSuperAdmin && !sameSet(assignableByRoleIds, assigned) ? assignableByRoleIds : undefined,
        reason,
      });
      if (!parsed.success) return write.reject('PATCH', parsed.error.issues[0]);
      write.submit({ method: 'PATCH', id: role.id, body: parsed.data });
    } else {
      const parsed = createStaffRoleSchema.safeParse({
        ...fields, permissions, assignableByRoleIds: staff.isSuperAdmin ? assignableByRoleIds : undefined, reason,
      });
      if (!parsed.success) return write.reject('POST', parsed.error.issues[0]);
      // The schema supplies an empty default. The server owns it for non-super admins.
      const { assignableByRoleIds: assigners, ...body } = parsed.data;
      write.submit({
        method: 'POST',
        body: staff.isSuperAdmin ? { ...body, assignableByRoleIds: assigners } : body,
      }, (created) => { if (created) onCreate?.(created); });
    }
  }

  const action = role ? copy.save : copy.create;
  const target = role?.name ?? name.trim();
  const error = write.error?.method === (role ? 'PATCH' : 'POST') && write.error.message;

  return (
    <form className="auth-form staff-form" noValidate onSubmit={submit}>
      <h2>{role ? copy.edit : copy.create}</h2>
      <label>
        {copy.name}
        <input name="name" value={name} onChange={(event) => setName(event.currentTarget.value)} required maxLength={100} disabled={write.isPending} />
      </label>
      <div>
        <label>
          {copy.slug}
          <input name="slug" defaultValue={role?.slug} required maxLength={64} aria-describedby={slugHint} disabled={write.isPending} />
        </label>
        <small id={slugHint}>{copy.slugHint}</small>
      </div>
      <label>
        {copy.description}
        <textarea name="description" defaultValue={role?.description} rows={3} maxLength={500} disabled={write.isPending} />
      </label>
      <h3>{copy.permissions}</h3>
      {!staff.isSuperAdmin && <p>{copy.grantHint}</p>}
      <div className="role-permissions">
        {Object.entries(permissionGroups).map(([group, permissions]) => (
          <fieldset key={group} disabled={write.isPending}>
            <legend>{group}</legend>
            {permissions.map((permission) => (
              <label key={permission} className="staff-role-option">
                <input
                  type="checkbox"
                  name="permissions"
                  value={permission}
                  defaultChecked={role?.permissions.includes(permission)}
                  disabled={!canGrant(permission)}
                />
                {permission}
              </label>
            ))}
          </fieldset>
        ))}
      </div>
      {staff.isSuperAdmin && (
        <fieldset disabled={write.isPending}>
          <legend>{copy.assigners}</legend>
          {catalog?.isPending && <p>{copy.loadingList}</p>}
          {catalog?.isError && <p role="alert">{copy.assignersFailed}</p>}
          {catalog?.isSuccess && !assigners.length && <p>{copy.none}</p>}
          {assigners.map((option) => (
            <label key={option.id} className="staff-role-option">
              <input
                type="checkbox"
                name="assignableByRoleIds"
                value={option.id.toLowerCase()}
                defaultChecked={assigned.includes(option.id.toLowerCase())}
              />
              {option.name}
            </label>
          ))}
        </fieldset>
      )}
      <label>
        {copy.reason}
        <textarea name="reason" rows={3} required maxLength={1000} disabled={write.isPending} />
      </label>
      {error && <p role="alert">{error}</p>}
      <button className="auth-button" type="submit" aria-label={target ? copy.actionFor(action, target) : action} disabled={write.isPending}>
        {action}
      </button>
    </form>
  );
}
