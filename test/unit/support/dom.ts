/**
 * A tiny DOM harness for INTERACTIVE component tests (hooks-2): happy-dom globals + the web app's own
 * React (loaded from web/node_modules so components and test share one instance), `render`, `click`,
 * `type`, text queries, and a scripted `fetch` stub. No Next runtime: components under test must not
 * call next/navigation — keep routing in a thin page wrapper and pass callbacks in.
 *
 * Usage (top of a test file, BEFORE importing any component):
 *   import { dom } from './support/dom.js';
 *   const { render, click, type, findButton, flush, stubFetch } = await dom();
 */
import { AssertionError } from 'node:assert';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve as resolvePath } from 'node:path';

type ReactNS = typeof import('react');
type ReactDomClient = typeof import('react-dom/client');

export interface FetchCall {
  method: string;
  url: string;
  body: unknown;
}
export type FetchRoute = (call: FetchCall) => { status?: number; body?: unknown } | undefined;

let registered = false;

export async function dom() {
  if (!registered) {
    const { GlobalRegistrator } = await import('@happy-dom/global-registrator');
    GlobalRegistrator.register({ url: 'http://127.0.0.1:3000/', width: 1280, height: 900 });
    registered = true;
  }
  const web = fileURLToPath(new URL('../../../web/', import.meta.url));
  const req = createRequire(pathToFileURL(resolvePath(web, 'package.json')));
  const React = req('react') as ReactNS;
  const { createRoot } = req('react-dom/client') as ReactDomClient;
  const { act } = React as unknown as { act: (fn: () => unknown) => Promise<void> };
  (globalThis as Record<string, unknown>).React = React;
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

  const mounted: { root: ReturnType<typeof createRoot>; host: HTMLElement }[] = [];

  async function render(el: import('react').ReactElement): Promise<HTMLElement> {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(el);
    });
    mounted.push({ root, host });
    return host;
  }

  async function cleanup() {
    for (const m of mounted.splice(0)) {
      await act(async () => m.root.unmount());
      m.host.remove();
    }
    document.body.innerHTML = '';
  }

  /** Let pending promises (stubbed fetches) and effects settle. */
  async function flush(times = 5) {
    for (let i = 0; i < times; i++) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
    }
  }

  const textOf = (el: Element | null | undefined) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();

  function all<T extends Element = HTMLElement>(selector: string, root: ParentNode = document): T[] {
    return Array.from(root.querySelectorAll<T>(selector));
  }

  /** The first button (or role=button / link) whose visible text or aria-label contains `text`. */
  function findButton(text: string | RegExp, root: ParentNode = document): HTMLButtonElement | null {
    const m = (s: string) => (typeof text === 'string' ? s.includes(text) : text.test(s));
    return (all<HTMLButtonElement>('button, [role="button"], a', root).find((b) => m(textOf(b)) || m(b.getAttribute('aria-label') ?? '')) ?? null);
  }

  function getButton(text: string | RegExp, root: ParentNode = document): HTMLButtonElement {
    const b = findButton(text, root);
    if (!b) throw new Error(`No button matching ${String(text)}. Buttons: ${all('button', root).map((x) => `«${textOf(x)}»`).join(', ')}`);
    return b;
  }

  async function click(el: Element | null) {
    if (!el) throw new Error('click: element is null');
    await act(async () => {
      (el as HTMLElement).click();
    });
    await flush(2);
  }

  /** Sets a controlled input / textarea / select value the way React listens for it. */
  async function type(el: Element | null, value: string) {
    if (!el) throw new Error('type: element is null');
    const input = el as HTMLInputElement;
    const proto =
      input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : input instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    await act(async () => {
      setter?.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush(1);
  }

  /** The <input>/<textarea> whose wrapping <label> (or aria-label) contains `label`. */
  function getField(label: string | RegExp, root: ParentNode = document): HTMLInputElement {
    const m = (s: string) => (typeof label === 'string' ? s.includes(label) : label.test(s));
    for (const l of all<HTMLLabelElement>('label', root)) {
      if (m(textOf(l))) {
        const c = l.querySelector<HTMLInputElement>('input, textarea, select');
        if (c) return c;
      }
    }
    const byAria = all<HTMLInputElement>('input, textarea, select', root).find((i) => m(i.getAttribute('aria-label') ?? ''));
    if (byAria) return byAria;
    throw new Error(`No field labelled ${String(label)}`);
  }

  const calls: FetchCall[] = [];
  /** Replace global fetch with scripted routes (first route that returns a response wins). */
  function stubFetch(...routes: FetchRoute[]) {
    calls.length = 0;
    (globalThis as Record<string, unknown>).fetch = async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      let body: unknown = undefined;
      if (typeof init?.body === 'string') {
        try {
          body = JSON.parse(init.body);
        } catch {
          body = init.body;
        }
      }
      const call = { method, url, body };
      calls.push(call);
      for (const r of routes) {
        const out = r(call);
        if (out) return new Response(JSON.stringify(out.body ?? null), { status: out.status ?? 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({ error: `unstubbed ${method} ${url}` }), { status: 500, headers: { 'Content-Type': 'application/json' } });
    };
    return calls;
  }

  /** A short, human label for an element: what a failure message can afford to print. */
  function describe(el: Element | null | undefined): string {
    if (!el) return String(el);
    if (el === document.body) return '<body>';
    const aria = el.getAttribute('aria-label');
    const text = textOf(el).slice(0, 60);
    return `<${el.tagName.toLowerCase()}${aria ? ` aria-label="${aria}"` : ''}>${text ? ` «${text}»` : ''}${el.isConnected ? '' : ' (detached)'}`;
  }

  /**
   * Assert that `expected` has keyboard focus. NEVER pass DOM elements to assert.equal: on a failure
   * node:assert renders both values with depth 1000 and custom inspectors off, and a happy-dom element
   * reaches the whole window + React tree — the diff alone took several GB and killed the CI runner
   * (outboundTriggersTab, 2026-12). This compares identity and fails with a one-line description.
   * Focus moved by a timer (e.g. after a list re-renders) gets a few event-loop turns to land.
   */
  async function expectFocus(expected: Element | null | (() => Element | null), message = 'focus') {
    const want = () => (typeof expected === 'function' ? expected() : expected);
    for (let i = 0; i < 10 && document.activeElement !== want(); i++) await flush(1);
    const actual = document.activeElement;
    const target = want();
    if (actual === target) return;
    throw new AssertionError({ message: `${message}: focus is on ${describe(actual)}, expected ${describe(target)}`, actual: describe(actual), expected: describe(target), operator: 'strictEqual' });
  }

  /** Clipboard stub that records what was copied. */
  const copied: string[] = [];
  Object.defineProperty(globalThis.navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async (t: string) => void copied.push(t) },
  });

  return { React, h: React.createElement, act, render, cleanup, flush, click, type, textOf, all, findButton, getButton, getField, stubFetch, calls, copied, describe, expectFocus };
}
