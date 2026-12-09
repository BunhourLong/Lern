import { Link } from 'react-router';
import { strings } from '../strings/strings';

export function ForbiddenPage() {
  const { title, message, home } = strings.forbidden;
  return (
    <>
      <title>{strings.app.title(title)}</title>
      <h1>{title}</h1>
      <p>{message}</p>
      <Link to="/">{home}</Link>
    </>
  );
}
