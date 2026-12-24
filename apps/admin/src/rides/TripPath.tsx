import { adminRideTripPointsSchema, type AdminRideTripPoints, type Point } from '@lern/contracts';
import { useQueryClient } from '@tanstack/react-query';
import { useId, useRef, useState, type RefObject } from 'react';
import { accountKey, statusOf } from '../accounts/api';
import { Timestamp } from '../accounts/sections';
import { json, meKey, request } from '../auth/api';
import { strings } from '../strings/strings';
import { tripMap } from './trip-map';

const copy = strings.rides.path;

export function TripPath({ rideId, allowed }: { rideId: string; allowed: boolean }) {
  const titleId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  return (
    <section aria-labelledby={titleId}>
      <h2 id={titleId} ref={heading} tabIndex={-1}>{copy.title}</h2>
      {allowed ? <Positions rideId={rideId} heading={heading} /> : <p>{copy.noPermission}</p>}
    </section>
  );
}

// The coordinates live in this component's state only: unmounting is what forgets them. No TanStack: its caches
// would keep them.
function Positions({ rideId, heading }: { rideId: string; heading: RefObject<HTMLHeadingElement | null> }) {
  const client = useQueryClient();
  const [trip, setTrip] = useState<AdminRideTripPoints>();
  const [busy, setBusy] = useState(false);
  const [alert, setAlert] = useState<string>();
  const asking = useRef(false);

  async function show() {
    if (asking.current) return;
    asking.current = true;
    setBusy(true);
    setAlert(undefined);
    heading.current?.focus();
    try {
      setTrip(await request(client, `/admin/rides/${rideId}/trip-points`, json(adminRideTripPointsSchema)));
    } catch (error) {
      const status = statusOf(error);
      setAlert(status === 403 ? copy.noPermission : status === 404 ? strings.rides.notFound : copy.failed);
      if (status === 403) void client.invalidateQueries({ queryKey: meKey });
      // This person can no longer see the ride, so the page must follow
      if (status === 404) void client.invalidateQueries({ queryKey: accountKey('rides', rideId, 'detail') });
    } finally {
      asking.current = false;
      setBusy(false);
    }
  }

  return (
    <>
      <p className="staff-status" role="status">{busy ? copy.loading : trip && (trip.truncated ? copy.shownFirst : copy.shown)(trip.points.length)}</p>
      {alert && <p role="alert">{alert}</p>}
      {trip ? (
        <>
          <button
            className="auth-button"
            type="button"
            onClick={() => {
              heading.current?.focus();
              setTrip(undefined);
            }}
          >
            {copy.hide}
          </button>
          <Drawing trip={trip} />
        </>
      ) : (
        <>
          <p>{copy.audited}</p>
          <button className="auth-button" type="button" disabled={busy} onClick={() => void show()}>{copy.show}</button>
        </>
      )}
    </>
  );
}

const place = ({ lat, lng }: Point) => `${lat.toFixed(5)}, ${lng.toFixed(5)}`;

// No map tiles: they would send a rider's locations to an outside service
function Drawing({ trip }: { trip: AdminRideTripPoints }) {
  const { viewBox, path, pickup, dropoff } = tripMap(trip);
  const first = trip.points.at(0);
  const last = trip.points.at(-1);
  return (
    <>
      {trip.truncated && <p>{copy.truncated(trip.points.length)}</p>}
      {!first && <p>{copy.empty}</p>}
      <div className="trip">
        <figure>
          <svg className="trip-map" viewBox={viewBox} role="img" aria-label={copy.drawing}>
            {path && <path d={path} />}
            <circle cx={pickup.x} cy={pickup.y} r={4} />
            <rect x={dropoff.x - 5} y={dropoff.y - 5} width={10} height={10} />
          </svg>
          <figcaption>{copy.legend}</figcaption>
        </figure>
        <dl>
          <dt>{copy.pickup}</dt>
          <dd>{place(trip.pickup)}</dd>
          <dt>{copy.dropoff}</dt>
          <dd>{place(trip.dropoff)}</dd>
          <dt>{trip.truncated ? copy.countShown : copy.count}</dt>
          <dd>{trip.points.length}</dd>
          {first && last && (
            <>
              <dt>{copy.first}</dt>
              <dd><Timestamp value={first.recordedAt} /></dd>
              <dt>{trip.truncated ? copy.lastShown : copy.last}</dt>
              <dd><Timestamp value={last.recordedAt} /></dd>
            </>
          )}
        </dl>
      </div>
    </>
  );
}
