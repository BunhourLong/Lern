import { adminDriverRatingsPageSchema, adminDriverRidesPageSchema, type Money } from '@lern/contracts';
import { useId, useRef, type ReactNode } from 'react';
import { Link } from 'react-router';
import { strings } from '../strings/strings';
import { currentRide, loadError, useAccountPages, type AccountSection, type Area } from './api';

const copy = strings.drivers;
const attemptCopy = strings.driverVerifications;

export function Timestamp({ value }: { value: string }) {
  return <time dateTime={value}>{new Date(value).toLocaleString()}</time>;
}

// Money is integer minor units (USD cents, KHR riel): formatted as digits, never divided
export function money({ amountMinor, currency }: Money) {
  const group = (digits: string) => digits.replace(/\B(?=(\d{3})+$)/g, ',');
  if (currency === 'KHR') return `KHR ${group(String(amountMinor))}`;
  const cents = String(amountMinor).padStart(3, '0');
  return `USD ${group(cents.slice(0, -2))}.${cents.slice(-2)}`;
}

// One section's heading, status, error and retry: a failure here leaves the rest of the page alone
export function Section({ area, title, name, query, retry, empty, children }: {
  area: Area;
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
          <p role="alert">{loadError(query.error, area)}</p>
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

export function PagedSection<Page extends { items: unknown[]; nextCursor: string | null }>({
  area, userId, part, schema, title, name, caption, columns, row, empty, top, lead,
}: {
  area: Area;
  userId: string;
  part: AccountSection;
  schema: { parse(value: unknown): Page };
  title: string;
  name: string;
  caption: string;
  columns: string[];
  row: (item: Page['items'][number], index: number) => ReactNode;
  empty?: string;
  // Shown whatever the list's state
  top?: ReactNode;
  // From the newest answer: the last fetched page
  lead?: (latest: Page, items: Page['items']) => ReactNode;
}) {
  const query = useAccountPages(area, userId, part, schema);
  const pages = query.data?.pages;
  const items = pages?.flatMap((page): Page['items'] => page.items);

  return (
    <Section
      area={area}
      title={title}
      name={name}
      query={query}
      retry={() => (query.isFetchNextPageError ? query.fetchNextPage() : query.refetch())}
      empty={items?.length === 0 && empty}
    >
      {top}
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

export function Rides({ area, userId }: { area: Area; userId: string }) {
  return (
    <PagedSection
      area={area}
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
                <dd><Link to={`/rides/${current.id}`}>{current.id}</Link></dd>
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
          <th scope="row"><Link to={`/rides/${ride.id}`}>{ride.id}</Link></th>
          <td>{copy.rideStatuses[ride.status]}</td>
          <td>{copy.vehicleTypes[ride.vehicleType]}</td>
          <td>{money(ride.fare)}</td>
          <td><Timestamp value={ride.createdAt} /></td>
        </tr>
      )}
    />
  );
}

export function Ratings({ area, userId }: { area: Area; userId: string }) {
  return (
    <PagedSection
      area={area}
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
