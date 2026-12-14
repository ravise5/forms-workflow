/*
 * The demo forms as DA authors write them: an adaptive form definition inline in a document's
 * form block (`<pre><code>{JSON}</code></pre>`), in the shape of the AEM Forms examples in DA
 * (adaptiveform, metadata, title, action, thankYouMsg, items, properties). The submit
 * configuration is `properties["fd:submit"]`: the automation (or, for the review form, that it's
 * opened from review links) and the status tracker's step names. Same field names as
 * demo/forms/{claim,review}.json.
 */

/** The status tracker's wording: the demo story's ("Automated review", "Approved"). */
export const STATUS_LABELS = {
  claim: { processing: 'Automated review', completed: 'Approved' },
  review: { completed: 'Decision recorded' },
};

const base = (name, fieldType, extra = {}) => ({
  visible: true,
  enabled: true,
  id: name,
  name,
  fieldType,
  ...extra,
  properties: { colspan: '12', ...extra.properties },
});
const label = (value) => ({ label: { value } });
const text = (name, value, extra = {}) => base(name, 'plain-text', { value, ...extra });
const heading = (name, html) => text(name, html, { richText: true });
const input = (name, fieldType, title, extra = {}) => base(name, fieldType, { type: 'string', ...label(title), ...extra });
const readOnly = (name, fieldType, title, extra = {}) => input(name, fieldType, title, { readOnly: true, ...extra });
const submit = (title) => base('submit', 'button', { buttonType: 'submit', ...label(title), events: { click: 'submitForm()' } });

const definition = ({
  title, action, thankYouMsg, items, workflow,
}) => ({
  adaptiveform: '0.10.0',
  metadata: { grammar: 'json-formula-1.0.0', version: '1.0.0' },
  title,
  action,
  thankYouMsg,
  items,
  properties: { 'fd:submit': { actionName: 'workflow', workflow } },
});

// the photo links the workflow prefills (one URL per line) as links named after each file
export const PHOTO_LINKS_RULE = "if($form.photoLinks.$value, '<ul>' & join('', map(&('<li><a href=\"' & @ & '\" target=\"_blank\" rel=\"noopener\">' & split(split(@, '?')[0], '/')[-1] & '</a></li>'), split($form.photoLinks.$value, `\"\\n\"`))) & '</ul>', '<p>No photos were added.</p>')";

/**
 * The claim form.
 * @param {Object} [options] - {automationId}
 */
export function claimForm({ automationId = 'auto_claims_fnol' } = {}) {
  return definition({
    title: 'Report a car claim',
    action: '/forms/claim',
    thankYouMsg: 'Thanks, we\'ve received your claim. You can follow its progress here.',
    workflow: { automationId, statusLabels: STATUS_LABELS.claim },
    items: [
      heading('pageTitle', '<h1>Report a car claim</h1>'),
      text('intro', 'Tell us what happened and add photos of the damage. We\'ll assess it and keep you updated on this page.'),
      input('fullName', 'text-input', 'Full name', { required: true, autoComplete: 'name' }),
      input('email', 'email', 'Email', { required: true, autoComplete: 'email' }),
      input('policyNumber', 'text-input', 'Policy number', { required: true, placeholder: 'P-88231' }),
      input('incidentDate', 'date-input', 'Date of the incident', { required: true }),
      input('description', 'multiline-input', 'What happened?', { required: true, placeholder: 'Rear-ended at a traffic light. The rear bumper is dented and the tail light is cracked.' }),
      input('photos', 'file-input', 'Photos of the damage', { type: 'file[]', accept: ['image/*'] }),
      submit('Submit claim'),
    ],
  });
}

/** The adjuster's review form: opened from review links only, prefilled by the workflow. */
export function reviewForm() {
  return definition({
    title: 'Claim review',
    action: '/forms/review',
    thankYouMsg: 'Thanks, your decision was sent to the workflow.',
    workflow: { resumeOnly: true, statusLabels: STATUS_LABELS.review },
    items: [
      heading('pageTitle', '<h1>Claim review</h1>'),
      text('intro', 'The workflow prefilled this form with the claim and the automated findings. "Assessment made by" says whether an AI model or a rule-based estimator produced the estimate. Check them, adjust the amount if needed and record your decision.'),
      heading('claimHeading', '<h2>The claim</h2>'),
      readOnly('claimReference', 'text-input', 'Claim'),
      readOnly('claimantName', 'text-input', 'Customer'),
      readOnly('email', 'email', 'Customer email'),
      readOnly('policyNumber', 'text-input', 'Policy number'),
      readOnly('policySummary', 'text-input', 'Policy'),
      readOnly('incidentDate', 'text-input', 'Date of the incident'),
      readOnly('description', 'multiline-input', 'Customer\'s description'),
      heading('photosHeading', '<h2>Photos</h2>'),
      readOnly('photoLinks', 'multiline-input', 'Photo links', { visible: false }),
      text('photoGallery', '<p>No photos were added.</p>', { richText: true, rules: { value: PHOTO_LINKS_RULE } }),
      heading('findingsHeading', '<h2>Automated findings</h2>'),
      readOnly('assessmentSummary', 'multiline-input', 'Damage assessment'),
      readOnly('assessmentEstimate', 'number-input', 'Estimated repair cost', { type: 'number', displayFormat: 'currency/USD' }),
      readOnly('assessmentSource', 'text-input', 'Assessment made by'),
      readOnly('fraudSummary', 'multiline-input', 'Acme Fraud Check (customer agent)'),
      readOnly('reviewReasons', 'multiline-input', 'Why this claim needs a review'),
      heading('decisionHeading', '<h2>Your decision</h2>'),
      input('decision', 'radio-group', 'Decision', {
        required: true,
        enum: ['approve', 'reject', 'request_more_info'],
        enumNames: ['Approve', 'Reject', 'Ask the customer for more information'],
      }),
      input('approvedAmount', 'number-input', 'Approved repair amount', { type: 'number', displayFormat: 'currency/USD' }),
      input('adjusterNotes', 'multiline-input', 'Notes'),
      submit('Submit decision'),
    ],
  });
}

/** The DA documents: path (without .html), title, and the definition. */
export const DA_DOCUMENTS = [
  { name: 'claim', path: '/forms/claim', form: claimForm },
  { name: 'review', path: '/forms/review', form: reviewForm },
];
