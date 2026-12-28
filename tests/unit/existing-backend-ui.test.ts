import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

type Event = {
  preventDefault: () => void;
  key?: string;
  shiftKey?: boolean;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  isComposing?: boolean;
};
type Listener = (event: Event) => unknown;
type Create = (request: { destinationUrl: string }) => Promise<{
  status: number;
  body?: { shortUrl?: unknown };
}>;

class Element {
  value = '';
  textContent = '';
  disabled = false;
  hidden = false;
  attributes: Record<string, string> = {};
  listeners: Record<string, Listener> = {};
  focus = vi.fn();
  select = vi.fn();

  setAttribute(name: string, value: string) {
    this.attributes[name] = value;
  }

  href?: string;

  removeAttribute(name: string) {
    if (name === 'href') delete this.href;
  }

  addEventListener(name: string, listener: Listener) {
    this.listeners[name] = listener;
  }

  fire(name: string, properties: Partial<Event> = {}) {
    const preventDefault = vi.fn();
    const listener = this.listeners[name];
    if (!listener) throw new Error('Missing listener');
    return { done: Promise.resolve(listener({ preventDefault, ...properties })), preventDefault };
  }
}

class DocumentFixture {
  elements = Object.fromEntries(
    [
      'shorten-form',
      'destination',
      'shorten',
      'status',
      'destination-error',
      'result',
      'result-section',
      'copy',
      'result-link',
      'destination-help',
    ].map((id) => [id, new Element()]),
  );

  getElementById(id: string): Element {
    const element = this.elements[id];
    if (!element) throw new Error('Missing element');
    return element;
  }
}

type Controller = { setCreateAdapter(adapter: unknown): boolean };
type Page = {
  mount(
    root: DocumentFixture,
    options?: { createLink?: Create; copyText?: (value: string) => Promise<void>; demo?: boolean },
  ): Controller;
};

function fixture(
  options: { createLink?: Create; copyText?: (value: string) => Promise<void>; demo?: boolean } = {},
) {
  const doc = new DocumentFixture();
  const fetch = vi.fn();
  const open = vi.fn();
  const assign = vi.fn();
  const context: {
    URL: typeof URL;
    fetch: typeof fetch;
    open: typeof open;
    location: { assign: typeof assign };
    ShortenerPage?: Page;
  } = {
    URL,
    fetch,
    open,
    location: { assign },
  };
  const source = readFileSync(new URL('../../ui/shorten/shorten.js', import.meta.url), 'utf8');
  runInNewContext(source, context);
  if (!context.ShortenerPage) throw new Error('Page not mounted');
  const controller = context.ShortenerPage.mount(doc, options);
  return {
    doc,
    controller,
    fetch,
    open,
    assign,
    form: doc.getElementById('shorten-form'),
    destination: doc.getElementById('destination'),
    button: doc.getElementById('shorten'),
    error: doc.getElementById('destination-error'),
    status: doc.getElementById('status'),
    result: doc.getElementById('result'),
    section: doc.getElementById('result-section'),
    copy: doc.getElementById('copy'),
    page: context.ShortenerPage,
  };
}

describe('existing-backend page: synthetic contract only', () => {
  it('automatically mounts the document in a disabled state', async () => {
    const doc = new DocumentFixture();
    const context: { URL: typeof URL; document: DocumentFixture; ShortenerPage?: Page } = {
      URL,
      document: doc,
    };
    runInNewContext(
      readFileSync(new URL('../../ui/shorten/shorten.js', import.meta.url), 'utf8'),
      context,
    );
    expect(doc.getElementById('shorten').disabled).toBe(true);
    expect(doc.getElementById('status').textContent).toBe('Shortening is unavailable.');
    const event = doc.getElementById('shorten-form').fire('submit');
    await event.done;
    expect(event.preventDefault).toHaveBeenCalledOnce();
  });

  it('starts unavailable without an adapter and never sends or navigates', async () => {
    const f = fixture();
    f.destination.value = 'https://destination.example.invalid/path';
    expect(f.button.disabled).toBe(true);
    expect(f.status.textContent).toBe('Shortening is unavailable.');
    const action = f.form.fire('submit');
    await action.done;
    expect(action.preventDefault).toHaveBeenCalledOnce();
    expect(f.fetch).not.toHaveBeenCalled();
    expect(f.open).not.toHaveBeenCalled();
    expect(f.assign).not.toHaveBeenCalled();
  });

  it('submits only destinationUrl, serializes overlapping submissions and preserves exact result', async () => {
    let resolve!: (response: { status: number; body: { shortUrl: string } }) => void;
    const createLink = vi.fn<Create>(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const copied: string[] = [];
    const f = fixture({
      createLink,
      copyText: async (value) => {
        copied.push(value);
      },
    });
    const destination = 'https://destination.example.invalid/item';
    const short = 'https://short.example.invalid/A%2fb?X=MiXeD';
    f.destination.value = destination;
    const first = f.form.fire('submit');
    expect(first.preventDefault).toHaveBeenCalledOnce();
    expect(f.button.disabled).toBe(true);
    expect(f.form.attributes['aria-busy']).toBe('true');
    expect(f.status.textContent).toBe('Shortening…');
    await f.form.fire('submit').done;
    expect(createLink).toHaveBeenCalledOnce();
    expect(createLink.mock.calls[0]?.[0]).toEqual({ destinationUrl: destination });
    expect(f.controller.setCreateAdapter(null)).toBe(false);
    resolve({ status: 201, body: { shortUrl: short } });
    await first.done;
    expect(f.result.value).toBe(short);
    expect(f.section.hidden).toBe(false);
    expect(f.button.disabled).toBe(false);
    expect(f.form.attributes['aria-busy']).toBe('false');
    await f.copy.fire('click').done;
    expect(copied).toEqual([short]);
    expect(f.status.textContent).toBe('Short link copied.');
    expect(f.fetch).not.toHaveBeenCalled();
    expect(f.open).not.toHaveBeenCalled();
    expect(f.assign).not.toHaveBeenCalled();
  });

  it('preserves input and clears an old result after a fixed error, without retry', async () => {
    const createLink = vi
      .fn<Create>()
      .mockResolvedValueOnce({ status: 201, body: { shortUrl: 'https://short.example.invalid/a' } })
      .mockResolvedValueOnce({ status: 401, body: { shortUrl: 'private detail' } });
    const f = fixture({ createLink });
    f.destination.value = 'https://destination.example.invalid/item';
    await f.form.fire('submit').done;
    expect(f.section.hidden).toBe(false);
    await f.form.fire('submit').done;
    expect(createLink).toHaveBeenCalledTimes(2);
    expect(f.destination.value).toBe('https://destination.example.invalid/item');
    expect(f.result.value).toBe('');
    expect(f.section.hidden).toBe(true);
    expect(f.status.textContent).toBe('Authorization is required or no longer valid.');
    expect(f.status.textContent).not.toContain('private detail');
  });

  it.each([
    [400, 'Enter a valid URL.'],
    [403, 'This action is not permitted.'],
    [429, 'Too many requests. Please wait before trying again.'],
    [503, 'Shortening is unavailable. Please try again later.'],
    [500, 'Shortening failed.'],
  ])('maps status %s to fixed text', async (status, expected) => {
    const f = fixture({
      createLink: async () => ({ status, body: { shortUrl: 'private detail' } }),
    });
    f.destination.value = 'https://destination.example.invalid/item';
    await f.form.fire('submit').done;
    expect(f.status.textContent).toBe(expected);
    expect(f.result.value).toBe('');
  });

  it.each([
    ' https://destination.example.invalid/',
    'https://destination.example.invalid/\n',
    'https://user:password@destination.example.invalid/',
    'ftp://destination.example.invalid/',
    'https://',
    `https://destination.example.invalid/${'x'.repeat(2048)}`,
  ])('rejects invalid input without calling the adapter', async (value) => {
    const createLink = vi.fn<Create>();
    const f = fixture({ createLink });
    f.destination.value = value;
    await f.form.fire('submit').done;
    expect(createLink).not.toHaveBeenCalled();
    expect(f.destination.value).toBe(value);
    expect(f.destination.attributes['aria-invalid']).toBe('true');
    expect(f.error.textContent).toBe('Enter a valid HTTP or HTTPS URL.');
  });

  it.each([
    ['example.com/page', 'https://example.com/page'],
    [' example.com:8080/a?b=1 \n', 'https://example.com:8080/a?b=1'],
    ['http://localhost:3000/x', 'http://localhost:3000/x'],
  ])('sends the demo input %j as %s and links the result', async (input, expected) => {
    const short = 'http://127.0.0.1:3080/d/Abc1234';
    const createLink = vi.fn<Create>().mockResolvedValue({ status: 201, body: { shortUrl: short } });
    const f = fixture({ createLink, demo: true });
    f.destination.value = input;
    await f.form.fire('submit').done;
    expect(createLink.mock.calls[0]?.[0]).toEqual({ destinationUrl: expected });
    expect(f.doc.getElementById('result-link').href).toBe(short);
    expect(f.doc.getElementById('result-link').textContent).toBe(short);
  });

  it.each([
    ['javascript:alert(1)', 'Only http and https'],
    ['ftp://example.com/', 'Only http and https'],
    ['https://user:password@example.com/', 'user name and password'],
    ['user@example.com', 'user name and password'],
    ['hello', 'Enter a valid URL'],
    ['not a url', 'Enter a valid URL'],
    ['/page', 'Enter a valid URL'],
    [`example.com/${'x'.repeat(2048)}`, 'longer than 2,048'],
  ])('explains why the demo refuses %j', async (input, message) => {
    const createLink = vi.fn<Create>();
    const f = fixture({ createLink, demo: true });
    f.destination.value = input;
    await f.form.fire('submit').done;
    expect(createLink).not.toHaveBeenCalled();
    expect(f.error.textContent).toContain(message);
  });

  it('uses preserving markup and rejects padded or overlength input without clipping', async () => {
    const html = readFileSync(new URL('../../ui/shorten/index.html', import.meta.url), 'utf8');
    const destinationMarkup = html.match(/<(input|textarea)\b([^>]*\bid="destination"[^>]*)>/i);
    expect(destinationMarkup?.[1]?.toLowerCase()).toBe('textarea');
    expect(destinationMarkup?.[2]).toMatch(/\binputmode="url"/);
    expect(destinationMarkup?.[2]).not.toMatch(/\bmaxlength\s*=/i);

    const createLink = vi.fn<Create>().mockResolvedValue({ status: 503 });
    const f = fixture({ createLink });
    const valid = 'https://destination.example.invalid/Exact%2fValue';
    for (const value of [` ${valid} `, `${valid} `, `${valid}\n`, `${valid}${'x'.repeat(2048)}`]) {
      f.destination.value = value;
      await f.form.fire('submit').done;
      expect(f.destination.value).toBe(value);
      expect(createLink).not.toHaveBeenCalled();
    }
    f.destination.value = valid;
    await f.form.fire('submit').done;
    expect(createLink).toHaveBeenCalledOnce();
    expect(createLink.mock.calls[0]?.[0]).toEqual({ destinationUrl: valid });
  });

  it('accepts 2048 unchanged and rejects 2049 without clipping', async () => {
    const createLink = vi.fn<Create>().mockResolvedValue({ status: 503 });
    const f = fixture({ createLink });
    const prefix = 'https://destination.example.invalid/';
    const maximum = `${prefix}${'x'.repeat(2048 - prefix.length)}`;
    f.destination.value = `${maximum}x`;
    await f.form.fire('submit').done;
    expect(f.destination.value.length).toBe(2049);
    expect(createLink).not.toHaveBeenCalled();
    f.destination.value = maximum;
    await f.form.fire('submit').done;
    expect(createLink).toHaveBeenCalledOnce();
    expect(createLink.mock.calls[0]?.[0]).toEqual({ destinationUrl: maximum });
  });

  it('uses the same single-flight submit path for Enter and form submission', async () => {
    let finish!: (response: { status: number }) => void;
    const createLink = vi.fn<Create>(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const f = fixture({ createLink });
    f.destination.value = 'https://destination.example.invalid/item';
    const composing = f.destination.fire('keydown', { key: 'Enter', isComposing: true });
    await composing.done;
    expect(composing.preventDefault).not.toHaveBeenCalled();
    expect(createLink).not.toHaveBeenCalled();
    const keyboard = f.destination.fire('keydown', { key: 'Enter' });
    expect(keyboard.preventDefault).toHaveBeenCalledOnce();
    await f.form.fire('submit').done;
    expect(createLink).toHaveBeenCalledOnce();
    finish({ status: 503 });
    await keyboard.done;
  });

  it.each([
    undefined,
    'https://user:password@short.example.invalid/a',
    'javascript:alert(1)',
    ' https://short.example.invalid/a',
  ])('treats a malformed successful result as unknown outcome', async (shortUrl) => {
    const f = fixture({ createLink: async () => ({ status: 201, body: { shortUrl } }) });
    f.destination.value = 'https://destination.example.invalid/item';
    await f.form.fire('submit').done;
    expect(f.result.value).toBe('');
    expect(f.status.textContent).toBe(
      'The outcome could not be confirmed. Reconcile before trying again.',
    );
  });

  it('treats an unreadable adapter response as an unknown outcome', async () => {
    const createLink = vi.fn<Create>().mockResolvedValue(null as never);
    const f = fixture({ createLink });
    f.destination.value = 'https://destination.example.invalid/item';
    await f.form.fire('submit').done;
    expect(f.status.textContent).toBe(
      'The outcome could not be confirmed. Reconcile before trying again.',
    );
    expect(createLink).toHaveBeenCalledOnce();
    expect(f.result.value).toBe('');
  });

  it('redacts rejected adapter errors and offers manual copy fallback', async () => {
    const createLink = vi
      .fn<Create>()
      .mockRejectedValueOnce(new Error('private detail'))
      .mockResolvedValueOnce({
        status: 201,
        body: { shortUrl: 'https://short.example.invalid/a' },
      });
    const f = fixture({
      createLink,
      copyText: async () => {
        throw new Error('clipboard denied');
      },
    });
    f.destination.value = 'https://destination.example.invalid/item';
    await f.form.fire('submit').done;
    expect(f.status.textContent).toBe(
      'The outcome could not be confirmed. Reconcile before trying again.',
    );
    expect(createLink).toHaveBeenCalledOnce();
    await f.form.fire('submit').done;
    await f.copy.fire('click').done;
    expect(f.result.focus).toHaveBeenCalledOnce();
    expect(f.result.select).toHaveBeenCalledOnce();
    expect(f.result.value).toBe('https://short.example.invalid/a');
    expect(f.status.textContent).toBe('Copy unavailable. Select and copy the short link manually.');
  });

  it('offers manual selection when the clipboard API is absent', async () => {
    const f = fixture({
      createLink: async () => ({
        status: 201,
        body: { shortUrl: 'https://short.example.invalid/a' },
      }),
    });
    f.destination.value = 'https://destination.example.invalid/item';
    await f.form.fire('submit').done;
    await f.copy.fire('click').done;
    expect(f.result.focus).toHaveBeenCalledOnce();
    expect(f.result.select).toHaveBeenCalledOnce();
    expect(f.result.value).toBe('https://short.example.invalid/a');
  });

  it('does not let a late copy overwrite the next submission status', async () => {
    let finishCopy!: () => void;
    const createLink = vi
      .fn<Create>()
      .mockResolvedValueOnce({ status: 201, body: { shortUrl: 'https://short.example.invalid/a' } })
      .mockResolvedValueOnce({ status: 503 });
    const f = fixture({
      createLink,
      copyText: () =>
        new Promise((resolve) => {
          finishCopy = resolve;
        }),
    });
    f.destination.value = 'https://destination.example.invalid/item';
    await f.form.fire('submit').done;
    const copying = f.copy.fire('click');
    await f.form.fire('submit').done;
    finishCopy();
    await copying.done;
    expect(f.status.textContent).toBe('Shortening is unavailable. Please try again later.');
  });

  it('does not add duplicate listeners on repeated mounting', async () => {
    const createLink = vi.fn<Create>().mockResolvedValue({ status: 503 });
    const f = fixture({ createLink });
    expect(f.page.mount(f.doc)).toBe(f.controller);
    f.destination.value = 'https://destination.example.invalid/item';
    await f.form.fire('submit').done;
    expect(createLink).toHaveBeenCalledOnce();
  });

  it('keeps native labels, disabled default and an inert selectable result in markup', () => {
    const html = readFileSync(new URL('../../ui/shorten/index.html', import.meta.url), 'utf8');
    expect(html).toContain('for="destination"');
    expect(html).toContain('aria-describedby="destination-help destination-error"');
    expect(html).toContain('id="shorten" type="submit" disabled');
    expect(html).toContain('id="result" type="text" readonly');
    expect(html).toContain('<a id="result-link" target="_blank" rel="noopener noreferrer"></a>');
    expect(html).not.toContain('href="http');
    expect(html).not.toContain('<select');
    expect(html).toContain('>Paste a long URL</label>');
    expect(html).toContain('placeholder="https://example.com/a/long/address"');
  });
});
