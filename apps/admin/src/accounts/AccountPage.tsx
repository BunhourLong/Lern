import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, type ReactNode } from 'react';
import { Link } from 'react-router';
import { strings } from '../strings/strings';
import { accountKey, getAccount, loadError, type Area } from './api';

// One account's or ride's page: the record every section depends on, then what `children` makes of it
export function AccountPage<T>({ area, userId, name, schema, back, children }: {
  area: Area;
  userId: string;
  name: string;
  schema: { parse(value: unknown): T };
  back?: string;
  children: (record: T, state: { stale: boolean; reading: boolean }) => ReactNode;
}) {
  const client = useQueryClient();
  const heading = useRef<HTMLHeadingElement>(null);
  const detail = useQuery({
    queryKey: accountKey(area, userId, 'detail'),
    queryFn: () => getAccount(client, area, userId, 'detail', schema),
    retry: false,
  });
  const copy = strings[area];

  return (
    <div className="staff-page">
      <title>{strings.app.title(copy.detail)}</title>
      <Link to={back ?? `/${area}`}>{copy.back}</Link>
      <h1 ref={heading} tabIndex={-1}>{copy.detail}</h1>
      <p className="staff-status" role="status">{detail.isPending && strings.drivers.loading(name)}</p>
      {detail.isError && (
        <>
          <p role="alert">{loadError(detail.error, area)}</p>
          <button
            className="auth-button"
            type="button"
            disabled={detail.isFetching}
            onClick={() => {
              heading.current?.focus();
              void detail.refetch();
              // An open action step words the current ride: read it again too
              void client.invalidateQueries({ queryKey: accountKey(area, userId, 'rides') });
            }}
          >
            {strings.drivers.retry}
          </button>
        </>
      )}
      {detail.data !== undefined && children(detail.data, { stale: detail.isError, reading: detail.fetchStatus !== 'idle' })}
    </div>
  );
}
