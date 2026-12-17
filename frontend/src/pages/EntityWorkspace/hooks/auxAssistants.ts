// OD-39 D1: AUX surfaces only for these assistant ids. Filters key on the
// assistant id, never the skill directory name — the songwriter skills live
// under `songwriting/` while the assistant id is `songwriter`.
export const AUX_ASSISTANT_IDS = ['career', 'songwriter'] as const;
