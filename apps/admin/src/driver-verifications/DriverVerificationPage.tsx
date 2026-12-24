import {
  adminDriverVerificationItemSchema,
  approveDriverVerificationSchema,
  refuseDriverVerificationSchema,
  verificationRefusalReasonSchema,
} from '@lern/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type SubmitEvent } from 'react';
import { Link, useParams } from 'react-router';
import { useSession } from '../auth/session';
import { NotFoundPage } from '../layout/NotFoundPage';
import { strings } from '../strings/strings';
import {
  decideVerification,
  decisionError,
  getVerification,
  loadError,
  verificationDetailKey,
  verificationQueueKey,
  type Decision,
} from './api';
import { Captures } from './Captures';

const copy = strings.driverVerifications;

function Timestamp({ value }: { value: string }) {
  return <time dateTime={value}>{new Date(value).toLocaleString()}</time>;
}

export function DriverVerificationPage() {
  const { id } = useParams<'id'>();
  const parsed = adminDriverVerificationItemSchema.shape.id.safeParse(id);
  if (!parsed.success) return <NotFoundPage />;
  const attemptId = parsed.data.toLowerCase();
  return <Verification key={attemptId} id={attemptId} />;
}

function Verification({ id }: { id: string }) {
  const client = useQueryClient();
  const { data: me } = useSession();
  const [invalid, setInvalid] = useState<Decision['type'] | 'refusalReason' | null>(null);
  const inFlight = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const queryKey = verificationDetailKey(id);
  const detail = useQuery({ queryKey, queryFn: () => getVerification(client, id), retry: false });
  const attempt = detail.data;
  const canView = me?.staff.permissions.includes('verification.media.view') ?? false;
  const canOpenDriver = me?.staff.permissions.includes('drivers.view') ?? false;
  // A failed refetch keeps the old data: nothing is shown or decided on it
  const status = detail.isError ? undefined : attempt?.status;
  const open = status === 'submitted';

  const write = useMutation({
    mutationFn: ({ decision, key }: { decision: Decision; key: string }) => decideVerification(client, id, decision, key),
    networkMode: 'always',
    onMutate: () => client.getQueryCache().find({ queryKey }),
    onSettled: async (result, _error, _variables, previousQuery) => {
      // Signing out or switching staff removes the previous session's queries.
      try {
        if (!previousQuery || client.getQueryCache().find({ queryKey }) !== previousQuery) return;
        if (result) client.setQueryData(queryKey, result);
        await Promise.all([
          client.invalidateQueries({ queryKey }),
          client.invalidateQueries({ queryKey: verificationQueueKey }),
        ]);
      } finally {
        inFlight.current = false;
      }
    },
  });

  // The forms take focus with them when they go
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !open) heading.current?.focus();
    wasOpen.current = open;
  }, [open]);

  function decide(decision: Decision) {
    inFlight.current = true;
    setInvalid(null);
    write.mutate({ decision, key: crypto.randomUUID() });
  }

  function submit(event: SubmitEvent<HTMLFormElement>, type: Decision['type']) {
    event.preventDefault();
    if (inFlight.current || write.isPending) return;
    const { elements } = event.currentTarget;
    const field = elements.namedItem('reason') as HTMLTextAreaElement;
    const select = elements.namedItem('refusalReason') as HTMLSelectElement | null; // the refuse form's only
    const parsed = type === 'approve'
      ? approveDriverVerificationSchema.safeParse({ reason: field.value.trim() || undefined })
      : refuseDriverVerificationSchema.safeParse({ reason: field.value, refusalReason: select!.value });
    if (!parsed.success) {
      write.reset();
      // The select is above the note, so it is reported and focused first
      const unchosen = parsed.error.issues.some((issue) => issue.path[0] === 'refusalReason');
      setInvalid(unchosen ? 'refusalReason' : type);
      (unchosen ? select! : field).focus();
      return;
    }
    if (type === 'approve' && !window.confirm(copy.confirmApprove)) return;
    decide({ type, body: parsed.data } as Decision);
  }

  function form(type: Decision['type'], label: string, error: string) {
    const isInvalid = invalid === type;
    const errorId = `${type}-error`;
    return (
      <form className="auth-form staff-form" noValidate onSubmit={(event) => submit(event, type)}>
        {type === 'refuse' && (
          <>
            <label>
              {copy.refusalReason}
              <select
                name="refusalReason"
                defaultValue=""
                required
                disabled={write.isPending}
                aria-invalid={invalid === 'refusalReason'}
                aria-describedby={invalid === 'refusalReason' ? 'refusalReason-error' : undefined}
              >
                <option value="">{copy.chooseRefusalReason}</option>
                {verificationRefusalReasonSchema.options.map((code) => <option key={code} value={code}>{copy.refusalReasons[code]}</option>)}
              </select>
            </label>
            {invalid === 'refusalReason' && <p id="refusalReason-error" role="alert">{copy.invalidRefusalReason}</p>}
          </>
        )}
        <label>
          {label}
          <textarea
            name="reason"
            rows={3}
            required={type === 'refuse'}
            maxLength={1000}
            disabled={write.isPending}
            aria-invalid={isInvalid}
            aria-describedby={isInvalid ? errorId : undefined}
          />
        </label>
        {isInvalid && <p id={errorId} role="alert">{error}</p>}
        <button className="auth-button" type="submit" disabled={write.isPending}>{copy[type]}</button>
      </form>
    );
  }

  return (
    <div className="staff-page">
      <title>{strings.app.title(copy.detail)}</title>
      <Link to="/driver-verifications">{copy.back}</Link>
      <h1 ref={heading} tabIndex={-1}>{copy.detail}</h1>
      <p className="staff-status" role="status">
        {detail.isPending ? copy.loadingDetail : write.data && copy.success[write.variables.decision.type]}
      </p>
      {write.isError && <p role="alert">{decisionError(write.error)}</p>}
      {detail.isError && (
        <>
          <p role="alert">{loadError(detail.error)}</p>
          <button
            className="auth-button"
            type="button"
            disabled={detail.isFetching}
            onClick={() => {
              heading.current?.focus();
              void detail.refetch();
            }}
          >
            {copy.retry}
          </button>
        </>
      )}
      {attempt && (
        <>
          <dl>
            <dt>{copy.status}</dt>
            <dd>{copy.statuses[attempt.status]}</dd>
            <dt>{copy.driverId}</dt>
            <dd>{canOpenDriver ? <Link to={`/drivers/${attempt.driverId}`}>{attempt.driverId}</Link> : attempt.driverId}</dd>
            <dt>{copy.driverState}</dt>
            <dd>{copy.driverStates[attempt.driver.verification]}</dd>
            <dt>{copy.checkType}</dt>
            <dd>{copy.providers[attempt.provider]}</dd>
            <dt>{copy.started}</dt>
            <dd><Timestamp value={attempt.createdAt} /></dd>
            {attempt.decidedAt && (
              <>
                <dt>{copy.decidedBy}</dt>
                <dd>{attempt.decidedBy ?? copy.none}</dd>
                <dt>{copy.decidedAt}</dt>
                <dd><Timestamp value={attempt.decidedAt} /></dd>
                {attempt.status === 'rejected' && (
                  <>
                    <dt>{copy.refusalReason}</dt>
                    <dd>{copy.refusalReasons[attempt.refusalReason ?? 'other']}</dd>
                  </>
                )}
                <dt>{copy.reason}</dt>
                <dd><bdi>{attempt.decisionReason ?? copy.none}</bdi></dd>
              </>
            )}
          </dl>
          <div className="review">
            {(status === 'submitted' || status === 'rejected') && (
              <Captures key={String(canView)} id={id} canView={canView} />
            )}
            <section>
              <h2>{copy.prompt}</h2>
              {attempt.livenessPrompt ? (
                <>
                  <dl>
                    <dt>{copy.gesture}</dt>
                    <dd>{copy.gestures[attempt.livenessPrompt.gesture]}</dd>
                    <dt>{copy.digits}</dt>
                    {/* spaced, so a screen reader reads digits and not one number */}
                    <dd className="digits">{[...attempt.livenessPrompt.digits].join(' ')}</dd>
                  </dl>
                  <ul>
                    {copy.checklist.map((line) => <li key={line}>{line}</li>)}
                  </ul>
                </>
              ) : <p>{copy.noPrompt}</p>}
            </section>
          </div>
          <h2>{copy.qr}</h2>
          {attempt.licenceQrText === null ? <p>{copy.noQr}</p> : (
            <>
              <p className="qr-badge">{copy.qrUnverified}</p>
              {/* Text only, never a link. Invisible format characters are spelled out: an override could disguise it */}
              <p className="qr-text">
                <bdi>{attempt.licenceQrText.replace(/\p{Cf}/gu, (char) => `\\u{${char.codePointAt(0)!.toString(16)}}`)}</bdi>
              </p>
            </>
          )}
          {open && (
            <>
              {form('approve', copy.note, copy.invalidNote)}
              {form('refuse', copy.refuseReason, copy.invalidReason)}
            </>
          )}
        </>
      )}
    </div>
  );
}
