import { adminUserDetailSchema, adminUserSearchSchema, normalizePhone } from '@lern/contracts';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type SubmitEvent } from 'react';
import { useNavigate } from 'react-router';
import { statusOf } from '../accounts/api';
import { useSession } from '../auth/session';
import { strings } from '../strings/strings';
import { searchUser } from './api';

const copy = strings.users;

export function UsersPage() {
  const { data: me } = useSession();
  // Keyed by staff: what one staff member typed or searched is nothing to the next
  return <Lookup key={me?.staff.id} />;
}

function Lookup() {
  const client = useQueryClient();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const [message, setMessage] = useState<{ status?: string; alert?: string }>({});
  // One at a time: each search counts against the hourly limit
  const searching = useRef(false);
  // A search answered after the page was left must not navigate
  const left = useRef(false);
  useEffect(() => {
    left.current = false;
    return () => {
      left.current = true;
    };
  }, []);

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (searching.current) return;
    const field = event.currentTarget.elements.namedItem('query') as HTMLInputElement;
    const text = field.value.trim();
    setMessage({});
    const id = adminUserDetailSchema.shape.userId.safeParse(text);
    // No letters: a cut-off ID keeps enough digits to be searched as someone's number
    const search = adminUserSearchSchema.safeParse({ phone: /\p{L}/u.test(text) ? '' : normalizePhone(text) });
    setInvalid(!id.success && !search.success);
    if (id.success) return void navigate(`/users/${id.data.toLowerCase()}`);
    if (!search.success) return field.focus();

    searching.current = true;
    setBusy(true);
    try {
      const { user } = await searchUser(client, search.data);
      if (left.current) return;
      if (user) void navigate(`/users/${user.userId}`);
      else setMessage({ status: copy.noMatch });
    } catch (error) {
      const status = statusOf(error);
      setMessage({
        alert: status === 403 ? copy.searchForbidden : status === 429 ? copy.searchLimited : copy.searchFailed,
      });
    } finally {
      searching.current = false;
      setBusy(false);
    }
  }

  return (
    <div className="staff-page">
      <title>{strings.app.title(copy.title)}</title>
      <h1 tabIndex={-1}>{copy.title}</h1>
      <form className="auth-form staff-form" noValidate onSubmit={(event) => void submit(event)}>
        <label>
          {copy.query}
          <input
            name="query"
            autoComplete="off"
            readOnly={busy}
            aria-invalid={invalid}
            aria-describedby={invalid ? 'user-query-error' : undefined}
          />
        </label>
        {invalid && <p id="user-query-error" role="alert">{copy.invalidQuery}</p>}
        {/* aria-disabled: focus stays on the button while the search runs */}
        <button className="auth-button" type="submit" aria-disabled={busy}>{copy.search}</button>
      </form>
      <p className="staff-status" role="status">{busy ? copy.searching : message.status}</p>
      {message.alert && <p role="alert">{message.alert}</p>}
    </div>
  );
}
