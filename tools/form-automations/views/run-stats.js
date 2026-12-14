// What an automation's runs came to, for the Automations list (pure, no DOM).

/**
 * Finished runs by outcome (approved, rejected), then the runs that wait, run or failed. The
 * success rate is about runs, not outcomes: a rejected claim is a run that succeeded.
 * @param {Object} stats - the gateway's run stats for one automation
 * @returns {{text: string, rate: number|null}|null} null when it has no real runs yet
 */
export function describeRuns(stats = {}) {
  const count = (key) => Number(stats[key]) || 0;
  if (!count('total')) return null;
  // gateways without outcomes: the final statuses
  const outcomes = stats.outcomes || { completed: count('done'), rejected: count('rejected') };
  const finished = stats.finished ?? count('done') + count('rejected');
  const parts = finished ? [`${finished} finished`] : [];
  Object.entries(outcomes)
    .filter(([, n]) => n > 0)
    .sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
    .forEach(([outcome, n]) => parts.push(`${n} ${outcome.replace(/_/g, ' ')}`));
  ['waiting', 'running', 'failed'].forEach((key) => {
    if (count(key)) parts.push(`${count(key)} ${key}`);
  });
  const ended = finished + count('failed');
  return { text: parts.join(' · '), rate: ended ? Math.round((finished / ended) * 100) : null };
}

export const RATE_HINT = 'Runs that finished without an error, whatever the outcome: a rejected claim is a run that succeeded';
