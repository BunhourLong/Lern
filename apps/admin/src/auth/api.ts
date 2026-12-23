import {
  IDEMPOTENCY_KEY_HEADER,
  staffLoginResponseSchema,
  staffMeResponseSchema,
  type StaffLogin,
  type StaffMeResponse,
  type StaffMfaCallback,
} from '@lern/contracts';
import type { QueryClient } from '@tanstack/react-query';

export const meKey = ['me'] as const;
const mePath = '/admin/auth/me';
const mfaCallbackPath = '/admin/auth/mfa/callback';

function dropSessionQueries(client: QueryClient) {
  client.removeQueries({ predicate: ({ queryKey }) => queryKey[0] !== meKey[0] });
}

export class ApiError extends Error {
  constructor(readonly status: number, readonly code?: string) {
    super(`Admin API returned HTTP ${status}`);
  }
}

export class InvalidResponseError extends Error {}

export function json<T>(schema: { parse(value: unknown): T }) {
  return async (response: Response): Promise<T> => {
    try {
      return schema.parse(await response.json());
    } catch {
      throw new InvalidResponseError();
    }
  };
}

export function noContent(response: Response) {
  if (response.status !== 204) throw new InvalidResponseError();
}

export async function request<T>(
  client: QueryClient,
  path: string,
  read: (response: Response) => T | Promise<T>,
  { method = 'GET', body, idempotencyKey }: {
    method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
    body?: object;
    idempotencyKey?: string;
  } = {},
): Promise<T> {
  const headers = new Headers();
  if (body) headers.set('Content-Type', 'application/json');
  if (method !== 'GET') {
    const token = client.getQueryData<StaffMeResponse | null>(meKey)?.csrfToken;
    if (idempotencyKey && !token) throw new Error('Missing CSRF token for an idempotent write');
    if (token) headers.set('X-CSRF-Token', token);
  }
  if (idempotencyKey) headers.set(IDEMPOTENCY_KEY_HEADER, idempotencyKey);

  const response = await fetch(path, {
    method,
    headers,
    credentials: 'same-origin',
    body: body && JSON.stringify(body),
  });

  // A rejected Duo exchange is independent of any signed-in session.
  if (response.status === 401 && path !== mePath && path !== mfaCallbackPath) {
    // An older session check must not restore the invalidated session.
    await client.cancelQueries({ queryKey: meKey });
    dropSessionQueries(client);
    client.setQueryData(meKey, null);
  }
  if (!response.ok) {
    const error = await response.json().catch(() => null) as { code?: unknown } | null;
    throw new ApiError(response.status, typeof error?.code === 'string' ? error.code : undefined);
  }
  return read(response);
}

export async function getSession(client: QueryClient) {
  try {
    const session = await request(client, mePath, json(staffMeResponseSchema));
    const cached = client.getQueryData<StaffMeResponse | null>(meKey);
    if (cached && cached.staff.id !== session.staff.id) dropSessionQueries(client);
    return session;
  } catch (error) {
    // Let the query itself cache the signed-out value when it checks the session.
    if (error instanceof ApiError && error.status === 401) {
      dropSessionQueries(client);
      return null;
    }
    throw error;
  }
}

export async function setSession(client: QueryClient, session: StaffMeResponse) {
  await client.cancelQueries({ queryKey: meKey });
  dropSessionQueries(client);
  client.setQueryData(meKey, session);
}

export function login(client: QueryClient, body: StaffLogin) {
  return request(client, '/admin/auth/login', json(staffLoginResponseSchema), { method: 'POST', body });
}

export function exchangeMfa(client: QueryClient, body: StaffMfaCallback) {
  return request(client, mfaCallbackPath, json(staffMeResponseSchema), { method: 'POST', body });
}

export function logout(client: QueryClient) {
  return request(client, '/admin/auth/logout', noContent, { method: 'POST' });
}
