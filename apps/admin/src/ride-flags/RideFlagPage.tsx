import { adminRideFlagSchema } from '@lern/contracts';
import { Timestamp } from '../accounts/sections';
import { RideCasePage } from '../ride-cases/RideCasePage';
import { strings } from '../strings/strings';

const copy = strings['ride-flags'];

export function RideFlagPage() {
  return (
    <RideCasePage
      area="ride-flags"
      param="flagId"
      schema={adminRideFlagSchema}
      rows={(flag) => (
        <>
          <dt>{copy.columns.flag}</dt>
          <dd>{flag.id}</dd>
          <dt>{copy.columns.why}</dt>
          <dd>{copy.reasons[flag.reason]}</dd>
          <dt>{copy.columns.raisedAt}</dt>
          <dd><Timestamp value={flag.createdAt} /></dd>
        </>
      )}
    />
  );
}
