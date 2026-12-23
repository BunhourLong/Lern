import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { useRef } from 'react';
import { Link } from 'react-router';
import { strings } from '../strings/strings';
import { listVerifications, loadError, verificationQueueKey } from './api';

const copy = strings.driverVerifications;

export function DriverVerificationsPage() {
  const client = useQueryClient();
  const heading = useRef<HTMLHeadingElement>(null);
  const queue = useInfiniteQuery({
    queryKey: verificationQueueKey,
    queryFn: ({ pageParam }) => listVerifications(client, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
    retry: false,
  });
  const items = queue.data?.pages.flatMap((page) => page.items);

  return (
    <div className="staff-page">
      <title>{strings.app.title(copy.title)}</title>
      <h1 ref={heading} tabIndex={-1}>{copy.title}</h1>
      <p className="staff-status" role="status">{queue.isPending ? copy.loadingList : items?.length === 0 && copy.empty}</p>
      {queue.isError && (
        <>
          <p role="alert">{loadError(queue.error)}</p>
          <button
            className="auth-button"
            type="button"
            disabled={queue.isFetching}
            onClick={() => {
              heading.current?.focus();
              void (queue.isFetchNextPageError ? queue.fetchNextPage() : queue.refetch());
            }}
          >
            {copy.retry}
          </button>
        </>
      )}
      {!!items?.length && (
        <div className="staff-table" role="region" aria-label={copy.title} tabIndex={0}>
          <table>
            <caption>{copy.title}</caption>
            <thead>
              <tr>
                <th scope="col">{copy.driverId}</th>
                <th scope="col">{copy.checkType}</th>
                <th scope="col">{copy.started}</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) => (
                <tr key={item.id}>
                  <th scope="row"><Link to={`/driver-verifications/${item.id}`}>{item.driverId}</Link></th>
                  <td>{copy.providers[item.provider]}</td>
                  <td><time dateTime={item.createdAt}>{new Date(item.createdAt).toLocaleString()}</time></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {queue.hasNextPage && !queue.isError && (
        <button className="auth-button" type="button" disabled={queue.isFetching} onClick={() => void queue.fetchNextPage()}>
          {queue.isFetchingNextPage ? copy.loadingMore : copy.loadMore}
        </button>
      )}
    </div>
  );
}
