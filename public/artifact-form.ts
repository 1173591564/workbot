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

function safeMarkup(html: string) {
  // Template contents are inert, including resource loads. Rebuild only HTML
  // elements and attributes that cannot execute code or make a request.
  const source = document.createElement('template');
  source.innerHTML = html;
  const output = document.createElement('div');
  function copy(from: any, to: any) {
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
      for (const attr of ((ATTRS as Record<string, string>)[tag] || '').split(' ').filter(Boolean)) {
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

/* 注意：这个函数会被 toString() 塞进 iframe 里执行——不能引用外部变量，
   也不能出现反引号/模板字符串（外层是模板字符串拼 srcdoc）。 */
function bridge(parentOrigin: string) {
  const form = document.getElementById('artifact-fields');
  const post = (type: string, data?: Record<string, unknown>) => parent.postMessage(Object.assign({ type: type }, data), parentOrigin);
  const fields = () => form.querySelectorAll('input,textarea,select') as unknown as any[];
  // 表单填了什么 → 回传宿主，视图重建（重画/切分支/回前台）后再灌回来
  const collect = () => {
    const out: Record<string, unknown> = {};
    for (const n of fields()) {
      if (!n.name) continue;
      if (n.type === 'checkbox') out[n.name] = n.checked ? (n.value || 'on') : '';
      else if (n.type === 'radio') { if (n.checked) out[n.name] = n.value; }
      else if (n.tagName === 'SELECT' && n.multiple) out[n.name] = [...n.selectedOptions].map((o) => o.value);
      else out[n.name] = n.value;
    }
    return out;
  };
  const apply = (values: Record<string, unknown>) => {
    for (const n of fields()) {
      if (!n.name || !Object.prototype.hasOwnProperty.call(values, n.name)) continue;
      const v = values[n.name];
      if (n.type === 'checkbox') n.checked = Array.isArray(v) ? v.includes(n.value || 'on') : !!v && (v === true || v === 'on' || v === n.value);
      else if (n.type === 'radio') n.checked = v === n.value;
      else if (n.tagName === 'SELECT' && n.multiple) {
        const want = Array.isArray(v) ? v : [v];
        for (const o of n.options) o.selected = want.includes(o.value);
      } else n.value = typeof v === 'string' ? v : '';
    }
  };
  let timer: any = 0;
  const push = () => {
    clearTimeout(timer);
    timer = setTimeout(() => post('artifact-values', { values: collect() }), 150);
  };
  form.addEventListener('input', push);
  form.addEventListener('change', push);
  window.addEventListener('message', (event) => {
    const d = event.data;
    if (d && d.type === 'artifact-values' && d.values && typeof d.values === 'object') apply(d.values);
  });
  document.getElementById('artifact-review').addEventListener('click', (event) => {
    if (!event.isTrusted || !HTMLFormElement.prototype.reportValidity.call(form as HTMLFormElement)) return;
    post('artifact-review', { fields: [...new FormData(form as HTMLFormElement)] });
  });
  new ResizeObserver(([entry]) => post('artifact-height', { height: Math.ceil(entry.contentRect.height) }))
    .observe(document.body);
}

/* 表单填写值按 assistantId 存：消息区重画会重建 iframe，值不能跟着 DOM 一起没 */
const valueCache = new Map<string, Record<string, any>>();
export const clearArtifactValues = (key?: string) => { if (key) valueCache.delete(key); };

let activeFrame: { frame: HTMLIFrameElement; onReview: (fields: [string, string][] | null) => void; key: string | null } | null = null;
window.addEventListener('message', (event) => {
  const active = activeFrame;
  if (!active?.frame.isConnected || event.origin !== 'null' || event.source !== active.frame.contentWindow) return;
  const data = event.data;
  if (data?.type === 'artifact-height' && Number.isSafeInteger(data.height)) {
    active.frame.height = String(Math.max(80, Math.min(640, data.height)));
  } else if (data?.type === 'artifact-review') {
    active.onReview(validArtifactFields(data.fields) ? data.fields : null);
  } else if (data?.type === 'artifact-values' && active.key && data.values && typeof data.values === 'object') {
    valueCache.set(active.key, data.values);
  }
});

export function createArtifactFrame(html: string, onReview: (fields: [string, string][] | null) => void, opts: { key?: string } = {}) {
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
  const key = opts.key || '';
  activeFrame = { frame, onReview, key };
  // 重建后把上次填的值灌回去（等壳自己的 ready 落地再发，否则没人听）
  if (key) {
    frame.addEventListener('load', () => {
      const saved = valueCache.get(key);
      if (saved) frame.contentWindow?.postMessage({ type: 'artifact-values', values: saved }, '*');
    });
  }
  return frame;
}
