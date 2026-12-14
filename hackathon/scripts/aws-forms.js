/*
 * npm run aws:forms -- [--yes]
 *
 * After `npm run da:seed -- --force --remove-sheets` moved the demo forms from DA sheets to
 * documents with the form JSON inline: points the automations of the Forms dev account (site
 * ravise5/forms-workflow) whose form is a removed sheet at the document that replaced it
 * (/forms/claim.json → /forms/claim, /forms/review.json → /forms/review), and drops the FSS
 * form-configuration cache entries of the sheets. Every automation of the site is listed; one
 * whose form was removed without a replacement (/forms/claim-sheet.json) is only reported.
 *
 * Only `form.path` changes (and `forms`, normalized as before): routing is by automation id, and
 * the activated workflow and its versions hold no form path. Runs the workflow API's own store
 * code in process (like aws:connections). Without --yes it only lists the changes. Account ids
 * are never printed. AWS credentials: KLAM.
 */
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createLogger, HACKATHON_DIR, loadEnv } from '../lib/node.js';
import { normalizeFormPath } from '../gateway/config.js';

/** Sheet forms da:seed replaced with documents, and sheet forms it removed without one. */
export const MOVED = { '/forms/claim.json': '/forms/claim', '/forms/review.json': '/forms/review' };
export const REMOVED = ['/forms/claim-sheet.json', '/forms/claim-sheet-page'];

/**
 * What to change: [{id, name, status, from, to}] for automations on a moved sheet; the others
 * as {id, name, status, from, removed?}.
 */
export function planForms(automations) {
  return automations.map((a) => {
    const from = a.form?.path || null;
    const entry = {
      id: a.id, name: a.name || a.id, status: a.status, from,
    };
    if (Object.hasOwn(MOVED, from)) return { ...entry, to: MOVED[from] };
    if (REMOVED.includes(from)) return { ...entry, removed: true };
    return entry;
  });
}

/** The automation pointed at its form's new path. */
export function repointed(record, to, at = new Date().toISOString()) {
  return {
    ...record,
    form: { ...record.form, path: to },
    forms: [normalizeFormPath(to)],
    updatedAt: at,
  };
}

/** Hosts the FSS cache keys a site's forms under: both refs, aem.page and aem.live. */
export function cacheHosts(site, refs = ['main', 'agentic-forms']) {
  const [org, name] = site.split('/');
  return refs.flatMap((ref) => ['page', 'live'].map((tld) => `${ref}--${name}--${org}.aem.${tld}`));
}

async function main() {
  loadEnv();
  const apply = process.argv.includes('--yes');
  const log = createLogger('aws:forms');
  const region = process.env.LOCAL_AWS_REGION || 'ap-south-1';
  const site = process.env.LOCAL_AWS_SITE || process.env.EW_SITE || 'ravise5/forms-workflow';
  process.env.AWS_REGION = region;
  const local = await import(pathToFileURL(join(HACKATHON_DIR, 'aws', 'forms-workflow-api', 'scripts', 'local.js')).href);
  const settings = await local.loadAwsSettings({ region });
  const tools = local.createAwsTools({
    ...settings.api,
    AWS_REGION: region,
    ATTACHMENTS_BUCKET: `forms-workflow-attachments-${settings.account}-${region}`,
  }, site);

  const automations = await tools.stores.kv.list('automation:');
  const plan = planForms(automations);
  log(`${plan.length} automations of ${site}:`);
  plan.forEach((p) => {
    let what = 'unchanged';
    if (p.to) what = `${p.from} → ${p.to}`;
    else if (p.removed) what = `${p.from}: that form is removed by da:seed --remove-sheets (no replacement); point it at another form in the app, or delete it`;
    log(`  ${p.id} (${p.status}, "${p.name}"): ${p.to || p.removed ? what : `${p.from || 'no form'}, unchanged`}`);
  });
  const stale = [];
  // eslint-disable-next-line no-restricted-syntax
  for (const host of cacheHosts(site)) {
    // eslint-disable-next-line no-restricted-syntax
    for (const path of [...Object.keys(MOVED), ...REMOVED]) {
      // eslint-disable-next-line no-await-in-loop
      if (await tools.formCache(host, path)) stale.push({ host, path });
    }
  }
  log(stale.length ? `FSS cache entries of the sheets: ${stale.map((s) => `${s.host}${s.path}`).join(', ')}` : 'FSS cache: no entries for the sheets');
  if (!apply) {
    log('dry run: add --yes to apply');
    return;
  }
  // eslint-disable-next-line no-restricted-syntax
  for (const p of plan.filter((x) => x.to)) {
    // eslint-disable-next-line no-await-in-loop
    await tools.stores.kv.update(`automation:${p.id}`, (r) => repointed(r, p.to));
    log(`${p.id}: form ${p.to}`);
  }
  // eslint-disable-next-line no-restricted-syntax
  for (const s of stale) {
    // eslint-disable-next-line no-await-in-loop
    await tools.dropFormCache(s.host, s.path);
    log(`FSS cache: dropped ${s.host}${s.path}`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    // eslint-disable-next-line no-console
    console.error(e.message);
    process.exit(1);
  });
}
