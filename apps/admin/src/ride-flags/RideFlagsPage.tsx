import { adminRideFlagsPageSchema } from '@lern/contracts';
import { RideCasesPage } from '../ride-cases/RideCasesPage';
import { strings } from '../strings/strings';

const copy = strings['ride-flags'];

export function RideFlagsPage() {
  return (
    <RideCasesPage
      area="ride-flags"
      schema={adminRideFlagsPageSchema}
      listName={copy.flagsName}
      columns={[copy.columns.flag, copy.columns.why, copy.columns.raisedAt]}
      rowLink={copy.flagLabel}
      secondCell={(flag) => copy.reasons[flag.reason]}
    />
  );
}
