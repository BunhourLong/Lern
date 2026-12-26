import { adminRideDisputeSchema } from '@lern/contracts';
import type { ReactNode } from 'react';
import { Link, useLocation, useParams } from 'react-router';
import { AccountPage } from '../accounts/AccountPage';
import { NotFoundPage } from '../layout/NotFoundPage';
import { strings } from '../strings/strings';
import type { CaseArea, RideCase } from './api';
import { Resolution } from './Resolution';

const shared = strings['ride-flags'];
const flagIdPattern = /^[1-9]\d{0,18}$/;

function parseId(area: CaseArea, raw: string) {
  if (area === 'ride-flags') return flagIdPattern.test(raw) ? raw : undefined;
  const parsed = adminRideDisputeSchema.shape.id.safeParse(raw);
  return parsed.success ? parsed.data.toLowerCase() : undefined;
}

export function RideCasePage<T extends RideCase>({ area, param, schema, rows }: {
  area: CaseArea;
  param: 'flagId' | 'disputeId';
  schema: { parse(value: unknown): T };
  rows: (record: T) => ReactNode;
}) {
  const params = useParams();
  const location = useLocation();
  const id = parseId(area, params[param] ?? '');
  if (id === undefined) return <NotFoundPage />;
  const state = location.state as { back?: unknown } | null;
  const back = typeof state?.back === 'string' ? state.back : undefined;
  return <Case key={id} area={area} caseId={id} schema={schema} back={back} rows={rows} />;
}

function Case<T extends RideCase>({ area, caseId, schema, back, rows }: {
  area: CaseArea;
  caseId: string;
  schema: { parse(value: unknown): T };
  back?: string;
  rows: (record: T) => ReactNode;
}) {
  const copy = strings[area];
  return (
    <AccountPage area={area} userId={caseId} name={copy.detailName} schema={schema} back={back}>
      {(record, { stale }) => (
        <>
          <dl>
            {rows(record)}
            <dt>{shared.columns.ride}</dt>
            <dd><Link to={`/rides/${record.rideId}`}>{record.rideId}</Link></dd>
            <dt>{shared.rideStatusNow}</dt>
            <dd>{strings.drivers.rideStatuses[record.rideStatus]}</dd>
          </dl>
          <Resolution area={area} record={record} stale={stale} schema={schema} />
        </>
      )}
    </AccountPage>
  );
}
