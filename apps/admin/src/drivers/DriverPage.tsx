import {
  adminDriverBalanceSchema,
  adminDriverDetailSchema,
  adminDriverVerificationHistoryPageSchema,
} from '@lern/contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from 'react-router';
import { AccountActions } from '../accounts/AccountActions';
import { AccountPage } from '../accounts/AccountPage';
import { accountKey, getAccount } from '../accounts/api';
import { money, PagedSection, Ratings, Rides, Section, Timestamp } from '../accounts/sections';
import { hasPermission, useSession, type PermissionRequirement } from '../auth/session';
import { NotFoundPage } from '../layout/NotFoundPage';
import { strings } from '../strings/strings';

const copy = strings.drivers;
const attemptCopy = strings.driverVerifications;

export function DriverPage() {
  const { userId } = useParams<'userId'>();
  const parsed = adminDriverDetailSchema.shape.userId.safeParse(userId);
  if (!parsed.success) return <NotFoundPage />;
  const id = parsed.data.toLowerCase();
  return <Driver key={id} userId={id} />;
}

function Driver({ userId }: { userId: string }) {
  const { data: me } = useSession();
  const can = (permission: PermissionRequirement) => hasPermission(me?.staff.permissions, permission);

  return (
    <AccountPage area="drivers" userId={userId} name={copy.names.driver} schema={adminDriverDetailSchema}>
      {(driver, { stale, reading }) => (
        <>
          <dl>
            <dt>{copy.driverId}</dt>
            <dd>{driver.userId}</dd>
            <dt>{copy.verification}</dt>
            <dd>{attemptCopy.driverStates[driver.verification]}</dd>
            <dt>{copy.availability}</dt>
            <dd>{copy.availabilities[driver.availability]}</dd>
            <dt>{copy.vehicleType}</dt>
            <dd>{copy.vehicleTypes[driver.vehicleType]}</dd>
            <dt>{copy.plate}</dt>
            <dd><bdi>{driver.plate}</bdi></dd>
            <dt>{copy.appliedAt}</dt>
            <dd><Timestamp value={driver.appliedAt} /></dd>
          </dl>
          <AccountActions area="drivers" userId={userId} driver={driver} stale={stale} reading={reading} />
          <History userId={userId} linked={can('drivers.verify')} />
          {can('rides.view') && <Rides area="drivers" userId={userId} />}
          {can('users.view') && <Ratings area="drivers" userId={userId} />}
          {can('ledger.view') && <Balance userId={userId} />}
        </>
      )}
    </AccountPage>
  );
}

function History({ userId, linked }: { userId: string; linked: boolean }) {
  return (
    <PagedSection
      area="drivers"
      userId={userId}
      part="verifications"
      schema={adminDriverVerificationHistoryPageSchema}
      title={copy.history}
      name={copy.names.history}
      caption={copy.attempts}
      empty={copy.noAttempts}
      columns={[attemptCopy.started, attemptCopy.status, attemptCopy.checkType, attemptCopy.refusalReason, attemptCopy.decidedAt]}
      row={(attempt) => {
        const reason = attempt.refusalReason ?? (attempt.status === 'rejected' ? 'other' : null);
        const started = <Timestamp value={attempt.createdAt} />;
        return (
          <tr key={attempt.id}>
            <th scope="row">{linked ? <Link to={`/driver-verifications/${attempt.id}`}>{started}</Link> : started}</th>
            <td>{attemptCopy.statuses[attempt.status]}</td>
            <td>{attemptCopy.providers[attempt.provider]}</td>
            <td>{reason ? attemptCopy.refusalReasons[reason] : attemptCopy.none}</td>
            <td>{attempt.decidedAt ? <Timestamp value={attempt.decidedAt} /> : attemptCopy.none}</td>
          </tr>
        );
      }}
    />
  );
}

function Balance({ userId }: { userId: string }) {
  const client = useQueryClient();
  const query = useQuery({
    queryKey: accountKey('drivers', userId, 'balance'),
    queryFn: () => getAccount(client, 'drivers', userId, 'balance', adminDriverBalanceSchema),
    retry: false,
  });
  const balance = query.data;
  const amount = balance && money({ amountMinor: Math.abs(balance.balanceMinor), currency: balance.currency });

  return (
    <Section area="drivers" title={copy.balance} name={copy.names.balance} query={query} retry={query.refetch}>
      {balance && (
        <p>
          {balance.balanceMinor < 0 ? copy.driverOwes(amount!)
            : balance.balanceMinor > 0 ? copy.owesDriver(amount!)
            : copy.nothingOwed}
        </p>
      )}
    </Section>
  );
}
