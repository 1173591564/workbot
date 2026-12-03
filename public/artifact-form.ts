import { FIELD_NAME, validArtifactFields } from './artifact-contract.js';

const TAGS = new Set('section div p h2 h3 h4 strong em small ul ol li br hr label fieldset legend input textarea select option optgroup details summary table caption thead tbody tr th td'.split(' '));
const TYPES = new Set('text number date range checkbox radio'.split(' '));
const ATTRS = {
  input: 'name value min max step placeholder checked required',
  textarea: 'name placeholder required rows',
  select: 'name required multiple',
  option: 'value selected label',
  optgroup: 'label',
  details: 'open',
};

function safeMarkup(html) {
  // Template contents are inert, including resource loads. Rebuild only HTML
  // elements and attributes that cannot execute code or make a request.
  const source = document.createElement('template');
  source.innerHTML = html;
  const output = document.createElement('div');
  function copy(from, to) {
    for (const node of from.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) {
        to.append(document.createTextNode(node.data));
        continue;
      }
      const tag = node.localName;
      if (node.namespaceURI !== 'http://www.w3.org/1999/xhtml') continue;
      if (tag === 'form' || tag === 'main' || tag === 'article') {
        copy(node, to);
        continue;
      }
      if (!TAGS.has(tag)) continue;
      const clean = document.createElement(tag);
      if (tag === 'input') {
        const type = (node.getAttribute('type') || 'text').toLowerCase();
        if (!TYPES.has(type)) continue;
        clean.type = type;
      }
      if (['input', 'textarea', 'select'].includes(tag) && !FIELD_NAME.test(node.getAttribute('name') || '')) continue;
      for (const attr of (ATTRS[tag] || '').split(' ').filter(Boolean)) {
        if (node.hasAttribute(attr)) clean.setAttribute(attr, node.getAttribute(attr));
      }
      if (tag === 'textarea' || (tag === 'input' && clean.type === 'text')) clean.maxLength = 2000;
      copy(node, clean);
      to.append(clean);
    }
  }
  copy(source.content, output);
  return output;
}

function bridge(parentOrigin) {
  const form = document.getElementById('artifact-fields');
  const post = (type, data) => parent.postMessage({ type, ...data }, parentOrigin);
  document.getElementById('artifact-review').addEventListener('click', (event) => {
    const f = /** @type {HTMLFormElement} */ (form);
    if (!event.isTrusted || !HTMLFormElement.prototype.reportValidity.call(f)) return;
    post('artifact-review', { fields: [...new FormData(f)] });
  });
  new ResizeObserver(([entry]) => post('artifact-height', { height: Math.ceil(entry.contentRect.height) }))
    .observe(document.body);
}

let activeFrame;
window.addEventListener('message', (event) => {
  const active = activeFrame;
  if (!active?.frame.isConnected || event.origin !== 'null' || event.source !== active.frame.contentWindow) return;
  const data = event.data;
  if (data?.type === 'artifact-height' && Number.isSafeInteger(data.height)) {
    active.frame.height = Math.max(80, Math.min(640, data.height));
  } else if (data?.type === 'artifact-review') {
    active.onReview(validArtifactFields(data.fields) ? data.fields : null);
  }
});

export function createArtifactFrame(html, onReview) {
  const markup = safeMarkup(html);
  if (!markup.querySelector('input,textarea,select')) return null;
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) => n.toString(16).padStart(2, '0')).join('');
  const dark = document.documentElement.dataset.theme === 'dark';
  const frame = document.createElement('iframe');
  frame.title = 'Hermes 交互表单';
  frame.height = '320';
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.srcdoc = `<!doctype html><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'">
    <style>
      :root { color-scheme: ${dark ? 'dark' : 'light'}; font: 16px Georgia, "Microsoft YaHei", serif; }
      * { box-sizing: border-box; }
      body { margin: 0; color: CanvasText; background: Canvas; overflow-wrap: anywhere; }
      form { display: flow-root; padding: 16px; }
      h2, h3, h4, p { margin: 0 0 12px; }
      label, details, table, fieldset { display: block; margin: 0 0 12px; }
      fieldset { min-width: 0; border: 1px solid GrayText; border-radius: 6px; }
      summary, button { cursor: pointer; }
      input, select, textarea, button { font: inherit; padding: 8px; }
      input:not([type=checkbox]):not([type=radio]), select, textarea { display: block; width: 100%; margin: 5px 0 10px; }
      textarea { min-height: 5em; resize: vertical; }
      table { overflow: auto; }
      td, th { padding: 4px; text-align: start; }
      button { border: 1px solid GrayText; border-radius: 6px; background: ButtonFace; color: ButtonText; }
    </style>
    <form id="artifact-fields">${markup.innerHTML}<button id="artifact-review" type="button">预览表单回复</button></form>
    <script nonce="${nonce}">(${bridge.toString()})(${JSON.stringify(location.origin)})</script>`;
  activeFrame = { frame, onReview };
  return frame;
}
