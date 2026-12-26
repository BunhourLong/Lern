import { adminRideDisputesPageSchema } from '@lern/contracts';
import { RideCasesPage } from '../ride-cases/RideCasesPage';
import { strings } from '../strings/strings';

const copy = strings['ride-disputes'];

export function RideDisputesPage() {
  return (
    <RideCasesPage
      area="ride-disputes"
      schema={adminRideDisputesPageSchema}
      listName={copy.disputesName}
      columns={[copy.columns.dispute, copy.columns.description, copy.columns.openedAt]}
      rowLink={copy.disputeLabel}
      secondCell={(dispute) => <bdi className="note-body clamp">{dispute.description}</bdi>}
    />
  );
}
