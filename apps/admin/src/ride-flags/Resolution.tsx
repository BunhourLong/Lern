import { resolveRideFlagSchema, type AdminRideFlag } from '@lern/contracts';
import { useIsMutating, useMutation, useQueryClient } from '@tanstack/react-query';
import { useId, useRef, useState, type SubmitEvent } from 'react';
import { statusOf } from '../accounts/api';
import { Step } from '../accounts/Step';
import { Timestamp } from '../accounts/sections';
import { meKey } from '../auth/api';
import { strings } from '../strings/strings';
import { flagDetailKey, resolveError, resolveFlag, unclearOutcome } from './api';

const copy = strings['ride-flags'].resolution;
const shared = strings.accountActions;

export function Resolution({ flag, stale }: { flag: AdminRideFlag; stale: boolean }) {
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [invalid, setInvalid] = useState(false);
  const [message, setMessage] = useState<{ status?: string; alert?: string }>({});
  const inFlight = useRef(false);
  // The last send, kept only while its outcome is unknown: the same reason again is the same resolution
  const unresolved = useRef<{ key: string; reason: string } | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const titleId = useId();
  const errorId = useId();
  const queryKey = flagDetailKey(flag.id);
  const mutationKey = ['ride-flag-resolve', flag.id];
  const sending = useIsMutating({ mutationKey }) > 0;
  const resolved = flag.resolvedAt !== null;

  const write = useMutation({
    mutationKey,
    mutationFn: ({ reason: value, key }: { reason: string; key: string }) => resolveFlag(client, flag.id, value, key),
    onMutate: () => client.getQueryCache().find({ queryKey }),
    gcTime: 0,
    networkMode: 'always',
    onSettled: async (answer, error, { reason: value, key }, previousQuery) => {
      try {
        // Signing out or switching staff removes the previous session's queries.
        if (!previousQuery || client.getQueryCache().find({ queryKey }) !== previousQuery) return;
        unresolved.current = error && unclearOutcome(error) ? { key, reason: value } : null;
        if (answer) client.setQueryData<AdminRideFlag>(queryKey, (cached) => cached && answer);
        await Promise.all([
          client.invalidateQueries({ queryKey: ['ride-flags'] }),
          statusOf(error) === 403 && client.invalidateQueries({ queryKey: meKey }),
        ]);
        if (error) {
          setMessage({ alert: resolveError(error) });
        } else {
          setOpen(false);
          setMessage({ status: copy.resolved });
        }
      } finally {
        inFlight.current = false;
      }
    },
  });

  // A refetch that shows the flag resolved by someone else while the step is open
  if (resolved && open) {
    setOpen(false);
    const kept = message.alert === copy.errors.unknown || message.alert === copy.errors.alreadyResolved;
    if (!sending && !kept) setMessage({ status: copy.resolvedMeanwhile });
  }

  function start() {
    if (inFlight.current || sending || stale) return;
    setReason('');
    setInvalid(false);
    setMessage({});
    setOpen(true);
    void client.invalidateQueries({ queryKey });
  }

  function cancel() {
    heading.current?.focus();
    setOpen(false);
    setReason('');
    setInvalid(false);
  }

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current || sending || stale) return;
    const parsed = resolveRideFlagSchema.safeParse({ reason });
    setMessage({});
    setInvalid(!parsed.success);
    if (!parsed.success) {
      field.current?.focus();
      return;
    }
    const trimmed = parsed.data.reason;
    const previous = unresolved.current;
    const key = previous?.reason === trimmed ? previous.key : crypto.randomUUID();
    inFlight.current = true;
    heading.current?.focus();
    write.mutate({ reason: trimmed, key });
  }

  return (
    <section aria-labelledby={titleId}>
      <h2 id={titleId} ref={heading} tabIndex={-1}>{copy.title}</h2>
      <p className="staff-status" role="status">{sending ? shared.working : message.status}</p>
      {message.alert && <p role="alert">{message.alert}</p>}
      {resolved ? (
        <dl>
          <dt>{copy.resolvedBy}</dt>
          <dd>{flag.resolvedByName ?? strings.driverVerifications.none}</dd>
          <dt>{copy.resolvedAt}</dt>
          <dd>{flag.resolvedAt && <Timestamp value={flag.resolvedAt} />}</dd>
          <dt>{copy.reason}</dt>
          <dd><bdi className="note-body">{flag.resolutionReason ?? strings.driverVerifications.none}</bdi></dd>
        </dl>
      ) : open ? (
        <Step title={copy.question} fallback={heading}>
          <p>{copy.consequence}</p>
          <form className="auth-form staff-form" noValidate onSubmit={submit}>
            <label>
              {copy.reason}
              <textarea
                ref={field}
                name="reason"
                rows={3}
                required
                maxLength={1000}
                readOnly={sending}
                value={reason}
                onChange={(event) => setReason(event.target.value)}
                aria-invalid={invalid}
                aria-describedby={invalid ? errorId : undefined}
              />
            </label>
            {invalid && <p id={errorId} role="alert">{shared.invalidReason}</p>}
            {/* aria-disabled while stale: focus survives a refetch on window focus */}
            <button className="auth-button" type="submit" disabled={sending} aria-disabled={sending || stale}>
              {copy.confirm}
            </button>
            <button className="auth-button" type="button" disabled={sending} onClick={cancel}>
              {shared.cancel}
            </button>
          </form>
        </Step>
      ) : (
        <button className="auth-button" type="button" disabled={stale || sending} onClick={start}>
          {copy.resolve}
        </button>
      )}
    </section>
  );
}
