import { adminRideFlagSchema } from '@lern/contracts';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useRef, useState, type ReactNode, type SubmitEvent } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router';
import { loadError } from '../accounts/api';
import { Timestamp } from '../accounts/sections';
import { strings } from '../strings/strings';
import { caseListKey, listCases, type CaseArea, type CaseStatus, type RideCase } from './api';

const shared = strings['ride-flags'];
const uuid = adminRideFlagSchema.shape.rideId;

function readFilters(params: URLSearchParams) {
  const rawStatus = params.get('status');
  const status: CaseStatus = rawStatus === 'resolved' ? 'resolved' : rawStatus === 'all' ? 'all' : 'open';
  const raw = params.get('rideId') ?? '';
  const trimmed = raw.trim();
  if (!trimmed) return { status, rawRide: '', rideId: undefined, invalid: false };
  const parsed = uuid.safeParse(trimmed);
  if (!parsed.success) return { status, rawRide: raw, rideId: undefined, invalid: true };
  const rideId = parsed.data.toLowerCase();
  return { status, rawRide: rideId, rideId, invalid: false };
}

export function RideCasesPage<Page extends { items: RideCase[]; nextCursor: string | null }>({
  area, schema, listName, columns, rowLink, secondCell,
}: {
  area: CaseArea;
  schema: { parse(value: unknown): Page };
  listName: string;
  columns: readonly [string, string, string];
  rowLink: (id: string) => string;
  secondCell: (item: Page['items'][number]) => ReactNode;
}) {
  const copy = strings[area];
  const client = useQueryClient();
  const location = useLocation();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const filters = readFilters(searchParams);
  const { status, rideId, rawRide, invalid: urlInvalid } = filters;
  const [draftStatus, setDraftStatus] = useState<CaseStatus>(status);
  const [draftRide, setDraftRide] = useState(rawRide);
  const [localInvalid, setLocalInvalid] = useState(false);
  const [synced, setSynced] = useState(location.key);
  const heading = useRef<HTMLHeadingElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const errorId = useId();

  // The URL is the source of truth: Back, Forward and the nav entry all update the fields without remounting the form
  if (synced !== location.key) {
    setSynced(location.key);
    setDraftStatus(status);
    setDraftRide(rawRide);
    setLocalInvalid(false);
  }

  const queryRideId = urlInvalid ? rawRide : rideId;
  const queue = useInfiniteQuery({
    queryKey: caseListKey(area, status, queryRideId),
    queryFn: ({ pageParam }) => listCases(client, area, schema, status, rideId, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
    retry: false,
    enabled: !urlInvalid,
  });
  const items = queue.data?.pages.flatMap((page) => page.items);
  const loading = queue.isPending && !urlInvalid;
  const statusLine = loading ? strings.drivers.loading(copy.name)
    : items === undefined ? undefined
    : items.length === 0 ? copy.empty
    : copy.count(items.length);
  const invalid = localInvalid || urlInvalid;

  function apply(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const next = readFilters(new URLSearchParams({ status: draftStatus, rideId: draftRide }));
    if (next.invalid) {
      setLocalInvalid(true);
      field.current?.focus();
      return;
    }
    setLocalInvalid(false);
    const params = new URLSearchParams();
    if (next.status !== 'open') params.set('status', next.status);
    if (next.rideId) params.set('rideId', next.rideId);
    const search = params.toString();
    const sameQuery = !urlInvalid && status === next.status && rideId === next.rideId;
    void navigate({ pathname: location.pathname, search: search ? `?${search}` : '' }, { replace: sameQuery });
    if (sameQuery) void queue.refetch();
  }

  return (
    <div className="staff-page">
      <title>{strings.app.title(copy.title)}</title>
      <h1 ref={heading} tabIndex={-1}>{copy.title}</h1>
      <form className="auth-form audit-form" role="search" noValidate onSubmit={apply}>
        <label>
          {shared.status}
          <select name="status" value={draftStatus} onChange={(event) => setDraftStatus(event.target.value as CaseStatus)}>
            {(['open', 'resolved', 'all'] as const).map((value) => (
              <option key={value} value={value}>{shared.statuses[value]}</option>
            ))}
          </select>
        </label>
        <label>
          {strings.drivers.rideId}
          <input
            ref={field}
            name="rideId"
            value={draftRide}
            onChange={(event) => setDraftRide(event.target.value)}
            aria-invalid={invalid}
            aria-describedby={invalid ? errorId : undefined}
          />
        </label>
        {invalid && <p id={errorId} role="alert">{shared.invalidRideId}</p>}
        <button className="auth-button" type="submit">{shared.apply}</button>
      </form>
      <p className="staff-status" role="status">{statusLine}</p>
      {queue.isError && (
        <>
          <p role="alert">{loadError(queue.error, area)}</p>
          <button
            className="auth-button"
            type="button"
            disabled={queue.isFetching}
            onClick={() => {
              heading.current?.focus();
              void (queue.isFetchNextPageError ? queue.fetchNextPage() : queue.refetch());
            }}
          >
            {strings.drivers.retry}
          </button>
        </>
      )}
      {!!items?.length && (
        <div className="staff-table" role="region" aria-label={copy.title} tabIndex={0}>
          <table>
            <caption>{copy.title}</caption>
            <thead>
              <tr>
                {columns.map((column) => <th key={column} scope="col">{column}</th>)}
                <th scope="col">{shared.columns.ride}</th>
                <th scope="col">{shared.columns.rideStatus}</th>
                <th scope="col">{shared.columns.state}</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) => (
                <tr key={item.id}>
                  <th scope="row">
                    <Link to={`/${area}/${item.id}`} state={{ back: `${location.pathname}${location.search}` }}>
                      {rowLink(item.id)}
                    </Link>
                  </th>
                  <td>{secondCell(item)}</td>
                  <td><Timestamp value={item.createdAt} /></td>
                  <td><Link to={`/rides/${item.rideId}`}>{item.rideId}</Link></td>
                  <td>{strings.drivers.rideStatuses[item.rideStatus]}</td>
                  <td>
                    {item.resolvedAt === null ? shared.statuses.open : (
                      <>
                        {shared.resolvedBy(item.resolvedByName ?? strings.driverVerifications.none)}{' '}
                        <Timestamp value={item.resolvedAt} />
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {queue.hasNextPage && !queue.isError && (
        <button className="auth-button" type="button" disabled={queue.isFetching} onClick={() => void queue.fetchNextPage()}>
          {queue.isFetchingNextPage ? strings.drivers.loadingMore(listName) : strings.drivers.loadMore(listName)}
        </button>
      )}
    </div>
  );
}
