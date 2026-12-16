import { requireLocalProvider } from '../shared/config/env';
import { KycProvider } from './kyc.provider';

// Local development and the simulator only: approves every driver on start, with no capture.
export class DevKycProvider extends KycProvider {
  constructor() {
    super();
    requireLocalProvider();
  }

  start(): { provider: 'dev'; livenessPrompt: null; status: 'approved' } {
    return { provider: 'dev', livenessPrompt: null, status: 'approved' };
  }
}
