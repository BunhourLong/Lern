import { adminRideDisputeSchema } from '@lern/contracts';
import { Timestamp } from '../accounts/sections';
import { RideCasePage } from '../ride-cases/RideCasePage';
import { strings } from '../strings/strings';

const copy = strings['ride-disputes'];

export function RideDisputePage() {
  return (
    <RideCasePage
      area="ride-disputes"
      param="disputeId"
      schema={adminRideDisputeSchema}
      rows={(dispute) => (
        <>
          <dt>{copy.columns.dispute}</dt>
          <dd>{dispute.id}</dd>
          <dt>{copy.columns.description}</dt>
          <dd><bdi className="note-body">{dispute.description}</bdi></dd>
          <dt>{copy.openedBy}</dt>
          <dd><bdi>{dispute.openedByName ?? copy.notStaff}</bdi></dd>
          <dt>{copy.columns.openedAt}</dt>
          <dd><Timestamp value={dispute.createdAt} /></dd>
        </>
      )}
    />
  );
}
