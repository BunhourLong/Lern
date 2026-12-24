import { adminUserNotesPageSchema, createUserNoteSchema } from '@lern/contracts';
import { useIsMutating, useMutation, useQueryClient } from '@tanstack/react-query';
import { useId, useRef, useState, type SubmitEvent } from 'react';
import { accountKey, statusOf, unknownOutcome } from '../accounts/api';
import { PagedSection, Timestamp } from '../accounts/sections';
import { meKey } from '../auth/api';
import { strings } from '../strings/strings';
import { addUserNote } from './api';

const copy = strings.users.notes;
const shared = strings.accountActions;

function noteError(error: unknown) {
  if (unknownOutcome(error)) return copy.unknown;
  const status = statusOf(error);
  return status === 403 ? shared.errors.forbidden : status === 404 ? shared.errors.notFound : shared.errors.refused;
}

export function Notes({ userId }: { userId: string }) {
  const client = useQueryClient();
  const [message, setMessage] = useState<{ status?: string; alert?: string }>({});
  const [invalid, setInvalid] = useState(false);
  const inFlight = useRef(false);
  // The last send, kept only while its outcome is unknown: the same text again is the same note
  const unresolved = useRef<{ key: string; body: string } | null>(null);
  const form = useRef<HTMLFormElement>(null);
  const errorId = useId();

  // Asked of the cache, not this component: a write outlives leaving the page and coming back
  const mutationKey = ['user-note', userId];
  const saving = useIsMutating({ mutationKey }) > 0;
  const write = useMutation({
    mutationKey,
    mutationFn: ({ body, key }: { body: string; key: string }) => addUserNote(client, userId, body, key),
    gcTime: 0,
    networkMode: 'always',
    onSettled: async (_note, error, { body, key }) => {
      unresolved.current = error && unknownOutcome(error) ? { key, body } : null;
      await Promise.all([
        client.invalidateQueries({ queryKey: accountKey('users', userId, 'notes') }),
        statusOf(error) === 403 && client.invalidateQueries({ queryKey: meKey }),
      ]);
      if (error) {
        setMessage({ alert: noteError(error) });
      } else {
        form.current?.reset();
        setMessage({ status: copy.added });
      }
      inFlight.current = false;
    },
  });

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current || saving) return;
    const field = event.currentTarget.elements.namedItem('body') as HTMLTextAreaElement;
    const parsed = createUserNoteSchema.safeParse({ body: field.value });
    setMessage({});
    setInvalid(!parsed.success);
    if (!parsed.success) return field.focus();
    const { body } = parsed.data;
    const previous = unresolved.current;
    inFlight.current = true;
    write.mutate({ body, key: previous?.body === body ? previous.key : crypto.randomUUID() });
  }

  return (
    <PagedSection
      area="users"
      userId={userId}
      part="notes"
      schema={adminUserNotesPageSchema}
      title={copy.title}
      name={copy.name}
      caption={copy.caption}
      empty={copy.empty}
      columns={[copy.author, strings.drivers.date, copy.body]}
      top={
        <>
          <form ref={form} className="auth-form staff-form" noValidate onSubmit={submit}>
            <label>
              {copy.field}
              <textarea
                name="body"
                rows={3}
                required
                maxLength={1000}
                readOnly={saving}
                aria-invalid={invalid}
                aria-describedby={invalid ? errorId : undefined}
              />
            </label>
            {invalid && <p id={errorId} role="alert">{copy.invalid}</p>}
            {/* aria-disabled: focus stays on the button while the note is saved */}
            <button className="auth-button" type="submit" aria-disabled={saving}>{copy.add}</button>
          </form>
          <p className="staff-status" role="status">{saving ? shared.working : message.status}</p>
          {message.alert && <p role="alert">{message.alert}</p>}
        </>
      }
      row={(note) => (
        <tr key={note.id}>
          <th scope="row"><bdi>{note.authorName}</bdi></th>
          <td><Timestamp value={note.createdAt} /></td>
          <td><bdi className="note-body">{note.body}</bdi></td>
        </tr>
      )}
    />
  );
}
