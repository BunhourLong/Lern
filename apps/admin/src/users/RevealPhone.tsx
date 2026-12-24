import { revealUserPhoneSchema } from '@lern/contracts';
import { useQueryClient } from '@tanstack/react-query';
import { useId, useRef, useState, type SubmitEvent } from 'react';
import { statusOf } from '../accounts/api';
import { Step } from '../accounts/Step';
import { meKey } from '../auth/api';
import { strings } from '../strings/strings';
import { revealPhone } from './api';

const copy = strings.users.reveal;
const shared = strings.accountActions;

// The full number lives in this component's state only: unmounting is what forgets it
export function RevealPhone({ userId }: { userId: string }) {
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [phone, setPhone] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const [alert, setAlert] = useState<string>();
  const sending = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const errorId = useId();

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (sending.current) return;
    const field = event.currentTarget.elements.namedItem('reason') as HTMLTextAreaElement;
    const parsed = revealUserPhoneSchema.safeParse({ reason: field.value });
    setAlert(undefined);
    setInvalid(!parsed.success);
    if (!parsed.success) return field.focus();

    sending.current = true;
    setBusy(true);
    heading.current?.focus();
    try {
      // A new key each time: a second audit row after a lost reply is true, a replayed answer is not wanted
      const answer = await revealPhone(client, userId, parsed.data.reason, crypto.randomUUID());
      setPhone(answer.phone);
      setOpen(false);
    } catch (error) {
      const status = statusOf(error);
      setAlert(status === 403 ? shared.errors.forbidden : status === 404 ? shared.errors.notFound : copy.failed);
      if (status === 403) void client.invalidateQueries({ queryKey: meKey });
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby={titleId}>
      <h2 id={titleId} ref={heading} tabIndex={-1}>{copy.title}</h2>
      <p className="staff-status" role="status">
        {busy ? shared.working : phone && <>{copy.shown} <bdi>{phone}</bdi></>}
      </p>
      {alert && <p role="alert">{alert}</p>}
      {phone ? (
        <button
          className="auth-button"
          type="button"
          onClick={() => {
            heading.current?.focus();
            setPhone(undefined);
          }}
        >
          {copy.hide}
        </button>
      ) : (
        <button
          ref={opener}
          className="auth-button"
          type="button"
          disabled={busy}
          onClick={() => {
            setInvalid(false);
            setAlert(undefined);
            setOpen(true);
          }}
        >
          {copy.open}
        </button>
      )}
      {open && (
        <Step title={copy.question} fallback={heading}>
          <p>{copy.audited}</p>
          <form className="auth-form staff-form" noValidate onSubmit={(event) => void submit(event)}>
            <label>
              {shared.reason}
              <textarea
                name="reason"
                rows={3}
                required
                maxLength={1000}
                disabled={busy}
                aria-invalid={invalid}
                aria-describedby={invalid ? errorId : undefined}
              />
            </label>
            {invalid && <p id={errorId} role="alert">{shared.invalidReason}</p>}
            <button className="auth-button" type="submit" disabled={busy}>{copy.confirm}</button>
            <button
              className="auth-button"
              type="button"
              disabled={busy}
              onClick={() => {
                opener.current?.focus();
                setOpen(false);
              }}
            >
              {shared.cancel}
            </button>
          </form>
        </Step>
      )}
    </section>
  );
}
