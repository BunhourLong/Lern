import { Link } from 'react-router';
import { strings } from '../strings/strings';

export function NotFoundPage() {
  return (
    <>
      <title>{strings.app.title(strings.notFound.title)}</title>
      <h1>{strings.notFound.title}</h1>
      <Link to="/">{strings.notFound.home}</Link>
    </>
  );
}
