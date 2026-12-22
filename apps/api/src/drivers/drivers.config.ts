import type { Config } from '../shared/config/env';

export const DRIVERS_CONFIG = Symbol('DRIVERS_CONFIG');
export type DriversConfig = Pick<
  Config,
  | 'DRIVER_DEBT_LIMIT_MINOR'
  | 'KYC_PROVIDER'
  | 'MEDIA_STORE_PROVIDER'
  | 'MEDIA_LOCAL_DIR'
  | 'S3_ENDPOINT'
  | 'S3_REGION'
  | 'S3_BUCKET'
  | 'S3_ACCESS_KEY_ID'
  | 'S3_SECRET_ACCESS_KEY'
  | 'S3_FORCE_PATH_STYLE'
>;
