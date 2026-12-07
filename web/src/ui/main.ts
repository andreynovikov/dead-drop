import { h } from './dom.ts';
import { strings } from './strings.ts';

function render(root: HTMLElement): void {
  root.replaceChildren(
    h(
      'header',
      { class: 'header' },
      h('img', { src: '/favicon.svg', alt: '' }),
      h(
        'div',
        {},
        h('h1', { class: 'title' }, strings.appName),
        h('p', { class: 'muted' }, strings.tagline),
      ),
    ),
    h(
      'section',
      { class: 'card' },
      h('h2', { class: 'card-title' }, strings.underConstructionTitle),
      h('p', { class: 'muted' }, strings.underConstructionBody),
    ),
  );
  root.dataset.ready = 'true';
}

const root = document.getElementById('app');
if (root) render(root);
