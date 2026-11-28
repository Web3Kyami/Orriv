export type WorkspaceNameResult =
  | { ok: true; name: string }
  | { ok: false; reason: "required" };

/** Trims the local workspace label; it does not imply that a workspace exists. */
export function validateWorkspaceName(value: string): WorkspaceNameResult {
  const name = value.trim();
  return name ? { ok: true, name } : { ok: false, reason: "required" };
}
