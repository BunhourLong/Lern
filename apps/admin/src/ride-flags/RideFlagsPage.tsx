import { adminRideFlagSchema } from '@lern/contracts';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useRef, useState, type SubmitEvent } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router';
import { loadError } from '../accounts/api';
import { Timestamp } from '../accounts/sections';
import { strings } from '../strings/strings';
import { flagListKey, listFlags, type FlagStatus } from './api';

const copy = strings['ride-flags'];
const uuid = adminRideFlagSchema.shape.rideId;

function readFilters(params: URLSearchParams) {
  const rawStatus = params.get('status');
  const status: FlagStatus = rawStatus === 'resolved' ? 'resolved' : rawStatus === 'all' ? 'all' : 'open';
  const raw = params.get('rideId') ?? '';
  const trimmed = raw.trim();
  if (!trimmed) return { status, rawRide: '', rideId: undefined, invalid: false };
  const parsed = uuid.safeParse(trimmed);
  if (!parsed.success) return { status, rawRide: raw, rideId: undefined, invalid: true };
  const rideId = parsed.data.toLowerCase();
  return { status, rawRide: rideId, rideId, invalid: false };
}

export function RideFlagsPage() {
  const client = useQueryClient();
  const location = useLocation();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const filters = readFilters(searchParams);
  const { status, rideId, rawRide, invalid: urlInvalid } = filters;
  const [draftStatus, setDraftStatus] = useState<FlagStatus>(status);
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
    queryKey: flagListKey(status, queryRideId),
    queryFn: ({ pageParam }) => listFlags(client, status, rideId, pageParam),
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
          {copy.status}
          <select name="status" value={draftStatus} onChange={(event) => setDraftStatus(event.target.value as FlagStatus)}>
            {(['open', 'resolved', 'all'] as const).map((value) => (
              <option key={value} value={value}>{copy.statuses[value]}</option>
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
        {invalid && <p id={errorId} role="alert">{copy.invalidRideId}</p>}
        <button className="auth-button" type="submit">{copy.apply}</button>
      </form>
      <p className="staff-status" role="status">{statusLine}</p>
      {queue.isError && (
        <>
          <p role="alert">{loadError(queue.error, 'ride-flags')}</p>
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
                <th scope="col">{copy.columns.flag}</th>
                <th scope="col">{copy.columns.why}</th>
                <th scope="col">{copy.columns.raisedAt}</th>
                <th scope="col">{copy.columns.ride}</th>
                <th scope="col">{copy.columns.rideStatus}</th>
                <th scope="col">{copy.columns.state}</th>
              </tr>
            </thead>
            <tbody>
              {items.map((flag) => (
                <tr key={flag.id}>
                  <th scope="row">
                    <Link to={`/ride-flags/${flag.id}`} state={{ back: `${location.pathname}${location.search}` }}>
                      {copy.flagLabel(flag.id)}
                    </Link>
                  </th>
                  <td>{copy.reasons[flag.reason]}</td>
                  <td><Timestamp value={flag.createdAt} /></td>
                  <td><Link to={`/rides/${flag.rideId}`}>{flag.rideId}</Link></td>
                  <td>{strings.drivers.rideStatuses[flag.rideStatus]}</td>
                  <td>
                    {flag.resolvedAt === null ? copy.statuses.open : (
                      <>
                        {copy.resolvedBy(flag.resolvedByName ?? strings.driverVerifications.none)}{' '}
                        <Timestamp value={flag.resolvedAt} />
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
          {queue.isFetchingNextPage ? strings.drivers.loadingMore(copy.flagsName) : strings.drivers.loadMore(copy.flagsName)}
        </button>
      )}
    </div>
  );
}
