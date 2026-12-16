import type { StaffRoleDetail } from '@lern/contracts';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { strings } from '../strings/strings';
import { roleError, rolesListKey, writeRole, type RoleWrite } from './api';

function roleInputError(issue: { path: readonly PropertyKey[]; message: string }) {
  const copy = strings.roles.validation;
  switch (issue.path[0]) {
    case 'slug': return copy.slug;
    case 'name': return copy.name;
    case 'description': return copy.description;
    case 'reason': return copy.reason;
    case 'assignableByRoleIds': return copy.assigners;
    case 'permissions': return copy.permissions;
    default: return issue.path.length === 0 ? copy.unchanged : issue.message;
  }
}

export function useRoleWrite(queryKey: readonly string[]) {
  const client = useQueryClient();
  const inFlight = useRef(false);
  const [inputError, setInputError] = useState<{ method: RoleWrite['method']; message: string }>();
  const source = { queryKey, exact: true };
  const write = useMutation({
    mutationFn: ({ action, key }: { action: RoleWrite; key: string }) => writeRole(client, action, key),
    networkMode: 'always',
    onMutate: () => client.getQueryCache().find(source),
    onSettled: async (detail, error, { action }, previousQuery) => {
      try {
        // Session changes remove the originating query. Leave the new session's cache alone.
        const cache = client.getQueryCache();
        if (!previousQuery || cache.find(source) !== previousQuery) return;
        const listQuery = cache.find({ queryKey: rolesListKey, exact: true });
        const list = { queryKey: rolesListKey, predicate: (query: unknown) => query === listQuery };
        // Invalidation alone can reuse an initial fetch that started before the write.
        await Promise.all([
          client.cancelQueries(list),
          action.method !== 'POST' && !error ? client.cancelQueries(source) : undefined,
        ]);
        if (cache.find(source) !== previousQuery) return;

        if (action.method === 'PATCH' && detail) client.setQueryData(queryKey, detail);
        if (action.method === 'DELETE' && !error) cache.remove(previousQuery);
        if (action.method !== 'POST' && error) void client.invalidateQueries(source);
        void client.invalidateQueries({ ...list, refetchType: 'all' });
      } finally {
        inFlight.current = false;
      }
    },
  });

  const deleted = write.isSuccess && write.variables.action.method === 'DELETE';
  const isPending = write.isPending || deleted;

  function reject(method: RoleWrite['method'], issue: Parameters<typeof roleInputError>[0]) {
    if (inFlight.current || isPending) return;
    write.reset();
    setInputError({ method, message: roleInputError(issue) });
  }

  function submit(action: RoleWrite, onSuccess?: (detail: StaffRoleDetail | null) => void) {
    if (inFlight.current || isPending) return;
    const key = crypto.randomUUID();
    inFlight.current = true;
    setInputError(undefined);
    write.mutate({ action, key }, { onSuccess });
  }

  return {
    error: inputError ?? (write.isError ? {
      method: write.variables.action.method,
      message: roleError(write.error, write.variables.action.method),
    } : undefined),
    isPending,
    deleting: isPending && write.variables?.action.method === 'DELETE',
    savedRole: write.isSuccess && write.variables.action.method === 'PATCH' ? write.data : null,
    submit,
    reject,
  };
}
