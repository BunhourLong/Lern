import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type SubmitEvent } from 'react';
import { Link } from 'react-router';
import { strings } from '../strings/strings';
import { listStaff, staffError, staffListKey } from './api';

const copy = strings.staff;
const roleList = new Intl.ListFormat();

export function StaffListPage() {
  const client = useQueryClient();
  const [search, setSearch] = useState('');
  const staff = useInfiniteQuery({
    queryKey: [...staffListKey, search],
    queryFn: ({ pageParam }) => listStaff(client, search, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
    retry: false,
  });
  const accounts = staff.data?.pages.flatMap((page) => page.items);

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = new FormData(event.currentTarget).get('search');
    if (typeof value !== 'string') return;
    const term = value.trim();
    if (term === search && staff.isError) void staff.refetch();
    else setSearch(term);
  }

  return (
    <div className="staff-page">
      <title>{strings.app.title(copy.list)}</title>
      <h1>{copy.list}</h1>
      <form className="auth-form staff-form" onSubmit={submit} role="search">
        <label>
          {copy.searchLabel}
          <input name="search" type="search" maxLength={100} />
        </label>
        <button className="auth-button" type="submit">{copy.search}</button>
      </form>
      {staff.isPending && <p role="status">{copy.loading}</p>}
      {staff.isError && <p role="alert">{staffError(staff.error)}</p>}
      {accounts?.length === 0 && <p role="status">{copy.noAccounts}</p>}
      {!!accounts?.length && (
        <div className="staff-table" role="region" aria-label={copy.list} tabIndex={0}>
          <table>
            <caption>{copy.list}</caption>
            <thead>
              <tr>
                <th scope="col">{copy.name}</th>
                <th scope="col">{copy.email}</th>
                <th scope="col">{copy.status}</th>
                <th scope="col">{copy.roles}</th>
                <th scope="col">{copy.sessions}</th>
              </tr>
            </thead>
            <tbody>
              {accounts.map((account) => (
                <tr key={account.id}>
                  <th scope="row"><Link to={`/staff/${account.id}`}>{account.displayName || account.email}</Link></th>
                  <td>{account.email}</td>
                  <td>{copy.statuses[account.status]}</td>
                  <td>{roleList.format(account.roles.map((role) => role.name)) || copy.none}</td>
                  <td>{account.activeSessionCount}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {staff.hasNextPage && (
        <button className="auth-button" type="button" disabled={staff.isFetching} onClick={() => void staff.fetchNextPage()}>
          {staff.isFetchingNextPage ? copy.loadingMore : copy.loadMore}
        </button>
      )}
    </div>
  );
}
