/**
 * The page's footer (M17): who runs the instance, and links to their privacy notice, imprint and
 * contact, as the config gives them (DD_OPERATOR_*). The name is the operator's own text: drawn as
 * text, never as markup, and isolated in its sentence. A link is drawn only if its scheme is one
 * the server allows (`shared/operator.ts`), and a web page opens in a new tab, so following one
 * doesn't lose an open drop.
 */
import type { OperatorDetails } from '../../../shared/contract.ts';
import { drawableOperator, OPERATOR_LINKS, type OperatorLink } from '../../../shared/operator.ts';
import { h } from './dom.ts';
import { strings } from './i18n/index.ts';

/** The footer, or null when there is nothing to show (the page then looks as it always did). */
export function operatorFooter(details: OperatorDetails | undefined): HTMLElement | null {
  const operator = drawableOperator(details);
  if (!operator) return null;
  const labels: Readonly<Record<OperatorLink, string>> = {
    privacyUrl: strings.operatorPrivacy,
    imprintUrl: strings.operatorImprint,
    contactUrl: strings.operatorContact,
  };
  const links = OPERATOR_LINKS.flatMap((link) => {
    const href = operator[link];
    if (href === undefined) return [];
    const attrs: Readonly<Record<string, string>> = href.startsWith('https:')
      ? { href, target: '_blank', rel: 'noopener noreferrer' }
      : { href };
    return [h('li', {}, h('a', attrs, labels[link]))];
  });
  return h(
    'footer',
    { class: 'footer muted' },
    operator.name !== undefined && h('p', {}, strings.operatorRunBy(operator.name)),
    links.length > 0 && h('ul', { class: 'footer-links' }, ...links),
  );
}
