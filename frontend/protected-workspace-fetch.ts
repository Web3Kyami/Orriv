/** Route protected-session expiry through the session owner without logging out a newer session. */
export function createProtectedWorkspaceFetch<Scope>(
  fetcher: typeof fetch,
  currentScope: () => Scope | null,
  onUnauthorized: (scope: Scope) => void,
) {
  return async (input: string, init?: RequestInit): Promise<Response> => {
    if (!input.startsWith('/workspace/')) throw new TypeError('Expected a workspace endpoint');
    const scope = currentScope();
    const response = await fetcher(input, init);
    if (response.status === 401 && scope !== null && currentScope() === scope) onUnauthorized(scope);
    return response;
  };
}
