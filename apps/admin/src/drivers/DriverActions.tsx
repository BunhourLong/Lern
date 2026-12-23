import {
  adminDriverNoteSchema,
  adminDriverRidesPageSchema,
  banDriverSchema,
  optionalStaffReasonSchema,
  type AdminDriverDetail,
} from '@lern/contracts';
import { useIsMutating, useMutation, useQueryClient } from '@tanstack/react-query';
import { useId, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode, type RefObject, type SubmitEvent } from 'react';
import { meKey } from '../auth/api';
import { hasPermission, useSession } from '../auth/session';
import { strings } from '../strings/strings';
import {
  actionError,
  actOnDriver,
  currentRide,
  driverKey,
  statusOf,
  unknownOutcome,
  useDriverPages,
  type DriverAction,
} from './api';

const copy = strings.drivers.actions;
const actions: DriverAction[] = ['suspend', 'unsuspend', 'ban', 'forceLogout'];
const schemas = {
  suspend: adminDriverNoteSchema,
  unsuspend: adminDriverNoteSchema,
  ban: banDriverSchema,
  forceLogout: optionalStaffReasonSchema,
};

type Send = { action: DriverAction; body: { reason?: string }; key: string };

export function DriverActions({ driver, stale, reading }: { driver: AdminDriverDetail; stale: boolean; reading: boolean }) {
  const { userId, verification, availability } = driver;
  const client = useQueryClient();
  const { data: me } = useSession();
  const [step, setStep] = useState<{ action: DriverAction; id: number } | null>(null);
  const [message, setMessage] = useState<{ status?: string; alert?: string }>({});
  const [invalid, setInvalid] = useState(false);
  const inFlight = useRef(false);
  // The last send of the open step, kept only while its outcome is unknown
  const unresolved = useRef<{ key: string; reason?: string } | null>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const titleId = useId();
  const errorId = useId();
  const queryKey = driverKey(userId, 'detail');

  const permissions = me?.staff.permissions;
  const canRides = hasPermission(permissions, 'rides.view');
  const rides = useDriverPages(userId, 'rides', adminDriverRidesPageSchema, canRides && step !== null);
  const checking = reading || (canRides && rides.fetchStatus !== 'idle');

  const allowed: Record<DriverAction, boolean> = {
    suspend: hasPermission(permissions, 'drivers.suspend') && verification === 'verified',
    unsuspend: hasPermission(permissions, 'drivers.unsuspend') && verification === 'suspended',
    ban: hasPermission(permissions, 'drivers.ban') && verification !== 'banned',
    forceLogout: hasPermission(permissions, 'users.force_logout'),
  };

  // Asked of the cache, not this component: a write outlives leaving the page and coming back
  const mutationKey = ['driver-write', userId];
  const writing = useIsMutating({ mutationKey }) > 0;
  const write = useMutation({
    mutationKey,
    mutationFn: ({ action, body, key }: Send) => actOnDriver(client, userId, action, body, key),
    networkMode: 'always',
    onMutate: () => client.getQueryCache().find({ queryKey }),
    onSettled: async (state, error, { action, body, key }, previousQuery) => {
      // Signing out or switching staff removes the previous session's queries.
      try {
        if (!previousQuery || client.getQueryCache().find({ queryKey }) !== previousQuery) return;
        unresolved.current = error && unknownOutcome(error) ? { key, reason: body.reason } : null;
        if (state) {
          client.setQueryData<AdminDriverDetail>(queryKey, (cached) => cached && { ...cached, ...state });
        }
        await Promise.all([
          client.invalidateQueries({ queryKey: ['drivers', userId] }),
          statusOf(error) === 403 && client.invalidateQueries({ queryKey: meKey }),
        ]);
        if (error) {
          setMessage({ alert: actionError(error, action) });
        } else {
          setStep(null);
          setMessage({ status: copy.done[action] });
        }
      } finally {
        inFlight.current = false;
      }
    },
  });

  // Closed for good: it must not come back when the state allows it again
  if (step && !writing && !allowed[step.action]) {
    setStep(null);
    if (!message.status && !message.alert) setMessage({ status: copy.closed });
  }

  if (!step && !message.status && !message.alert && !actions.some((action) => allowed[action])) return null;

  function open(action: DriverAction, event: MouseEvent<HTMLButtonElement>) {
    if (inFlight.current) return;
    opener.current = event.currentTarget;
    unresolved.current = null;
    setInvalid(false);
    setMessage({});
    setStep({ action, id: (step?.id ?? 0) + 1 });
    void client.invalidateQueries({ queryKey });
    if (canRides) void client.invalidateQueries({ queryKey: driverKey(userId, 'rides') });
  }

  function cancel() {
    (opener.current?.disabled ? heading.current : opener.current)?.focus();
    setStep(null);
  }

  function submit(event: SubmitEvent<HTMLFormElement>, action: DriverAction) {
    event.preventDefault();
    // The cache is asked too: a re-read started by this tick's click hasn't rendered yet
    if (inFlight.current || stale || checking || client.getQueryState(queryKey)?.fetchStatus !== 'idle') return;
    const field = event.currentTarget.elements.namedItem('reason') as HTMLTextAreaElement;
    const parsed = schemas[action].safeParse({ reason: field.value.trim() || undefined });
    setMessage({});
    setInvalid(!parsed.success);
    if (!parsed.success) {
      field.focus();
      return;
    }
    const { reason } = parsed.data;
    // Only force logout sends a key again: a move's state guard refuses a second apply, and a replayed 200 could report a state since undone
    const previous = action === 'forceLogout' ? unresolved.current : null;
    inFlight.current = true;
    heading.current?.focus();
    write.mutate({ action, body: parsed.data, key: previous && previous.reason === reason ? previous.key : crypto.randomUUID() });
  }

  function consequence(action: DriverAction) {
    if (action === 'unsuspend') return copy.restored;
    if (action === 'forceLogout') return copy.signedOut;
    if (availability !== 'on_trip') return copy[availability];
    const pages = canRides && !rides.isError ? rides.data?.pages : undefined;
    const ride = pages && currentRide(pages[pages.length - 1], pages.flatMap((page) => page.items));
    if (ride?.status === 'in_progress') return copy.rideInProgress;
    return ride?.status === 'driver_assigned' || ride?.status === 'driver_arrived' ? copy.rideCancelled : copy.onTrip;
  }

  return (
    <section aria-labelledby={titleId}>
      <h2 id={titleId} ref={heading} tabIndex={-1}>{copy.title}</h2>
      <p className="staff-status" role="status">{writing ? copy.working : message.status}</p>
      {message.alert && <p role="alert">{message.alert}</p>}
      <div className="driver-actions">
        {actions.filter((action) => allowed[action]).map((action) => (
          <button
            key={action}
            className="auth-button"
            type="button"
            disabled={writing || stale}
            onClick={(event) => open(action, event)}
          >
            {copy.open[action]}
          </button>
        ))}
      </div>
      {step && (
        <Step key={step.id} title={copy.question[step.action]} fallback={heading}>
          <p role="status">{checking ? copy.checking : stale ? copy.stale : consequence(step.action)}</p>
          {step.action === 'ban' && <p>{copy.final}</p>}
          {(step.action === 'suspend' || step.action === 'ban') && <p>{copy.mayChange}</p>}
          <form className="auth-form staff-form" noValidate onSubmit={(event) => submit(event, step.action)}>
            <label>
              {step.action === 'ban' ? copy.reason : copy.optionalReason}
              <textarea
                name="reason"
                rows={3}
                required={step.action === 'ban'}
                maxLength={1000}
                disabled={writing}
                aria-invalid={invalid}
                aria-describedby={invalid ? errorId : undefined}
              />
            </label>
            {invalid && <p id={errorId} role="alert">{step.action === 'ban' ? copy.invalidReason : copy.invalidNote}</p>}
            {/* aria-disabled while reading: focus survives a refetch on window focus */}
            <button className="auth-button" type="submit" disabled={writing} aria-disabled={checking || stale}>
              {copy.confirm[step.action]}
            </button>
            <button className="auth-button" type="button" disabled={writing} onClick={cancel}>{copy.cancel}</button>
          </form>
        </Step>
      )}
    </section>
  );
}

// Takes focus when it opens, and hands it to `fallback` if it goes while holding it
function Step({ title, fallback, children }: { title: string; fallback: RefObject<HTMLElement | null>; children: ReactNode }) {
  const root = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    const node = root.current!;
    const back = fallback.current;
    heading.current!.focus();
    return () => {
      if (node.contains(document.activeElement)) back?.focus();
    };
  }, [fallback]);
  return (
    <div ref={root}>
      <h3 ref={heading} tabIndex={-1}>{title}</h3>
      {children}
    </div>
  );
}
