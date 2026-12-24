import { adminUserDetailSchema, type AdminUserDetail } from '@lern/contracts';
import { useId } from 'react';
import { Link, useParams } from 'react-router';
import { AccountActions } from '../accounts/AccountActions';
import { AccountPage } from '../accounts/AccountPage';
import { Ratings, Rides, Timestamp } from '../accounts/sections';
import { hasPermission, useSession, type PermissionRequirement } from '../auth/session';
import { NotFoundPage } from '../layout/NotFoundPage';
import { strings } from '../strings/strings';
import { Notes } from './Notes';
import { RevealPhone } from './RevealPhone';

const copy = strings.users;

export function UserPage() {
  const { userId } = useParams<'userId'>();
  const { data: me } = useSession();
  const parsed = adminUserDetailSchema.shape.userId.safeParse(userId);
  if (!parsed.success) return <NotFoundPage />;
  const id = parsed.data.toLowerCase();
  // Keyed by staff too: a number revealed to one staff member must not stay on screen for the next
  return <User key={`${me?.staff.id}:${id}`} userId={id} />;
}

function User({ userId }: { userId: string }) {
  const { data: me } = useSession();
  const can = (permission: PermissionRequirement) => hasPermission(me?.staff.permissions, permission);

  return (
    <AccountPage area="users" userId={userId} name={copy.name} schema={adminUserDetailSchema}>
      {(user, { stale, reading }) => (
        <>
          <dl>
            <dt>{copy.userId}</dt>
            <dd>{user.userId}</dd>
            <dt>{copy.phone}</dt>
            <dd><bdi>{user.maskedPhone}</bdi></dd>
            <dt>{copy.roles}</dt>
            <dd>{user.roles.map((role) => copy.roleNames[role]).join(', ')}</dd>
            <dt>{copy.created}</dt>
            <dd><Timestamp value={user.createdAt} /></dd>
          </dl>
          {user.roles.includes('driver') && can('drivers.view') && <Link to={`/drivers/${userId}`}>{copy.openDriver}</Link>}
          {can('users.phone.reveal') && <RevealPhone userId={userId} />}
          <AccountActions area="users" userId={userId} stale={stale} reading={reading} />
          <Devices devices={user.devices} />
          {can('users.note') && <Notes userId={userId} />}
          {can('rides.view') && <Rides area="users" userId={userId} />}
          <Ratings area="users" userId={userId} />
        </>
      )}
    </AccountPage>
  );
}

function Devices({ devices }: { devices: AdminUserDetail['devices'] }) {
  const id = useId();
  const { title, caption, empty, platform, platforms, language, languages, updated } = copy.devices;
  return (
    <section aria-labelledby={id}>
      <h2 id={id}>{title}</h2>
      {devices.length === 0 ? <p>{empty}</p> : (
        <div className="staff-table" role="region" aria-label={caption} tabIndex={0}>
          <table>
            <caption>{caption}</caption>
            <thead>
              <tr>{[platform, language, updated].map((column) => <th key={column} scope="col">{column}</th>)}</tr>
            </thead>
            <tbody>
              {/* No device id in the contract, and the rows hold no state */}
              {devices.map((device, index) => (
                <tr key={index}>
                  <th scope="row">{platforms[device.platform]}</th>
                  <td>{languages[device.locale]}</td>
                  <td><Timestamp value={device.updatedAt} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
