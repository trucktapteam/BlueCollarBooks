// The objects a rollback of customer refunds Phase 1 INTENTIONALLY retains, as differences from the 765-entry production fingerprint.
// Every entry is listed explicitly; nothing is excluded by pattern. checkExactDifferences() requires the observed differences to equal this list exactly.
const H = 'payment_application_history';
export const RETAINED = [
  ['extra', 'table', H], ['changed', 'table', 'payment_applications'],                                   // the valid_from column
  ['extra', 'constraint', `${H}.${H}_pkey`], ['extra', 'constraint', `${H}.${H}_user_id_fkey`], ['extra', 'constraint', `${H}.${H}_end_event_check`],
  ['extra', 'index', `${H}_pkey`], ['extra', 'index', `${H}_user_payment_idx`], ['extra', 'index', `${H}_invoice_idx`],
  ['extra', 'trigger', `${H}.${H}_append_only`], ['extra', 'trigger', `${H}.${H}_no_truncate`], ['extra', 'policy', `${H}.${H}_select_own`],
  ['extra', 'function', '_tg_history_append_only()'], ['extra', 'function_privileges', '_tg_history_append_only()'],
  ['extra', 'function', '_tg_history_no_truncate()'], ['extra', 'function_privileges', '_tg_history_no_truncate()'],
  ['extra', 'relation_privileges', H], ['extra', 'sequence_privileges', `${H}_id_seq`],
].map(([status, kind, key]) => ({ status, kind, key }));
