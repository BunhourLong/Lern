import { adminRideDisputeSchema, openRideDisputeSchema } from '@lern/contracts';
import { skipToken, useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useRef, useState, type SubmitEvent } from 'react';
import { Link } from 'react-router';
import { accountKey, statusOf, unknownOutcome } from '../accounts/api';
import { Step } from '../accounts/Step';
import { json, meKey, request } from '../auth/api';
import { hasPermission, useSession } from '../auth/session';
import { casePermissions, resolvePermission } from '../ride-cases/api';
import { strings } from '../strings/strings';

type Send = { key: string; description: string };
type Sends = { sends: Send[]; openedId?: string };

export function OpenDispute({ rideId }: { rideId: string }) {
  const client = useQueryClient();
  const { data: me } = useSession();
  const copy = strings['ride-disputes'].opening;
  const actions = strings.accountActions;
  const sendsKey = ['ride-dispute-sends', rideId] as const;
  const cached = useQuery<Sends>({ queryKey: sendsKey, queryFn: skipToken, gcTime: Infinity }).data;
  const allowed = hasPermission(me?.staff.permissions, casePermissions['ride-disputes']) &&
    hasPermission(me?.staff.permissions, resolvePermission['ride-disputes']);
  const [open, setOpen] = useState(false);
  const [description, setDescription] = useState('');
  const [invalid, setInvalid] = useState(false);
  const [alert, setAlert] = useState<string>();
  const inFlight = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const titleId = useId();
  const errorId = useId();
  const mutationKey = ['ride-disputes-open', rideId];
  const sending = useIsMutating({ mutationKey }) > 0;

  const write = useMutation({
    mutationKey,
    mutationFn: ({ key, description: value }: Send & { retry: boolean }) =>
      request(client, '/admin/ride-disputes', json(adminRideDisputeSchema), {
        method: 'POST',
        body: { rideId, description: value },
        idempotencyKey: key,
      }),
    gcTime: 0,
    networkMode: 'always',
    onMutate: () => client.getQueryCache().find({ queryKey: sendsKey }),
    onSettled: async (answer, error, { key, retry }, previousQuery) => {
      try {
        // Signing out or switching staff removes the previous session's queries.
        if (!previousQuery || client.getQueryCache().find({ queryKey: sendsKey }) !== previousQuery) return;
        const current = client.getQueryData<Sends>(sendsKey) ?? { sends: [] };
        const unknown = error !== null && (unknownOutcome(error) || statusOf(error) === 409);
        if (answer) {
          client.setQueryData<Sends>(sendsKey, {
            sends: current.sends.filter((send) => send.key !== key),
            openedId: answer.id,
          });
          setOpen(false);
          setDescription('');
          setAlert(undefined);
        } else if (!unknown) {
          if (!retry) client.setQueryData<Sends>(sendsKey, { sends: current.sends.filter((send) => send.key !== key) });
          const status = statusOf(error);
          setAlert(status === 403 ? copy.errors.forbidden
            : status === 404 ? strings.rides.notFound
            : strings['ride-flags'].resolution.errors.refused);
        }
        await Promise.all([
          (answer !== undefined || unknown) && client.invalidateQueries({ queryKey: ['ride-disputes'] }),
          statusOf(error) === 403 && client.invalidateQueries({ queryKey: meKey }),
          statusOf(error) === 404 && client.invalidateQueries({ queryKey: accountKey('rides', rideId, 'detail') }),
        ]);
      } finally {
        inFlight.current = false;
      }
    },
  });

  // Permission lost while the step is open (any /me answer): close it and keep the section for the alert
  if (!allowed && open) {
    setOpen(false);
    setAlert(copy.errors.forbidden);
  }
  if (!allowed && !alert && cached?.openedId === undefined) return null;

  const openedId = cached?.openedId;
  const sends = cached?.sends ?? [];

  function start() {
    const current = client.getQueryData<Sends>(sendsKey);
    setOpen(true);
    setDescription(current?.sends.at(-1)?.description ?? '');
    setInvalid(false);
    setAlert(undefined);
    if (current?.openedId !== undefined) client.setQueryData<Sends>(sendsKey, { sends: current.sends });
  }

  function cancel() {
    heading.current?.focus();
    setOpen(false);
    setDescription('');
  }

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current) return;
    const parsed = openRideDisputeSchema.shape.description.safeParse(description);
    setAlert(undefined);
    setInvalid(!parsed.success);
    if (!parsed.success) {
      field.current?.focus();
      return;
    }
    const trimmed = parsed.data;
    const current = client.getQueryData<Sends>(sendsKey) ?? { sends: [] };
    const existing = current.sends.find((send) => send.description === trimmed);
    const key = existing?.key ?? crypto.randomUUID();
    client.setQueryData<Sends>(sendsKey, {
      sends: [...current.sends.filter((send) => send.description !== trimmed), { key, description: trimmed }],
    });
    inFlight.current = true;
    heading.current?.focus();
    write.mutate({ key, description: trimmed, retry: existing !== undefined });
  }

  return (
    <section aria-labelledby={titleId}>
      <h2 id={titleId} ref={heading} tabIndex={-1}>{copy.title}</h2>
      <p className="staff-status" role="status">{sending ? actions.working : openedId !== undefined ? copy.opened : ''}</p>
      {!sending && (openedId !== undefined ? (
        <p><Link to={`/ride-disputes/${openedId}`}>{strings['ride-disputes'].disputeLabel(openedId)}</Link></p>
      ) : sends.length > 0 ? (
        <>
          <p role="alert">{copy.errors.unknown}</p>
          <p><Link to={`/ride-disputes?status=all&rideId=${rideId}`}>{copy.check}</Link></p>
        </>
      ) : null)}
      {alert && <p role="alert">{alert}</p>}
      {allowed && (open ? (
        <Step title={copy.question} fallback={heading}>
          <p>{copy.consequence}</p>
          <form className="auth-form staff-form" noValidate onSubmit={submit}>
            <label>
              {copy.description}
              <textarea
                ref={field}
                name="description"
                rows={3}
                required
                maxLength={1000}
                readOnly={sending}
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                aria-invalid={invalid}
                aria-describedby={invalid ? errorId : undefined}
              />
            </label>
            {invalid && <p id={errorId} role="alert">{copy.invalid}</p>}
            <button className="auth-button" type="submit" disabled={sending}>
              {copy.confirm}
            </button>
            <button className="auth-button" type="button" disabled={sending} onClick={cancel}>
              {actions.cancel}
            </button>
          </form>
        </Step>
      ) : (
        <button className="auth-button" type="button" disabled={sending} onClick={start}>
          {copy.open}
        </button>
      ))}
    </section>
  );
}
