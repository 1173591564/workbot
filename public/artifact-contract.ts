export const ARTIFACT_FENCE = /^```html-form[ \t]*\r?$/m;
export const MAX_ARTIFACT_LENGTH = 24_000;
export const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,47}$/;

export function splitArtifact(content: string) {
  let open;
  let form;
  for (const marker of content.matchAll(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)/gm)) {
    const [line, fence, info] = marker;
    if (!open) {
      open = { start: marker.index, body: marker.index + line.length, fence, form: ARTIFACT_FENCE.test(line) };
    } else if (fence[0] === open.fence[0] && fence.length >= open.fence.length && !info.trim()) {
      if (open.form) {
        if (form) return null;
        form = { html: content.slice(open.body, marker.index).trim(), start: open.start, end: marker.index + line.length };
      }
      open = null;
    }
  }
  if (!form?.html.startsWith('<') || form.html.length > MAX_ARTIFACT_LENGTH) return null;
  const text = [content.slice(0, form.start).trim(), content.slice(form.end).trim()].filter(Boolean).join('\n\n');
  return { html: form.html, content: text || '请填写表单后继续。' };
}

export function validArtifactFields(fields: unknown): fields is [string, string][] {
  return Array.isArray(fields) && fields.length > 0 && fields.length <= 32 &&
    fields.every((entry) => Array.isArray(entry) && entry.length === 2 &&
      typeof entry[0] === 'string' && FIELD_NAME.test(entry[0]) &&
      typeof entry[1] === 'string' && entry[1].length <= 2_000) &&
    JSON.stringify(fields).length <= 8_000;
}

export const formatArtifactResponse = (fields: [string, string][]) => `[表单回复]\n${JSON.stringify(fields)}`;
