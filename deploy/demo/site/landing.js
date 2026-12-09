// Dead Drop landing page: shows the demo's current upload key (demo-key.txt, which
// deploy/demo/rotate-demo-key.sh rewrites daily) and copies text on request. Written for a strict
// CSP (script-src 'self'): no inline handlers, and text only ever goes in as textContent.

const KEY_PATTERN = /^ddk_[A-Za-z0-9_-]{43}$/;
const FEEDBACK_MS = 2000;

const announce = document.getElementById('announce');

async function showDemoKey() {
  const box = document.getElementById('demo-key');
  const button = document.querySelector('[data-copy="demo-key"]');
  if (!box || !button) return;
  try {
    const response = await fetch('demo-key.txt', { cache: 'no-store' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const key = (await response.text()).trim();
    if (!KEY_PATTERN.test(key)) throw new Error('not an upload key');
    box.textContent = key;
    box.dataset.state = 'ready';
    button.disabled = false;
  } catch {
    box.textContent = 'The demo key is unavailable right now. Please try again later.';
    box.dataset.state = 'failed';
  }
}

/** Selects an element's text, so it can be copied by hand when the clipboard refuses. */
function select(element) {
  const range = document.createRange();
  range.selectNodeContents(element);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

function wireCopyButtons() {
  for (const button of document.querySelectorAll('button[data-copy]')) {
    const label = button.querySelector('.copy-label');
    const idle = label?.textContent ?? '';
    let timer;
    button.addEventListener('click', async () => {
      const source = document.getElementById(button.dataset.copy ?? '');
      if (!source || !label) return;
      let message;
      try {
        await navigator.clipboard.writeText(source.textContent?.trim() ?? '');
        label.textContent = 'Copied';
        message = 'Copied to the clipboard.';
      } catch {
        select(source);
        label.textContent = 'Selected';
        message = 'Couldn’t copy. The text is selected: copy it by hand.';
      }
      if (announce) announce.textContent = message;
      clearTimeout(timer);
      timer = setTimeout(() => {
        label.textContent = idle;
      }, FEEDBACK_MS);
    });
  }
}

wireCopyButtons();
showDemoKey();
