import { adminRideDetailSchema } from '@lern/contracts';
import { useState, type SubmitEvent } from 'react';
import { useNavigate } from 'react-router';
import { strings } from '../strings/strings';

// The caller keys it by area: two routes at one depth would otherwise share the typed text and the error
export function OpenByIdPage({ area, label }: { area: 'drivers' | 'rides'; label: string }) {
  const navigate = useNavigate();
  const [invalid, setInvalid] = useState(false);
  const copy = strings[area];

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const field = event.currentTarget.elements.namedItem('id') as HTMLInputElement;
    // Driver and ride IDs are both UUIDs
    const parsed = adminRideDetailSchema.shape.id.safeParse(field.value.trim());
    setInvalid(!parsed.success);
    if (parsed.success) void navigate(`/${area}/${parsed.data.toLowerCase()}`);
    else field.focus();
  }

  return (
    <div className="staff-page">
      <title>{strings.app.title(copy.title)}</title>
      <h1 tabIndex={-1}>{copy.title}</h1>
      <form className="auth-form staff-form" noValidate onSubmit={submit}>
        <label>
          {label}
          <input name="id" aria-invalid={invalid} aria-describedby={invalid ? 'open-id-error' : undefined} />
        </label>
        {invalid && <p id="open-id-error" role="alert">{copy.invalidId}</p>}
        <button className="auth-button" type="submit">{copy.open}</button>
      </form>
    </div>
  );
}
