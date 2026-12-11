/**
 * Like AEM's JSON delivery of a DA sheet with several tabs: the `default` tab as a single sheet,
 * or the tabs named by `?sheet=` (a multi-sheet when more than one is asked for), or 404.
 * Other JSON is served as it is.
 */
export function deliverSheet(text, sheets = []) {
  let json;
  try {
    json = JSON.parse(text);
  } catch (e) {
    return { status: 200, body: text };
  }
  if (json?.[':type'] !== 'multi-sheet' || !Array.isArray(json[':names'])) return { status: 200, body: text };
  const requested = sheets.length ? sheets : ['default'].filter((name) => json[':names'].includes(name));
  const names = json[':names'].filter((name) => !requested.length || requested.includes(name));
  if (!names.length) return { status: 404, body: '' };
  const body = names.length === 1 && requested.length < 2
    ? { ...json[names[0]], ':type': 'sheet' }
    : {
      ...Object.fromEntries(names.map((name) => [name, json[name]])), ':names': names, ':version': 3, ':type': 'multi-sheet',
    };
  return { status: 200, body: JSON.stringify(body) };
}
