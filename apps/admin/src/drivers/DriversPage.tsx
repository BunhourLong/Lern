import { adminDriverDetailSchema } from '@lern/contracts';
import { useState, type SubmitEvent } from 'react';
import { useNavigate } from 'react-router';
import { strings } from '../strings/strings';

const copy = strings.drivers;

export function DriversPage() {
  const navigate = useNavigate();
  const [invalid, setInvalid] = useState(false);

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const field = event.currentTarget.elements.namedItem('userId') as HTMLInputElement;
    const parsed = adminDriverDetailSchema.shape.userId.safeParse(field.value.trim());
    setInvalid(!parsed.success);
    if (parsed.success) void navigate(`/drivers/${parsed.data.toLowerCase()}`);
    else field.focus();
  }

  return (
    <div className="staff-page">
      <title>{strings.app.title(copy.title)}</title>
      <h1 tabIndex={-1}>{copy.title}</h1>
      <form className="auth-form staff-form" noValidate onSubmit={submit}>
        <label>
          {copy.driverId}
          <input name="userId" aria-invalid={invalid} aria-describedby={invalid ? 'driver-id-error' : undefined} />
        </label>
        {invalid && <p id="driver-id-error" role="alert">{copy.invalidId}</p>}
        <button className="auth-button" type="submit">{copy.open}</button>
      </form>
    </div>
  );
}
