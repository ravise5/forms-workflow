export const fileAttachmentText = 'Attach';
export const dragDropText = 'Drag and Drop To Upload';

export const DEFAULT_THANK_YOU_MESSAGE = 'Thank you for your submission.';

// Logging Configuration
// Control logging via URL parameter: ?log=<level>
// Valid levels: debug, info, error, off, warn → returns that level
// Invalid/empty values (including 'on') → returns 'warn' (fallback)
// AEM preview/live URLs (*.page, *.live) or localhost → returns 'warn'
const VALID_LOG_LEVELS = ['error', 'debug', 'warn', 'info', 'off'];

export const getLogLevelFromURL = (urlString = null) => {
  // Semantic constants for log level defaults
  const DEFAULT_LOG_LEVEL = 'off'; // Used when no logging is explicitly requested
  const FALLBACK_LOG_LEVEL = 'warn'; // Used for invalid/empty values or AEM preview

  try {
    // Extract URL object from either parameter or current context
    let url;
    if (urlString) {
      // Explicit URL string provided (for workers - they need page URL passed from main thread)
      url = new URL(urlString);
    } else if (typeof window !== 'undefined' && window.location) {
      // Main thread context - use page URL
      url = new URL(window.location.href);
    } else {
      return DEFAULT_LOG_LEVEL; // No URL available
    }

    const { searchParams, hostname } = url;

    // Check if logging should be enabled (explicit param or AEM preview)
    const logParam = searchParams.get('log');
    if (logParam !== null || hostname.match(/\.(page|live)$|^localhost$/)) {
      // Return valid log level or fallback to warn for invalid/empty values
      if (VALID_LOG_LEVELS.includes(logParam)) return logParam;
      return FALLBACK_LOG_LEVEL;
    }

    // Default - no logging
    return DEFAULT_LOG_LEVEL;
  } catch (error) {
    // Fallback to default if URL parsing fails
    return DEFAULT_LOG_LEVEL;
  }
};
// Logging Configuration
// To set log level, modify this constant:
// Available options: 'off', 'debug', 'info', 'warn', 'error'
export const LOG_LEVEL = getLogLevelFromURL();

export const defaultErrorMessages = {
  accept: 'The specified file type not supported.',
  maxFileSize: 'File too large. Reduce size and try again.',
  maxItems: 'Specify a number of items equal to or less than $0.',
  minItems: 'Specify a number of items equal to or greater than $0.',
  pattern: 'Specify the value in allowed format : $0.',
  minLength: 'Please lengthen this text to $0 characters or more.',
  maxLength: 'Please shorten this text to $0 characters or less.',
  maximum: 'Value must be less than or equal to $0.',
  minimum: 'Value must be greater than or equal to $0.',
  required: 'Please fill in this field.',
};

let submitBaseUrl = '';

export const SUBMISSION_SERVICE = 'https://forms.adobe.com/adobe/forms/af/submit/';

// Submit action types routed to the submission service.
export const SUPPORTED_SUBMISSION_ACTION_TYPES = ['spreadsheet', 'aep'];

export function setSubmitBaseUrl(url) {
  submitBaseUrl = url;
}

export function getSubmitBaseUrl() {
  return submitBaseUrl;
}

// Submit action type that hands the submission to an external workflow (blocks/form/workflow.js).
export const WORKFLOW_ACTION_TYPE = 'workflow';

// Workflow gateway (Forms Submission Service). Paths such as `submit/{form}`,
// `submissions/{id}/status` and `resume/{token}` are resolved against this base.
export const WORKFLOW_GATEWAY_URL = 'https://forms.adobe.com/adobe/forms/af/';

// The workflow API behind the Forms edge: status and review-link prefill of workflow forms that
// submit like any Forms Submission Service form (the default).
export const WORKFLOW_API_URL = 'https://forms.adobe.com/adobe/forms/af/workflow/';

// Until the Forms Submission Service routes `workflow` submissions, this branch's workflow forms
// and the Form Automations app use the project's own deployment (Forms dev account): the
// forms-workflow-collector and forms-workflow-api Function URLs. Empty: the forms.adobe.com
// defaults above.
export const WORKFLOW_CLOUD = {
  collector: 'https://7gmutomfgc767s2ys2v4nf445q0bcoog.lambda-url.ap-south-1.on.aws/adobe/forms/af/',
  api: 'https://q3xhmo63bhbqk4jurr6gdgrmbu0ndqid.lambda-url.ap-south-1.on.aws/adobe/forms/af/',
};

let workflowGatewayUrl = '';

/**
 * Overrides the workflow gateway base URL, e.g. to point at a local stand-in gateway.
 * Takes precedence over the `workflow-gateway` page metadata.
 * @param {string} url - Base URL ending in `/adobe/forms/af/`
 */
export function setWorkflowGatewayUrl(url) {
  workflowGatewayUrl = url;
}

export function getWorkflowGatewayUrl() {
  return workflowGatewayUrl;
}
