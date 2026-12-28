import './shorten.js';

const origin = 'http://127.0.0.1:8742';
const validProof = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);

async function post(path, body, proof) {
  const headers = { 'Content-Type': 'application/json', 'X-Private-Page': '1' };
  if (proof) headers['X-Page-Proof'] = proof;
  return globalThis.fetch(path, {
    method: 'POST',
    mode: 'same-origin',
    credentials: 'omit',
    cache: 'no-store',
    redirect: 'error',
    referrerPolicy: 'same-origin',
    signal: globalThis.AbortSignal.timeout(12000),
    headers,
    body: globalThis.JSON.stringify(body),
  });
}

async function connect() {
  const launch = globalThis.location.hash.slice(1);
  globalThis.history.replaceState(null, '', '/');
  if (globalThis.location.origin !== origin || !validProof(launch)) return;
  const response = await post('/session', { launch });
  if (response.status !== 200) return;
  let { proof } = await response.json();
  if (!validProof(proof)) return;

  const root = globalThis.document;
  const controller = globalThis.ShortenerPage.mount(root);
  const button = root.getElementById('shorten');
  const destination = root.getElementById('destination');
  const form = root.getElementById('shorten-form');
  let locked = false;
  function preventRepeat(event) {
    if (!locked || (event.type === 'keydown' && event.key !== 'Enter')) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }
  form.addEventListener('submit', preventRepeat, true);
  destination.addEventListener('keydown', preventRepeat, true);
  const expire = globalThis.setTimeout(() => {
    locked = true;
    proof = '';
    controller.setCreateAdapter(null);
  }, 300000);

  controller.setCreateAdapter(async ({ destinationUrl }) => {
    if (locked || !proof) throw new Error();
    if (!/^https?:\/\/[^/\\?#]/i.test(destinationUrl) || destinationUrl.includes('\\')) {
      return { status: 400 };
    }
    locked = true;
    try {
      const result = await post('/create', { destinationUrl }, proof);
      if (result.status === 400 && proof) {
        locked = false;
        return { status: 400 };
      }
      if (result.status === 403) return { status: 403 };
      if (result.status !== 201) throw new Error();
      const body = await result.json();
      if (typeof body?.shortUrl !== 'string' ||
          !/^http:\/\/127\.0\.0\.1:8741\/[A-Za-z0-9]{7}$/.test(body.shortUrl)) throw new Error();
      return { status: 201, body: { shortUrl: body.shortUrl } };
    } finally {
      if (locked) {
        proof = '';
        globalThis.clearTimeout(expire);
        // The controller restores the button when its submit handler settles.
        globalThis.setTimeout(() => { button.disabled = true; }, 0);
      }
    }
  });
}

void connect().catch(() => undefined);
