import { KycProvider } from './kyc.provider';

// Local development and the simulator only: approves every driver on start, with no capture. parseEnv refuses it in
// production; the constructor refuses it again in case a deploy sets NODE_ENV some other way.
export class DevKycProvider extends KycProvider {
  constructor() {
    super();
    if (process.env.NODE_ENV === 'production') throw new Error('DevKycProvider must not run in production');
  }

  start(): { provider: 'dev'; livenessPrompt: null; status: 'approved' } {
    return { provider: 'dev', livenessPrompt: null, status: 'approved' };
  }
}
