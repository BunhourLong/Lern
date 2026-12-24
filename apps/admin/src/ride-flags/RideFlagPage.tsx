import { adminRideFlagSchema } from '@lern/contracts';
import { Link, useLocation, useParams } from 'react-router';
import { AccountPage } from '../accounts/AccountPage';
import { Timestamp } from '../accounts/sections';
import { NotFoundPage } from '../layout/NotFoundPage';
import { strings } from '../strings/strings';
import { Resolution } from './Resolution';

const copy = strings['ride-flags'];
const flagIdPattern = /^[1-9]\d{0,18}$/;

export function RideFlagPage() {
  const { flagId = '' } = useParams<'flagId'>();
  const location = useLocation();
  if (!flagIdPattern.test(flagId)) return <NotFoundPage />;
  const state = location.state as { back?: unknown } | null;
  const back = typeof state?.back === 'string' ? state.back : undefined;
  return <Flag key={flagId} flagId={flagId} back={back} />;
}

function Flag({ flagId, back }: { flagId: string; back?: string }) {
  return (
    <AccountPage area="ride-flags" userId={flagId} name={copy.detailName} schema={adminRideFlagSchema} back={back}>
      {(flag, { stale }) => (
        <>
          <dl>
            <dt>{copy.columns.flag}</dt>
            <dd>{flag.id}</dd>
            <dt>{copy.columns.why}</dt>
            <dd>{copy.reasons[flag.reason]}</dd>
            <dt>{copy.columns.raisedAt}</dt>
            <dd><Timestamp value={flag.createdAt} /></dd>
            <dt>{copy.columns.ride}</dt>
            <dd><Link to={`/rides/${flag.rideId}`}>{flag.rideId}</Link></dd>
            <dt>{copy.rideStatusNow}</dt>
            <dd>{strings.drivers.rideStatuses[flag.rideStatus]}</dd>
          </dl>
          <Resolution flag={flag} stale={stale} />
        </>
      )}
    </AccountPage>
  );
}
