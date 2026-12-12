import { requireLocalProvider } from '../shared/config/env';
import { StaffMfaProvider } from './staff-mfa.provider';

// Local development only: approves every login without a second factor.
export class DevStaffMfaProvider extends StaffMfaProvider {
  constructor() {
    super();
    requireLocalProvider();
  }

  begin(): Promise<{ status: 'approved' }> {
    return Promise.resolve({ status: 'approved' });
  }

  complete(): Promise<boolean> {
    return Promise.resolve(false);
  }
}
