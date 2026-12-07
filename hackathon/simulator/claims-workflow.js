/*
 * The "Report a car claim" workflow, as a real engine (Fusion scenario, n8n workflow, …) would
 * implement it:
 *   submission.created → damage assessor (AI) → policy lookup → Acme Fraud Check (MCP) → decision
 *                        → auto-approve, or ask an adjuster with a prefilled review form
 *   submission.resumed → apply the adjuster's decision to the original claim
 * Dependencies are injected so the flow can run against any gateway or agent endpoint.
 */
import { assessDamage, formatUsd, lookupPolicy } from './steps.js';

export const AUTO_APPROVE_LIMIT = 2000;

/**
 * @param {Object} deps
 * @param {Function} deps.updateSubmission - (submissionId, patch) => Promise
 * @param {Function} deps.createResumeLink - ({submissionId, formUrl, prefill}) => Promise<{url}>
 * @param {Function} deps.checkFraud - (agentTaskRequest) => Promise<agentTaskResponse>
 * @param {Function} deps.notify - ({channel, to, subject, text, link?}) => void
 * @param {string} deps.reviewFormUrl - Page hosting the adjuster review form
 * @param {Function} [deps.pause] - Delay between steps, for a watchable demo
 */
export default function createClaimsWorkflow({
  updateSubmission, createResumeLink, checkFraud, notify, reviewFormUrl, pause = async () => {},
}) {
  const cases = new Map();
  let caseCounter = 1041;

  async function onCreated(event, step) {
    const { submissionId, data, attachments = [] } = event.data;
    caseCounter += 1;
    const caseNumber = caseCounter;
    step('Form submitted', `Claim #${caseNumber} from ${data.fullName || 'customer'}`);
    await updateSubmission(submissionId, {
      status: 'PROCESSING',
      publicMessage: 'Our AI assistant is reviewing your claim and photos.',
    });

    await pause();
    const damage = assessDamage(data, attachments);
    step('Damage Assessor (AI)', damage.summary);

    await pause();
    const policy = lookupPolicy(data.policyNumber);
    step('Policy lookup', policy.found
      ? `${policy.status}, ${policy.vehicle}, ${formatUsd(policy.deductible)} deductible`
      : 'policy not found');

    await pause();
    const fraud = await checkFraud({
      task: 'check_claim_fraud',
      instructions: 'Assess fraud risk for this auto claim.',
      submission: {
        id: submissionId,
        form: event.data.form?.id,
        data: {
          policyNumber: data.policyNumber,
          incidentDate: data.incidentDate,
          amount: damage.estimate,
          description: data.description,
        },
        attachments: attachments.map(({ name, url }) => ({ name, url })),
      },
      context: { previousSteps: { damageAssessor: { estimate: damage.estimate } } },
    });
    step('Acme Fraud Check (customer agent via MCP)', `${fraud.decision} (${fraud.confidence}): ${fraud.summary}`);

    const reasons = [];
    if (policy.status !== 'active') reasons.push(`policy ${policy.status.replace('_', ' ')}`);
    if (fraud.nextAction !== 'continue') reasons.push(`fraud check ${fraud.decision.replace('_', ' ')}`);
    if (damage.estimate >= AUTO_APPROVE_LIMIT) reasons.push(`estimate ${formatUsd(damage.estimate)} is ${formatUsd(AUTO_APPROVE_LIMIT)} or more`);
    const outputs = {
      caseNumber, damage, policy, fraud,
    };
    cases.set(submissionId, { caseNumber, data, ...outputs });

    if (!reasons.length) {
      const payout = Math.max(0, damage.estimate - policy.deductible);
      step('Decision', 'auto-approved');
      await updateSubmission(submissionId, {
        status: 'COMPLETED',
        publicMessage: `Approved: we'll pay ${formatUsd(payout)} after your ${formatUsd(policy.deductible)} deductible.`,
        outputs: {
          ...outputs,
          decision: {
            outcome: 'approved', by: 'auto', approvedAmount: damage.estimate, payout,
          },
        },
      });
      notify({
        channel: 'email',
        to: data.email,
        subject: `Claim #${caseNumber} approved`,
        text: `We'll pay ${formatUsd(payout)} for your repair. Claim summary PDF attached.`,
      });
      return;
    }

    step('Decision', `needs adjuster: ${reasons.join('; ')}`);
    await updateSubmission(submissionId, {
      status: 'IN_REVIEW',
      publicMessage: 'An adjuster is reviewing your claim. We will update you here.',
      outputs: { ...outputs, reviewReasons: reasons },
    });
    const link = await createResumeLink({
      submissionId,
      formUrl: reviewFormUrl,
      prefill: {
        claimReference: `#${caseNumber} (${submissionId})`,
        claimantName: data.fullName,
        email: data.email,
        policyNumber: data.policyNumber,
        incidentDate: data.incidentDate,
        description: data.description,
        policySummary: policy.found
          ? `${policy.status}, ${policy.vehicle}, ${formatUsd(policy.deductible)} deductible`
          : 'Policy not found',
        aiSummary: damage.summary,
        aiEstimate: damage.estimate,
        fraudSummary: `${fraud.decision} (confidence ${fraud.confidence}): ${fraud.summary}`,
        reviewReasons: reasons.join('\n'),
        photoLinks: attachments.map((a) => a.url).join('\n'),
        approvedAmount: damage.estimate,
      },
    });
    step('Ask adjuster (review form)', link.url);
    notify({
      channel: 'slack',
      to: 'Ana (adjuster) in #claims-review',
      subject: `Claim #${caseNumber} needs review: ${formatUsd(damage.estimate)}, ${fraud.decision.replace('_', ' ')}`,
      text: `${damage.summary} Fraud check: ${fraud.summary}`,
      link: link.url,
    });
  }

  async function onResumed(event, step) {
    const { submissionId, data: review, correlation } = event.data;
    const claimId = correlation?.resumeOf;
    const claim = cases.get(claimId) || {
      caseNumber: '?', data: { email: review.email }, policy: lookupPolicy(review.policyNumber), damage: {},
    };
    step('Adjuster decision received', `${review.decision} for claim #${claim.caseNumber}`);
    await updateSubmission(submissionId, { status: 'COMPLETED', publicMessage: 'Decision recorded.' });

    await pause();
    const { deductible } = claim.policy;
    const notes = review.adjusterNotes || '';
    if (review.decision === 'approve') {
      const approvedAmount = Number(review.approvedAmount) || claim.damage.estimate || 0;
      const payout = Math.max(0, approvedAmount - deductible);
      await updateSubmission(claimId, {
        status: 'COMPLETED',
        publicMessage: `Approved: ${formatUsd(approvedAmount)} repair estimate. We'll pay ${formatUsd(payout)} after your ${formatUsd(deductible)} deductible.`,
        outputs: {
          decision: {
            outcome: 'approved', by: 'adjuster', approvedAmount, payout, notes,
          },
        },
      });
      step('Claim approved', `${formatUsd(approvedAmount)}, payout ${formatUsd(payout)}`);
      notify({
        channel: 'email',
        to: claim.data.email,
        subject: `Claim #${claim.caseNumber} approved`,
        text: `We'll pay ${formatUsd(payout)} for your repair. Claim summary PDF attached.`,
      });
    } else if (review.decision === 'reject') {
      await updateSubmission(claimId, {
        status: 'REJECTED',
        publicMessage: 'Your claim was not approved. We have emailed you the details.',
        outputs: { decision: { outcome: 'rejected', by: 'adjuster', notes } },
      });
      step('Claim rejected', notes);
      notify({
        channel: 'email', to: claim.data.email, subject: `Claim #${claim.caseNumber} update`, text: notes || 'Your claim was not approved.',
      });
    } else {
      await updateSubmission(claimId, {
        status: 'AWAITING_INPUT',
        publicMessage: 'We need a bit more information. Please check your email.',
        outputs: { decision: { outcome: 'more_info_requested', by: 'adjuster', notes } },
      });
      step('More information requested', notes);
      notify({
        channel: 'email', to: claim.data.email, subject: `Claim #${claim.caseNumber}: we need more information`, text: notes,
      });
    }
  }

  return {
    async run(event, step) {
      if (event.type === 'com.adobe.forms.submission.created') return onCreated(event, step);
      if (event.type === 'com.adobe.forms.submission.resumed') return onResumed(event, step);
      step('Ignored', `no handler for ${event.type}`);
      return null;
    },
  };
}
