import {
  adminDriverVerificationDetailSchema,
  adminDriverVerificationListPageSchema,
  adminVerificationMediaViewSchema,
  type ApproveDriverVerification,
  type RefuseDriverVerification,
  type VerificationMediaSlot,
} from '@lern/contracts';
import type { QueryClient } from '@tanstack/react-query';
import { ApiError, json, request } from '../auth/api';
import { strings } from '../strings/strings';

const basePath = '/admin/driver-verifications';
export const verificationQueueKey = ['driver-verifications', 'list'] as const;
export const verificationDetailKey = (id: string) => ['driver-verifications', 'detail', id] as const;
export const verificationMediaKey = (id: string, slot: VerificationMediaSlot) => ['driver-verifications', 'media', id, slot] as const;

export function listVerifications(client: QueryClient, cursor: string | null) {
  const query = cursor === null ? '' : `?${new URLSearchParams({ cursor })}`;
  return request(client, basePath + query, json(adminDriverVerificationListPageSchema));
}

export function getVerification(client: QueryClient, id: string) {
  return request(client, `${basePath}/${id}`, json(adminDriverVerificationDetailSchema));
}

export type Decision =
  | { type: 'approve'; body: ApproveDriverVerification }
  | { type: 'refuse'; body: RefuseDriverVerification };

export function decideVerification(client: QueryClient, id: string, { type, body }: Decision, idempotencyKey: string) {
  return request(client, `${basePath}/${id}/${type}`, json(adminDriverVerificationDetailSchema), { method: 'POST', body, idempotencyKey });
}

// Each call is a new grant and a new audit line, so each gets its own key
export function viewCapture(client: QueryClient, id: string, slot: VerificationMediaSlot) {
  return request(client, `${basePath}/${id}/media/${slot}/view`, json(adminVerificationMediaViewSchema), {
    method: 'POST', body: {}, idempotencyKey: crypto.randomUUID(),
  });
}

const copy = strings.driverVerifications.errors;
const statusOf = (error: unknown) => (error instanceof ApiError ? error.status : undefined);

export function loadError(error: unknown) {
  switch (statusOf(error)) {
    case 403: return copy.forbiddenView;
    case 404: return copy.notFound;
    default: return copy.generic;
  }
}

export function decisionError(error: unknown) {
  switch (statusOf(error)) {
    case 403: return copy.forbiddenDecision;
    case 404: return copy.notFound;
    case 409: return copy.conflict;
    default: return copy.generic;
  }
}

export function captureError(error: unknown) {
  switch (statusOf(error)) {
    case 403: return { message: copy.mediaForbidden, retry: false };
    case 409: return { message: copy.mediaNotSubmitted, retry: false };
    case 410: return { message: copy.mediaGone, retry: false };
    default: return { message: copy.mediaLink, retry: true };
  }
}
