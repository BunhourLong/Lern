import { adminRideDetailSchema, type AdminRideDetail } from '@lern/contracts';
import { useId } from 'react';
import { Link, useParams } from 'react-router';
import { AccountPage } from '../accounts/AccountPage';
import { money, Timestamp } from '../accounts/sections';
import { hasPermission, useSession, type PermissionRequirement } from '../auth/session';
import { NotFoundPage } from '../layout/NotFoundPage';
import { casePermissions } from '../ride-cases/api';
import { OpenDispute } from '../ride-disputes/OpenDispute';
import { strings } from '../strings/strings';
import { TripPath } from './TripPath';

const copy = strings.rides;
const rideCopy = strings.drivers;
const attemptCopy = strings.driverVerifications;
const flagCopy = strings['ride-flags'];
const disputeCopy = strings['ride-disputes'];

// Basis points as digits, never divided: at least two decimals, no other trailing zero
function multiplier(basisPoints: number) {
  const digits = String(basisPoints);
  return `${digits.slice(0, -4)}.${digits.slice(-4).replace(/0{1,2}$/, '')}×`;
}

export function RidePage() {
  const { rideId } = useParams<'rideId'>();
  const { data: me } = useSession();
  const parsed = adminRideDetailSchema.shape.id.safeParse(rideId);
  if (!parsed.success) return <NotFoundPage />;
  const id = parsed.data.toLowerCase();
  // Keyed by staff too: a path shown to one staff member must not stay on screen for the next
  return <Ride key={`${me?.staff.id}:${id}`} rideId={id} />;
}

function Ride({ rideId }: { rideId: string }) {
  const { data: me } = useSession();
  const can = (permission: PermissionRequirement) => hasPermission(me?.staff.permissions, permission);

  return (
    <AccountPage area="rides" userId={rideId} name={copy.name} schema={adminRideDetailSchema}>
      {(ride) => (
        <>
          <dl>
            <dt>{rideCopy.rideId}</dt>
            <dd>{ride.id}</dd>
            <dt>{attemptCopy.status}</dt>
            <dd>{rideCopy.rideStatuses[ride.status]}</dd>
            <dt>{rideCopy.vehicle}</dt>
            <dd>{rideCopy.vehicleTypes[ride.vehicleType]}</dd>
            <dt>{rideCopy.bookedAt}</dt>
            <dd><Timestamp value={ride.createdAt} /></dd>
            <dt>{copy.rider}</dt>
            <dd>{can('users.view') ? <Link to={`/users/${ride.riderId}`}>{ride.riderId}</Link> : ride.riderId}</dd>
            <dt>{copy.driver}</dt>
            <dd>
              {ride.driverId === null ? copy.noDriver
                : can('drivers.view') ? <Link to={`/drivers/${ride.driverId}`}>{ride.driverId}</Link>
                : ride.driverId}
            </dd>
            <dt>{copy.distance}</dt>
            <dd>{(ride.distanceM / 1000).toFixed(2)} km</dd>
            <dt>{copy.duration}</dt>
            <dd>{copy.durationValue(Math.floor(ride.durationS / 60), ride.durationS % 60)}</dd>
            <dt>{copy.cancelReason}</dt>
            <dd>{ride.cancelReason === null ? attemptCopy.none : copy.cancelReasons[ride.cancelReason]}</dd>
          </dl>
          {can(casePermissions['ride-flags']) && (
            <p><Link to={`/ride-flags?status=all&rideId=${ride.id}`}>{flagCopy.ridePageLink}</Link></p>
          )}
          {can(casePermissions['ride-disputes']) && (
            <p><Link to={`/ride-disputes?status=all&rideId=${ride.id}`}>{disputeCopy.ridePageLink}</Link></p>
          )}
          <OpenDispute rideId={ride.id} />
          <Fare ride={ride} />
          <Timeline events={ride.timeline} />
          <TripPath rideId={rideId} allowed={can('rides.trip_points.view')} />
        </>
      )}
    </AccountPage>
  );
}

// Each amount is the ride's own stored snapshot: nothing is added up here
function Fare({ ride }: { ride: AdminRideDetail }) {
  const id = useId();
  const { title, trip, surgeMultiplier, surge, bookingFee, total } = copy.fare;
  return (
    <section aria-labelledby={id}>
      <h2 id={id}>{title}</h2>
      <dl>
        <dt>{trip}</dt>
        <dd>{money(ride.lines.trip)}</dd>
        <dt>{surgeMultiplier}</dt>
        <dd>{multiplier(ride.surgeBp)}</dd>
        <dt>{surge}</dt>
        <dd>{money(ride.lines.surge)}</dd>
        <dt>{bookingFee}</dt>
        <dd>{money(ride.lines.bookingFee)}</dd>
        <dt>{total}</dt>
        <dd>{money(ride.fare)}</dd>
      </dl>
    </section>
  );
}

function Timeline({ events }: { events: AdminRideDetail['timeline'] }) {
  const id = useId();
  const { title, caption, empty, step, by, time, actors } = copy.timeline;
  return (
    <section aria-labelledby={id}>
      <h2 id={id}>{title}</h2>
      {events.length === 0 ? <p>{empty}</p> : (
        <div className="staff-table" role="region" aria-label={caption} tabIndex={0}>
          <table>
            <caption>{caption}</caption>
            <thead>
              <tr>{[step, attemptCopy.status, by, time].map((column) => <th key={column} scope="col">{column}</th>)}</tr>
            </thead>
            <tbody>
              {events.map((event) => (
                <tr key={event.seq}>
                  <th scope="row">{event.seq}</th>
                  <td>{rideCopy.rideStatuses[event.status]}</td>
                  <td>{actors[event.actor]}</td>
                  <td><Timestamp value={event.at} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
