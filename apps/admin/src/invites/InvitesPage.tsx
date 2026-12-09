import { createStaffInviteSchema, optionalStaffReasonSchema, type StaffInviteItem } from '@lern/contracts';
import { useInfiniteQuery, useQuery, useQueryClient, type QueryFilters } from '@tanstack/react-query';
import { useRef, useState, type SubmitEvent } from 'react';
import { useSession } from '../auth/session';
import { listStaffRoles } from '../staff/api';
import { strings } from '../strings/strings';
import { createInvite, inviteError, invitesKey, listInvites, revokeInvite } from './api';

const copy = strings.invites;

export function InvitesPage() {
  const { data } = useSession();
  const canInvite = data?.staff.permissions.includes('staff.invite') ?? false;
  return <Invites key={`${data?.staff.id}:${canInvite}`} canInvite={canInvite} />;
}

function Invites({ canInvite }: { canInvite: boolean }) {
  const client = useQueryClient();
  const [token, setToken] = useState<string | null>(null);
  const [writeError, setWriteError] = useState<string | null>(null);
  const [revokedEmail, setRevokedEmail] = useState<string | null>(null);
  const [isWriting, setIsWriting] = useState(false);
  const inFlight = useRef(false);
  const emailInput = useRef<HTMLInputElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const invites = useInfiniteQuery({
    queryKey: invitesKey,
    queryFn: ({ pageParam }) => listInvites(client, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
    retry: false,
  });
  const roles = useQuery({
    queryKey: ['staff', 'roles'],
    queryFn: () => listStaffRoles(client),
    retry: false,
  });
  const roleNames = new Map(roles.data?.items.map((role) => [role.id, role.name]));
  const items = invites.data?.pages.flatMap((page) => page.items);
  const inviteRoles = roles.data?.items.filter((role) => !role.isSystem && role.slug !== 'super_admin');
  const createDisabled = !inviteRoles?.length || isWriting || token !== null;

  async function write(action: 'create' | 'revoke', perform: () => Promise<void>) {
    const query = client.getQueryCache().find({ queryKey: invitesKey });
    const list: QueryFilters = { queryKey: invitesKey, predicate: (entry) => entry === query };
    inFlight.current = true;
    setIsWriting(true);
    setWriteError(null);
    setRevokedEmail(null);
    try {
      await perform();
    } catch (error) {
      setWriteError(inviteError(error, action));
    } finally {
      // Invalidation alone can reuse an initial fetch that started before the write.
      await client.cancelQueries(list);
      await client.invalidateQueries(list);
      inFlight.current = false;
      setIsWriting(false);
    }
  }

  function create(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canInvite || createDisabled || inFlight.current) return;

    const form = event.currentTarget;
    const fields = new FormData(form);
    const parsed = createStaffInviteSchema.safeParse({
      email: fields.get('email'),
      displayName: fields.get('displayName'),
      roleId: fields.get('roleId'),
      ttlHours: Number(fields.get('ttlHours')),
    });
    if (!parsed.success) {
      setWriteError(copy.errors.badRequest);
      return;
    }

    // The mutation cache would retain the one-time token.
    void write('create', async () => {
      const { token } = await createInvite(client, parsed.data);
      form.reset();
      setToken(token);
    });
  }

  function revoke(event: SubmitEvent<HTMLFormElement>, item: StaffInviteItem) {
    event.preventDefault();
    if (!canInvite || isWriting || inFlight.current) return;

    const form = event.currentTarget;
    const reason = new FormData(form).get('reason');
    const parsed = optionalStaffReasonSchema.safeParse({
      reason: typeof reason === 'string' ? reason.trim() || undefined : reason,
    });
    if (!parsed.success) {
      setWriteError(strings.staff.invalidReason);
      return;
    }

    void write('revoke', async () => {
      await revokeInvite(client, item.id, parsed.data, crypto.randomUUID());
      form.reset();
      setRevokedEmail(item.email);
      heading.current?.focus();
    });
  }

  return (
    <div className="staff-page">
      <title>{strings.app.title(copy.title)}</title>
      <h1 ref={heading} tabIndex={-1}>{copy.title}</h1>
      <p className="staff-status" role="status">{revokedEmail !== null && copy.revoked(revokedEmail)}</p>
      {invites.isPending && <p role="status">{copy.loading}</p>}
      {invites.error && <p role="alert">{inviteError(invites.error)}</p>}
      {roles.error && <p role="alert">{copy.rolesFailed}</p>}
      {writeError && <p role="alert">{writeError}</p>}
      {canInvite && (
        <form className="auth-form staff-form" onSubmit={create}>
          <label>
            {copy.columns.email}
            <input name="email" type="email" autoComplete="off" maxLength={254} ref={emailInput} required />
          </label>
          <label>
            {copy.columns.name}
            <input name="displayName" maxLength={200} required />
          </label>
          <label>
            {copy.columns.role}
            <select name="roleId" defaultValue="" disabled={!roles.data} required>
              <option value="" disabled>{copy.chooseRole}</option>
              {inviteRoles?.map((role) => <option key={role.id} value={role.id}>{role.name}</option>)}
            </select>
          </label>
          {roles.isPending && <p role="status">{strings.staff.loadingRoles}</p>}
          {roles.data && !inviteRoles?.length && <p role="status">{copy.noRoles}</p>}
          <label>
            {copy.ttlHours}
            <input name="ttlHours" type="number" min={1} max={168} defaultValue={72} required />
          </label>
          <button className="auth-button" type="submit" disabled={createDisabled}>{copy.create}</button>
        </form>
      )}
      <p className="staff-status" role="status">{token !== null && copy.linkShownOnce}</p>
      {token !== null && (
        <InviteLink token={token} onDismiss={() => {
          setToken(null);
          emailInput.current?.focus();
        }} />
      )}
      {items?.length === 0 && <p role="status">{copy.empty}</p>}
      {!!items?.length && (
        <div className="staff-table" role="region" aria-label={copy.title} tabIndex={0}>
          <table>
            <caption>{copy.title}</caption>
            <thead>
              <tr>
                {Object.entries(copy.columns).map(([key, label]) => <th key={key} scope="col">{label}</th>)}
                {canInvite && <th scope="col">{copy.actions}</th>}
              </tr>
            </thead>
            <tbody>
              {items.map((item) => (
                <tr key={item.id}>
                  <th scope="row">{item.email}</th>
                  <td>{item.displayName}</td>
                  <td>{roleNames.get(item.roleId) ?? item.roleId}</td>
                  <td>{copy.statuses[item.status]}</td>
                  <td><time dateTime={item.expiresAt}>{new Date(item.expiresAt).toLocaleString()}</time></td>
                  <td><time dateTime={item.createdAt}>{new Date(item.createdAt).toLocaleString()}</time></td>
                  {canInvite && (
                    <td>
                      {(item.status === 'open' || item.status === 'expired') && (
                        <form className="auth-form invite-revoke-form" onSubmit={(event) => revoke(event, item)}>
                          <label>
                            {copy.reason}
                            <input name="reason" aria-label={copy.reasonFor(item.email)} maxLength={1000} />
                          </label>
                          <button className="auth-button" type="submit" aria-label={copy.revokeFor(item.email)} disabled={isWriting}>
                            {copy.revoke}
                          </button>
                        </form>
                      )}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {invites.hasNextPage && (
        <button className="auth-button" type="button" disabled={invites.isFetching} onClick={() => void invites.fetchNextPage()}>
          {invites.isFetchingNextPage ? strings.staff.loadingMore : strings.staff.loadMore}
        </button>
      )}
    </div>
  );
}

function InviteLink({ token, onDismiss }: { token: string; onDismiss: () => void }) {
  const [copyResult, setCopyResult] = useState<'copied' | 'failed' | null>(null);
  const link = `${window.location.origin}/invite#${token}`;

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(link);
      setCopyResult('copied');
    } catch {
      setCopyResult('failed');
    }
  }

  return (
    <div className="auth-form staff-form">
      <label>
        {copy.link}
        <input type="text" value={link} readOnly autoFocus />
      </label>
      <button className="auth-button" type="button" onClick={() => void copyLink()}>{copy.copy}</button>
      <button className="auth-button" type="button" onClick={onDismiss}>{copy.dismiss}</button>
      <p className="staff-status" role="status">{copyResult === 'copied' && copy.copied}</p>
      {copyResult === 'failed' && <p role="alert">{copy.copyFailed}</p>}
    </div>
  );
}
