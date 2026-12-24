import { resolveRideDisputeSchema, resolveRideFlagSchema } from '@lern/contracts';
import { useIsMutating, useMutation, useQueryClient } from '@tanstack/react-query';
import { useId, useRef, useState, type SubmitEvent } from 'react';
import { statusOf } from '../accounts/api';
import { Step } from '../accounts/Step';
import { Timestamp } from '../accounts/sections';
import { meKey } from '../auth/api';
import { hasPermission, useSession } from '../auth/session';
import { strings } from '../strings/strings';
import { caseDetailKey, resolveCase, resolveError, resolvePermission, unclearOutcome, type CaseArea, type RideCase } from './api';

const shared = strings['ride-flags'].resolution;
const actions = strings.accountActions;

export function Resolution<T extends RideCase>({ area, record, stale, schema }: {
  area: CaseArea;
  record: T;
  stale: boolean;
  schema: { parse(value: unknown): T };
}) {
  const client = useQueryClient();
  const { data: me } = useSession();
  const canResolve = hasPermission(me?.staff.permissions, resolvePermission[area]);
  const copy = strings[area].resolution;
  const reasonSchema = area === 'ride-flags' ? resolveRideFlagSchema : resolveRideDisputeSchema;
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
  const queryKey = caseDetailKey(area, record.id);
  const mutationKey = [`${area}-resolve`, record.id];
  const sending = useIsMutating({ mutationKey }) > 0;
  const resolved = record.resolvedAt !== null;

  const write = useMutation({
    mutationKey,
    mutationFn: ({ reason: value, key }: { reason: string; key: string }) => resolveCase(client, area, schema, record.id, value, key),
    onMutate: () => client.getQueryCache().find({ queryKey }),
    gcTime: 0,
    networkMode: 'always',
    onSettled: async (answer, error, { reason: value, key }, previousQuery) => {
      try {
        // Signing out or switching staff removes the previous session's queries.
        if (!previousQuery || client.getQueryCache().find({ queryKey }) !== previousQuery) return;
        unresolved.current = error && unclearOutcome(error, area) ? { key, reason: value } : null;
        if (answer) client.setQueryData<T>(queryKey, (cached) => cached && answer);
        await Promise.all([
          client.invalidateQueries({ queryKey: [area] }),
          statusOf(error) === 403 && client.invalidateQueries({ queryKey: meKey }),
        ]);
        if (error) {
          setMessage({ alert: resolveError(error, area) });
        } else {
          setOpen(false);
          setMessage({ status: copy.resolved });
        }
      } finally {
        inFlight.current = false;
      }
    },
  });

  // A refetch that shows the record resolved by someone else while the step is open
  if (resolved && open) {
    setOpen(false);
    const kept = message.alert === copy.errors.unknown || message.alert === copy.errors.alreadyResolved;
    if (!sending && !kept) setMessage({ status: copy.resolvedMeanwhile });
  }

  // Permission lost while the step is open (any /me answer): close the step, the read-only line takes over
  if (!canResolve && open) setOpen(false);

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
    const parsed = reasonSchema.safeParse({ reason });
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
      <h2 id={titleId} ref={heading} tabIndex={-1}>{shared.title}</h2>
      <p className="staff-status" role="status">{sending ? actions.working : message.status}</p>
      {message.alert && <p role="alert">{message.alert}</p>}
      {resolved ? (
        <dl>
          <dt>{shared.resolvedBy}</dt>
          <dd>{record.resolvedByName ?? strings.driverVerifications.none}</dd>
          <dt>{shared.resolvedAt}</dt>
          <dd>{record.resolvedAt && <Timestamp value={record.resolvedAt} />}</dd>
          <dt>{shared.reason}</dt>
          <dd><bdi className="note-body">{record.resolutionReason ?? strings.driverVerifications.none}</bdi></dd>
        </dl>
      ) : !canResolve ? (
        <p>{copy.readOnly}</p>
      ) : open ? (
        <Step title={copy.question} fallback={heading}>
          <p>{copy.consequence}</p>
          <form className="auth-form staff-form" noValidate onSubmit={submit}>
            <label>
              {shared.reason}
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
            {invalid && <p id={errorId} role="alert">{actions.invalidReason}</p>}
            {/* aria-disabled while stale: focus survives a refetch on window focus */}
            <button className="auth-button" type="submit" disabled={sending} aria-disabled={sending || stale}>
              {shared.confirm}
            </button>
            <button className="auth-button" type="button" disabled={sending} onClick={cancel}>
              {actions.cancel}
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
