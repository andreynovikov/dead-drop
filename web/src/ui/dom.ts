/**
 * Tiny element factory. Text is always set via text nodes, never innerHTML, so decrypted file
 * names and server messages can't inject markup. Styles come from classes only: the CSP forbids
 * inline style attributes.
 */
export type Child = Node | string | null | undefined | false;

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Readonly<Record<string, string>> = {},
  ...children: readonly Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) {
    el.setAttribute(name, value);
  }
  append(el, children);
  return el;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

/** An SVG element (for icons); same rules as `h`. */
export function svg(
  tag: string,
  attrs: Readonly<Record<string, string>> = {},
  ...children: readonly SVGElement[]
): SVGElement {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, value);
  el.append(...children);
  return el as SVGElement;
}

export function append(el: Element, children: readonly Child[]): void {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    el.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
}

/** Replaces an element's content. */
export function setChildren(el: Element, ...children: readonly Child[]): void {
  el.replaceChildren();
  append(el, children);
}

let counter = 0;

/** A page-unique id, for label/for and aria-describedby pairs. */
export function uid(prefix: string): string {
  counter += 1;
  return `${prefix}-${counter}`;
}
