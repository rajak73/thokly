// What a person typed into a form that failed validation, so the page can show it again instead of an empty form.
// The server keeps these values (never passwords, the CSRF token or files) in the one-time session flash, tagged with
// the action path of the form that was posted (see keptForm in src/app.js).

/** The values posted to `action` just before this page view, or null. */
export function posted(ctx, action) {
  const f = ctx?.flash?.form;
  if (!f || typeof f !== 'object' || f.action !== action || !f.values || typeof f.values !== 'object') return null;
  return f.values;
}

/** One posted value as a string, or `fallback` when there is none. */
export function pv(values, key, fallback = '') {
  return values && typeof values[key] === 'string' ? values[key] : fallback;
}
