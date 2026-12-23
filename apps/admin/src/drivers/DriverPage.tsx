import {
  adminDriverBalanceSchema,
  adminDriverDetailSchema,
  adminDriverRatingsPageSchema,
  adminDriverRidesPageSchema,
  adminDriverVerificationHistoryPageSchema,
  type Money,
} from '@lern/contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useRef, type ReactNode } from 'react';
import { Link, useParams } from 'react-router';
import { useSession } from '../auth/session';
import { NotFoundPage } from '../layout/NotFoundPage';
import { strings } from '../strings/strings';
import { currentRide, driverKey, getDriver, loadError, useDriverPages, type DriverSection } from './api';
import { DriverActions } from './DriverActions';

const copy = strings.drivers;
const attemptCopy = strings.driverVerifications;

function Timestamp({ value }: { value: string }) {
  return <time dateTime={value}>{new Date(value).toLocaleString()}</time>;
}

// Money is integer minor units (USD cents, KHR riel): formatted as digits, never divided
function money({ amountMinor, currency }: Money) {
  const group = (digits: string) => digits.replace(/\B(?=(\d{3})+$)/g, ',');
  if (currency === 'KHR') return `KHR ${group(String(amountMinor))}`;
  const cents = String(amountMinor).padStart(3, '0');
  return `USD ${group(cents.slice(0, -2))}.${cents.slice(-2)}`;
}

export function DriverPage() {
  const { userId } = useParams<'userId'>();
  const parsed = adminDriverDetailSchema.shape.userId.safeParse(userId);
  if (!parsed.success) return <NotFoundPage />;
  const id = parsed.data.toLowerCase();
  return <Driver key={id} userId={id} />;
}

function Driver({ userId }: { userId: string }) {
  const client = useQueryClient();
  const { data: me } = useSession();
  const heading = useRef<HTMLHeadingElement>(null);
  const detail = useQuery({
    queryKey: driverKey(userId, 'detail'),
    queryFn: () => getDriver(client, userId, 'detail', adminDriverDetailSchema),
    retry: false,
  });
  const driver = detail.data;
  const can = (permission: 'rides.view' | 'users.view' | 'ledger.view' | 'drivers.verify') =>
    me?.staff.permissions.includes(permission) ?? false;

  return (
    <div className="staff-page">
      <title>{strings.app.title(copy.detail)}</title>
      <Link to="/drivers">{copy.back}</Link>
      <h1 ref={heading} tabIndex={-1}>{copy.detail}</h1>
      <p className="staff-status" role="status">{detail.isPending && copy.loading(copy.names.driver)}</p>
      {detail.isError && (
        <>
          <p role="alert">{loadError(detail.error)}</p>
          <button
            className="auth-button"
            type="button"
            disabled={detail.isFetching}
            onClick={() => {
              heading.current?.focus();
              void detail.refetch();
              // An open action step words the current ride: read it again too
              void client.invalidateQueries({ queryKey: driverKey(userId, 'rides') });
            }}
          >
            {copy.retry}
          </button>
        </>
      )}
      {driver && (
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
          <DriverActions driver={driver} stale={detail.isError} reading={detail.fetchStatus !== 'idle'} />
          <History userId={userId} linked={can('drivers.verify')} />
          {can('rides.view') && <Rides userId={userId} />}
          {can('users.view') && <Ratings userId={userId} />}
          {can('ledger.view') && <Balance userId={userId} />}
        </>
      )}
    </div>
  );
}

// One section's heading, status, error and retry: a failure here leaves the rest of the page alone
function Section({ title, name, query, retry, empty, children }: {
  title: string;
  name: string;
  query: { isPending: boolean; isError: boolean; isFetching: boolean; error: unknown };
  retry: () => unknown;
  empty?: string | false;
  children: ReactNode;
}) {
  const id = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  return (
    <section aria-labelledby={id}>
      <h2 id={id} ref={heading} tabIndex={-1}>{title}</h2>
      <p className="staff-status" role="status">{query.isPending ? copy.loading(name) : empty}</p>
      {query.isError && (
        <>
          <p role="alert">{loadError(query.error)}</p>
          <button
            className="auth-button"
            type="button"
            disabled={query.isFetching}
            onClick={() => {
              heading.current?.focus();
              void retry();
            }}
          >
            {copy.retryFor(name)}
          </button>
        </>
      )}
      {children}
    </section>
  );
}

function PagedSection<Page extends { items: unknown[]; nextCursor: string | null }>({
  userId, part, schema, title, name, caption, columns, row, empty, lead,
}: {
  userId: string;
  part: DriverSection;
  schema: { parse(value: unknown): Page };
  title: string;
  name: string;
  caption: string;
  columns: string[];
  row: (item: Page['items'][number], index: number) => ReactNode;
  empty?: string;
  // From the newest answer: the last fetched page
  lead?: (latest: Page, items: Page['items']) => ReactNode;
}) {
  const query = useDriverPages(userId, part, schema);
  const pages = query.data?.pages;
  const items = pages?.flatMap((page): Page['items'] => page.items);

  return (
    <Section
      title={title}
      name={name}
      query={query}
      retry={() => (query.isFetchNextPageError ? query.fetchNextPage() : query.refetch())}
      empty={items?.length === 0 && empty}
    >
      {pages && lead?.(pages[pages.length - 1], items!)}
      {!!items?.length && (
        <div className="staff-table" role="region" aria-label={caption} tabIndex={0}>
          <table>
            <caption>{caption}</caption>
            <thead>
              <tr>{columns.map((column) => <th key={column} scope="col">{column}</th>)}</tr>
            </thead>
            <tbody>{items.map(row)}</tbody>
          </table>
        </div>
      )}
      {query.hasNextPage && !query.isError && (
        <button className="auth-button" type="button" disabled={query.isFetching} onClick={() => void query.fetchNextPage()}>
          {query.isFetchingNextPage ? copy.loadingMore(name) : copy.loadMore(name)}
        </button>
      )}
    </Section>
  );
}

function History({ userId, linked }: { userId: string; linked: boolean }) {
  return (
    <PagedSection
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

function Rides({ userId }: { userId: string }) {
  return (
    <PagedSection
      userId={userId}
      part="rides"
      schema={adminDriverRidesPageSchema}
      title={copy.rides}
      name={copy.names.rides}
      caption={copy.finishedRides}
      empty={copy.noFinishedRides}
      columns={[copy.rideId, attemptCopy.status, copy.vehicle, copy.fare, copy.bookedAt]}
      lead={(latest, finished) => {
        const current = currentRide(latest, finished);
        return (
          <>
            <p>{copy.ridesWindow}</p>
            <h3>{copy.currentRide}</h3>
            {current ? (
              <dl>
                <dt>{copy.rideId}</dt>
                <dd>{current.id}</dd>
                <dt>{attemptCopy.status}</dt>
                <dd>{copy.rideStatuses[current.status]}</dd>
                <dt>{copy.vehicle}</dt>
                <dd>{copy.vehicleTypes[current.vehicleType]}</dd>
                <dt>{copy.fare}</dt>
                <dd>{money(current.fare)}</dd>
                <dt>{copy.bookedAt}</dt>
                <dd><Timestamp value={current.createdAt} /></dd>
              </dl>
            ) : <p>{copy.noCurrentRide}</p>}
          </>
        );
      }}
      row={(ride) => (
        <tr key={ride.id}>
          <th scope="row">{ride.id}</th>
          <td>{copy.rideStatuses[ride.status]}</td>
          <td>{copy.vehicleTypes[ride.vehicleType]}</td>
          <td>{money(ride.fare)}</td>
          <td><Timestamp value={ride.createdAt} /></td>
        </tr>
      )}
    />
  );
}

function Ratings({ userId }: { userId: string }) {
  return (
    <PagedSection
      userId={userId}
      part="ratings"
      schema={adminDriverRatingsPageSchema}
      title={copy.ratings}
      name={copy.names.ratings}
      caption={copy.receivedRatings}
      columns={[copy.rating, copy.comment, copy.date]}
      lead={({ average, count }) => <p>{average === null ? copy.noRatings : copy.ratingSummary(average.toFixed(2), count)}</p>}
      // The contract has no rating id, and the rows hold no state, so the index is a safe key
      row={(rating, index) => (
        <tr key={index}>
          <th scope="row">{copy.stars(rating.stars)}</th>
          <td>{rating.comment === null ? attemptCopy.none : <bdi>{rating.comment}</bdi>}</td>
          <td><Timestamp value={rating.createdAt} /></td>
        </tr>
      )}
    />
  );
}

function Balance({ userId }: { userId: string }) {
  const client = useQueryClient();
  const query = useQuery({
    queryKey: driverKey(userId, 'balance'),
    queryFn: () => getDriver(client, userId, 'balance', adminDriverBalanceSchema),
    retry: false,
  });
  const balance = query.data;
  const amount = balance && money({ amountMinor: Math.abs(balance.balanceMinor), currency: balance.currency });

  return (
    <Section title={copy.balance} name={copy.names.balance} query={query} retry={query.refetch}>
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
