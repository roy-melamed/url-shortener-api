/* Explicit create adapter contract: ({ destinationUrl }) => Promise<{ status, body }>. */
(() => {
  const mounted = new WeakMap();
  const unavailable = 'Shortening is unavailable.';
  const unknown = 'The outcome could not be confirmed. Reconcile before trying again.';
  const errors = new Map([
    [400, 'Enter a valid destination URL.'],
    [401, 'Authorization is required or no longer valid.'],
    [403, 'This action is not permitted.'],
    [429, 'Too many requests. Please wait before trying again.'],
    [503, 'Shortening is unavailable. Please try again later.'],
  ]);

  function validUrl(value, rejectCredentials) {
    if (
      typeof value !== 'string' ||
      value.length === 0 ||
      value.length > 2048 ||
      value !== value.trim() ||
      Array.from(value).some(
        (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
      ) ||
      !/^https?:\/\//i.test(value)
    ) {
      return false;
    }
    try {
      const parsed = new globalThis.URL(value);
      return (
        (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        Boolean(parsed.hostname) &&
        (!rejectCredentials || (!parsed.username && !parsed.password))
      );
    } catch {
      return false;
    }
  }

  function mount(root, options = {}) {
    if (mounted.has(root)) return mounted.get(root);
    const form = root.getElementById('shorten-form');
    const destination = root.getElementById('destination');
    const button = root.getElementById('shorten');
    const status = root.getElementById('status');
    const error = root.getElementById('destination-error');
    const result = root.getElementById('result');
    const resultSection = root.getElementById('result-section');
    const copy = root.getElementById('copy');
    let createLink = typeof options.createLink === 'function' ? options.createLink : null;
    const copyText = typeof options.copyText === 'function' ? options.copyText : null;
    let pending = false;

    function clearResult() {
      result.value = '';
      resultSection.hidden = true;
      copy.disabled = true;
    }

    function setCreateAdapter(adapter) {
      if (pending) return false;
      createLink = typeof adapter === 'function' ? adapter : null;
      button.disabled = !createLink;
      status.textContent = createLink ? 'Ready to shorten a link.' : unavailable;
      return Boolean(createLink);
    }

    async function submit(event) {
      event.preventDefault();
      if (pending) return;
      clearResult();
      error.textContent = '';
      destination.setAttribute('aria-invalid', 'false');
      if (!createLink) {
        status.textContent = unavailable;
        return;
      }
      const value = destination.value;
      if (!validUrl(value, true)) {
        destination.setAttribute('aria-invalid', 'true');
        error.textContent = 'Enter a valid HTTP or HTTPS destination URL.';
        status.textContent = 'Please correct the destination.';
        return;
      }
      pending = true;
      button.disabled = true;
      form.setAttribute('aria-busy', 'true');
      status.textContent = 'Shortening…';
      try {
        const response = await createLink({ destinationUrl: value });
        if (!response || !Number.isInteger(response.status)) {
          status.textContent = unknown;
          return;
        }
        if (response.status === 201) {
          const shortUrl = response.body && response.body.shortUrl;
          if (!validUrl(shortUrl, true)) {
            status.textContent = unknown;
            return;
          }
          result.value = shortUrl;
          resultSection.hidden = false;
          copy.disabled = false;
          status.textContent = options.demo
            ? `Short link ready. Expires at ${new Date(response.body.expiresAt).toLocaleTimeString()}.`
            : 'Short link ready.';
        } else if (options.demo && (response.status === 429 || response.status === 503)) {
          const reason = response.status === 429 ? 'Creation limit reached.' : 'Demo temporarily unavailable.';
          status.textContent = Number.isSafeInteger(response.retry) && response.retry > 0
            ? `${reason} Try again in ${response.retry} seconds.`
            : `${reason} Please try again later.`;
        } else {
          status.textContent = errors.get(response && response.status) || 'Shortening failed.';
        }
      } catch {
        status.textContent = options.demo
          ? 'Demo unavailable. Creation could not be confirmed. Check the local server.'
          : unknown;
      } finally {
        pending = false;
        button.disabled = !createLink;
        form.setAttribute('aria-busy', 'false');
      }
    }

    async function copyResult() {
      if (copy.disabled || !result.value) return;
      const value = result.value;
      try {
        if (copyText) {
          await copyText(value);
        } else if (globalThis.navigator?.clipboard?.writeText) {
          await globalThis.navigator.clipboard.writeText(value);
        } else {
          throw new Error();
        }
        if (!resultSection.hidden && result.value === value)
          status.textContent = 'Short link copied.';
      } catch {
        if (resultSection.hidden || result.value !== value) return;
        result.focus();
        result.select();
        status.textContent = 'Copy unavailable. Select and copy the short link manually.';
      }
    }

    form.addEventListener('submit', submit);
    destination.addEventListener('keydown', (event) => {
      if (
        event.key === 'Enter' &&
        !event.shiftKey &&
        !event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.isComposing
      ) {
        return submit(event);
      }
    });
    copy.addEventListener('click', copyResult);
    const controller = Object.freeze({ setCreateAdapter });
    mounted.set(root, controller);
    setCreateAdapter(createLink);
    return controller;
  }

  async function connectDemo(root) {
    const status = root.getElementById('status');
    status.textContent = 'Loading demo destinations…';
    const options = {
      mode: 'same-origin',
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
    };
    try {
      const response = await globalThis.fetch('/demo/presets', {
        ...options,
        signal: globalThis.AbortSignal.timeout(10000),
      });
      if (response.status !== 200) throw new Error();
      const presets = await response.json();
      if (!Array.isArray(presets) || !presets.length) throw new Error();
      const select = root.createElement('select');
      select.id = 'destination';
      select.name = 'destinationUrl';
      select.required = true;
      select.setAttribute('aria-describedby', 'destination-help destination-error');
      for (const preset of presets) {
        if (!validUrl(preset.destinationUrl, true) || !preset.destinationUrl.startsWith('https://') ||
            typeof preset.label !== 'string') throw new Error();
        const option = root.createElement('option');
        option.value = preset.destinationUrl;
        option.textContent = preset.label;
        select.append(option);
      }
      root.getElementById('destination').replaceWith(select);
      root.querySelector('main > p').textContent = 'Choose a repository and create a temporary short link.';
      root.getElementById('destination-help').textContent =
        'Links expire after five minutes. The local demo allows ten attempts per minute.';
      mount(root, {
        demo: true,
        createLink: async ({ destinationUrl }) => {
          const result = await globalThis.fetch('/demo/links', {
            ...options,
            method: 'POST',
            // Omit the page URL but retain the same-origin POST Origin header.
            referrer: '',
            referrerPolicy: 'strict-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ destinationUrl }),
            signal: globalThis.AbortSignal.timeout(10000),
          });
          const retry = Number(result.headers.get('Retry-After'));
          if (result.status !== 201) return { status: result.status, retry };
          const body = await result.json();
          if (typeof body?.shortUrl !== 'string' ||
              !/^\/d\/[A-Za-z0-9]{7}$/.test(new globalThis.URL(body.shortUrl).pathname) ||
              new globalThis.URL(body.shortUrl).origin !== globalThis.location.origin ||
              typeof body.expiresAt !== 'string' || !Number.isFinite(Date.parse(body.expiresAt))) {
            throw new Error();
          }
          return { status: 201, body };
        },
      });
    } catch {
      status.textContent = 'Demo unavailable. Check the local server and reload the page.';
    }
  }

  globalThis.ShortenerPage = Object.freeze({ mount });
  if (globalThis.document?.documentElement?.dataset?.localDemo === 'true') {
    void connectDemo(globalThis.document);
  } else if (globalThis.document) mount(globalThis.document);
})();
