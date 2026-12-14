/*
 * The gateway's engine adapter (gateway/engines/index.js) on the workflow runtime: the workflow
 * API manages definitions in the same store the workflow Lambda reads them from (activated
 * definitions in DynamoDB, decision D1). There's no webhook: submissions reach the runtime through
 * the FSS queue, so createWorkflow returns no webhook URL.
 */

/**
 * @param {Object} runtime - From createWorkflowRuntime()
 * @param {Object} [options]
 * @param {Function} [options.runTest] - async (input) → {runId}: runs a test submission elsewhere
 *   (e.g. invokes the workflow Lambda). Default: in this process, answering once the run started.
 * @param {Function} [options.waitUntil] - Keeps an in-process test run going after the answer
 * @param {Object} [options.info] - Overrides of the adapter's description
 */
export function createRuntimeEngineAdapter(runtime, {
  runTest,
  waitUntil = (promise) => promise.catch(() => {}),
  info = {},
} = {}) {
  const save = async (automationId, spec) => {
    const record = await runtime.definitions.put(automationId, { name: spec.name, definition: spec.definition });
    return { workflowId: automationId, webhookUrl: null, version: record.version };
  };

  /** Starts a test run in this process; answers with its id as soon as it exists. */
  const inProcess = (input) => new Promise((resolve, reject) => {
    const run = runtime.submit({ ...input, onStart: ({ runId }) => resolve({ runId }) });
    waitUntil(run.then((outcome) => resolve({ runId: outcome.runId }), reject));
  });

  return {
    info: {
      type: 'runtime',
      label: 'Workflow runtime',
      available: true,
      verified: true,
      // submissions come from the FSS queue: no webhook, signing secret or engine key
      webhooks: false,
      notes: ['Runs forms-workflow/v1 definitions with the runtime package (the AWS workflow Lambda in production).'],
      ...info,
    },
    createWorkflow: (spec) => save(spec.automationId, spec),
    updateWorkflow: (workflowId, spec) => save(workflowId, spec),
    activate: (workflowId) => runtime.definitions.setActive(workflowId, true),
    deactivate: (workflowId) => runtime.definitions.setActive(workflowId, false),
    deleteWorkflow: (workflowId) => runtime.definitions.remove(workflowId),
    async testRun(workflowId, event) {
      const { data } = event;
      const input = {
        submissionId: data.submissionId,
        automationId: workflowId,
        data: data.data,
        attachments: data.attachments,
        formPath: data.form?.path || (data.form?.id ? `/${data.form.id}` : null),
        site: data.site || null,
        locale: data.form?.locale || null,
        test: true,
      };
      return runTest ? runTest(input) : inProcess(input);
    },
    listRuns: ({ workflowId, limit = 50 } = {}) => runtime.listRuns({ automationId: workflowId, limit }),
    async getRun(runId) {
      const run = await runtime.getRun(runId);
      if (!run) {
        const error = new Error('Run not found');
        error.status = 404;
        throw error;
      }
      return run;
    },
  };
}
