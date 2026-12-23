import type {
  DriverVerificationAttempt,
  VerificationMediaSlot,
} from '@lern/contracts';
import { createStore } from 'zustand/vanilla';

// error = the server's code, else HTTP_<status>, or OFFLINE. empty + error = capture again; waiting + error = retry
export type KycSlot = {
  status: 'empty' | 'waiting' | 'uploading' | 'uploaded';
  error: string | null;
};
export type KycState = {
  attempt: DriverVerificationAttempt | null;
  slots: Record<VerificationMediaSlot, KycSlot>;
  hasLicenceQr: boolean;
};

export const emptyKyc = (): KycState => ({
  attempt: null,
  slots: {
    national_id: { status: 'empty', error: null },
    driving_licence: { status: 'empty', error: null },
    selfie_video: { status: 'empty', error: null },
  },
  hasLicenceQr: false,
});

export const createKycStore = () => createStore<KycState>()(() => emptyKyc());
