/*
 * Workflow submit action: hands a submission to an external workflow through the
 * workflow gateway (Forms Submission Service), tracks its status and supports
 * human-in-the-loop "resume" forms opened with `?resume=<token>`.
 *
 * Loaded on demand by form.js only for forms whose submit action is `workflow`.
 */
import { getMetadata } from '../../scripts/aem.js';
import { getWorkflowGatewayUrl, WORKFLOW_ACTION_TYPE, WORKFLOW_GATEWAY_URL } from './constant.js';

export const DEFAULT_STATUS_LABELS = {
  received: 'Received',
  processing: 'Processing',
  review: 'In review',
  completed: 'Completed',
  rejected: 'Rejected',
};

const STEPS = ['received', 'processing', 'review', 'completed'];

const STEP_BY_STATUS = {
  QUEUED: 0,
  DELIVERED: 0,
  PROCESSING: 1,
  AWAITING_INPUT: 2,
  IN_REVIEW: 2,
  COMPLETED: 3,
  REJECTED: 3,
};

const FAILURE_STATUSES = ['FAILED', 'DELIVERY_FAILED'];
const TERMINAL_STATUSES = ['COMPLETED', 'REJECTED', ...FAILURE_STATUSES];
const REVIEW_STATUSES = ['IN_REVIEW', 'AWAITING_INPUT'];

const STATE_TEXT = {
  done: 'done',
  current: 'in progress',
  pending: 'not started',
  skipped: 'skipped',
  failed: 'failed',
  rejected: '',
};

const RESUME_ERRORS = {
  404: 'This link is not valid.',
  410: 'This link has expired or has already been used.',
  missing: 'This form can only be opened from a review link.',
  default: 'This form could not be loaded. Please try again later.',
};

const workflowForms = new WeakMap();

const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

/**
 * Local development: `?gateway=http://localhost:8787/adobe/forms/af/` on the page. Only
 * loopback URLs are accepted, so a shared link can't send submissions to another server.
 */
function gatewayFromQuery() {
  try {
    const value = new URLSearchParams(window.location.search).get('gateway');
    const url = value ? new URL(value) : null;
    return url && ['http:', 'https:'].includes(url.protocol) && LOOPBACK_HOSTS.includes(url.hostname) ? url.href : '';
  } catch (e) {
    return '';
  }
}

export function getGatewayUrl() {
  const url = getWorkflowGatewayUrl() || gatewayFromQuery() || getMetadata('workflow-gateway') || WORKFLOW_GATEWAY_URL;
  return url.endsWith('/') ? url : `${url}/`;
}

export function getWorkflowConfig(formDef) {
  return formDef?.properties?.['fd:submit']?.workflow || {};
}

async function fetchResume(url) {
  try {
    const response = await fetch(url, { headers: { Accept: 'application/json' } });
    if (!response.ok) {
      return { error: RESUME_ERRORS[response.status] || RESUME_ERRORS.default };
    }
    return { resume: await response.json() };
  } catch (e) {
    return { error: RESUME_ERRORS.default };
  }
}

/**
 * Points the form's action at the workflow gateway. With `?resume=<token>` the form is
 * prefilled from the gateway and submitted as a resumed submission. Forms configured with
 * `resumeOnly` (e.g. review forms) can't be used without a token.
 * Must run before the form model is created so that prefill data is imported.
 * @param {Object} formDef - Form definition (mutated: `action`, and `data` in resume mode)
 * @param {Object} options
 * @param {string} options.formPath - Path identifying the form (same as other submission actions)
 * @param {string} [options.search] - Page query string
 * @returns {Promise<{resume?: Object, error?: string}>}
 */
export async function prepareWorkflowSubmission(formDef, { formPath, search = '' } = {}) {
  const gateway = getGatewayUrl();
  const submitUrl = `${gateway}submit/${btoa(formPath)}`;
  const { automationId, resumeOnly } = getWorkflowConfig(formDef);
  const token = new URLSearchParams(search).get('resume');
  if (token) {
    const { resume, error } = await fetchResume(`${gateway}resume/${encodeURIComponent(token)}`);
    if (error) {
      return { error };
    }
    formDef.data = { ...formDef.data, ...resume?.data };
    formDef.action = `${submitUrl}?resume=${encodeURIComponent(token)}`;
    return { resume };
  }
  if (resumeOnly) {
    return { error: RESUME_ERRORS.missing };
  }
  formDef.action = automationId ? `${submitUrl}?automationId=${encodeURIComponent(automationId)}` : submitUrl;
  return {};
}

export function registerWorkflowForm(form, formDef) {
  form.dataset.submitType = WORKFLOW_ACTION_TYPE;
  const { statusLabels } = getWorkflowConfig(formDef);
  workflowForms.set(form, { labels: { ...DEFAULT_STATUS_LABELS, ...statusLabels } });
}

/**
 * Placeholder rendered instead of a resume form whose link can't be used.
 * @param {string} message
 * @returns {HTMLFormElement}
 */
export function createUnavailableForm(message) {
  const form = document.createElement('form');
  form.dataset.submitType = WORKFLOW_ACTION_TYPE;
  form.dataset.workflowState = 'unavailable';
  const error = document.createElement('div');
  error.className = 'form-message error-message';
  error.textContent = message;
  form.append(error);
  return form;
}

function getStepStates(status, seen) {
  let current = STEP_BY_STATUS[status] ?? 0;
  if (FAILURE_STATUSES.includes(status)) {
    const reached = [...seen].map((s) => STEP_BY_STATUS[s] ?? 0);
    current = Math.max(1, ...reached);
  }
  const reviewed = REVIEW_STATUSES.some((s) => seen.has(s));
  return STEPS.map((step, index) => {
    if (index < current) {
      return step === 'review' && !reviewed ? 'skipped' : 'done';
    }
    if (index > current) return 'pending';
    if (status === 'COMPLETED') return 'done';
    if (status === 'REJECTED') return 'rejected';
    if (FAILURE_STATUSES.includes(status)) return 'failed';
    return 'current';
  });
}

function createStep(step, label) {
  const item = document.createElement('li');
  item.className = 'workflow-status-step';
  item.dataset.step = step;
  item.dataset.state = 'pending';
  const text = document.createElement('span');
  text.className = 'workflow-status-label';
  text.textContent = label;
  const state = document.createElement('span');
  state.className = 'workflow-status-sr';
  item.append(text, state);
  return item;
}

/**
 * Creates a status tracker that polls `statusUrl` until the submission reaches a
 * terminal status or the tracker is removed from the page.
 * @param {Object} options
 * @param {string} options.statusUrl - Gateway status URL returned on submit
 * @param {string} [options.reference] - Reference shown to the user (submission id)
 * @param {Object} [options.labels] - Step labels, see DEFAULT_STATUS_LABELS
 * @param {number} [options.pollInterval] - Poll interval in ms
 * @param {number} [options.maxPollInterval] - Upper bound for back-off after errors, in ms
 * @returns {HTMLElement}
 */
export function createStatusTracker({
  statusUrl,
  reference,
  labels = DEFAULT_STATUS_LABELS,
  pollInterval = 3000,
  maxPollInterval = 30000,
}) {
  const tracker = document.createElement('div');
  tracker.className = 'workflow-status';
  const steps = document.createElement('ol');
  steps.className = 'workflow-status-steps';
  steps.append(...STEPS.map((step) => createStep(step, labels[step])));
  const message = document.createElement('p');
  message.className = 'workflow-status-message';
  message.setAttribute('role', 'status');
  tracker.append(steps, message);
  if (reference) {
    const ref = document.createElement('p');
    ref.className = 'workflow-status-reference';
    ref.textContent = `Reference: ${reference}`;
    tracker.append(ref);
  }

  const seen = new Set();
  const update = ({ status, publicMessage, history = [] }) => {
    if (!status) return;
    seen.add(status);
    history.forEach((entry) => seen.add(entry?.status));
    const states = getStepStates(status, seen);
    tracker.dataset.status = status;
    [...steps.children].forEach((item, index) => {
      const state = states[index];
      item.dataset.state = state;
      item.querySelector('.workflow-status-sr').textContent = STATE_TEXT[state] ? ` (${STATE_TEXT[state]})` : '';
      if (state === 'current') {
        item.setAttribute('aria-current', 'step');
      } else {
        item.removeAttribute('aria-current');
      }
    });
    steps.lastElementChild.querySelector('.workflow-status-label').textContent = status === 'REJECTED'
      ? labels.rejected : labels.completed;
    message.textContent = publicMessage || '';
  };

  let delay = pollInterval;
  const poll = async () => {
    try {
      const response = await fetch(statusUrl, { headers: { Accept: 'application/json' }, cache: 'no-store' });
      if (!response.ok) throw new Error(`status ${response.status}`);
      const state = await response.json();
      if (!tracker.isConnected) return;
      update(state);
      if (TERMINAL_STATUSES.includes(state.status)) return;
      delay = pollInterval;
    } catch (e) {
      if (!tracker.isConnected) return;
      delay = Math.min(delay * 2, maxPollInterval);
    }
    setTimeout(poll, delay);
  };
  poll();
  return tracker;
}

/**
 * Replaces the submitted form with a status tracker placed after the thank-you message.
 * @param {HTMLFormElement} form
 * @param {{statusUrl: string, submissionId: string, resumeOf?: string}} body - Submit response
 * @param {HTMLElement} anchor - Element after which the tracker is inserted
 */
export function showWorkflowStatus(form, body, anchor) {
  const { labels } = workflowForms.get(form) || { labels: DEFAULT_STATUS_LABELS };
  form.parentNode?.querySelector('.workflow-status')?.remove();
  const tracker = createStatusTracker({
    statusUrl: body.statusUrl,
    reference: body.resumeOf || body.submissionId,
    labels,
  });
  anchor.after(tracker);
  form.dataset.workflowState = 'submitted';
  return tracker;
}
