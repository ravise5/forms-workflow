// Deleting an automation (pure, no DOM): when it can't be, what the confirmation says, and
// what the toast reports afterwards.

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * Why an automation can't be deleted (shown with the disabled action), or null.
 * @param {Object} automation - {source, status}
 */
export function deleteBlocker(automation) {
  if (automation?.source === 'config') return 'Configured in config/automations.json: remove it there';
  if (automation?.status === 'active') return 'Pause it first';
  return null;
}

/**
 * The confirmation: the automation, the form it's bound to, its runs and how long their
 * history stays.
 * @param {Object} automation - {name, status, formPath, formTitle, stats: {total, tests}}
 * @param {Object} [options] - {retentionDays: from the session; null when runs don't expire}
 * @returns {{title: string, form: string, runs: string, removes: string, action: string}}
 */
export function deleteConfirmation(automation, { retentionDays = null } = {}) {
  const total = Number(automation?.stats?.total) || 0;
  const tests = Number(automation?.stats?.tests) || 0;
  const kept = retentionDays ? `until it expires (${retentionDays} days after each run)` : 'on this gateway';
  let runs = 'It has no runs.';
  if (total || tests) {
    const counted = [total ? plural(total, 'run') : null, tests ? plural(tests, 'test run') : null].filter(Boolean).join(' and ');
    runs = `Its ${counted} stay in Runs ${kept}, under its name.`;
  }
  const path = automation?.formPath || 'its form';
  return {
    title: `Delete “${automation?.name}”?`,
    form: `${automation?.formTitle ? `${automation.formTitle} (${path})` : path}: if it still submits to this automation, that's cleared; if it points at another one, it's left alone.`,
    runs,
    removes: 'The workflow, every version of it and its own secrets are deleted. This can\'t be undone.',
    action: automation?.status === 'draft' ? 'Delete draft' : 'Delete automation',
  };
}

/**
 * The toast after deleting.
 * @param {Object} deleted - The API's answer: {name}
 * @param {Object|null} unbind - {changed, note} or {error}; null when there was no form to check
 */
export function deletedMessage(deleted, unbind) {
  const name = `Deleted “${deleted.name}”.`;
  if (!unbind) return name;
  if (unbind.error) return `${name} Its form couldn't be checked: ${unbind.error}. If it still submits to this automation, clear it in DA.`;
  return `${name} ${unbind.note}`;
}
