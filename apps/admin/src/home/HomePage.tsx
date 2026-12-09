import { strings } from '../strings/strings';

export function HomePage() {
  return (
    <>
      <title>{strings.app.title(strings.home.title)}</title>
      <h1>{strings.home.title}</h1>
    </>
  );
}
