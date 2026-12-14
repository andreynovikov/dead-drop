/**
 * The unlock view: enter or generate a password, then "Open drop" derives the keys and solves the
 * proof of work in parallel (the PoW in a worker), with each step shown as it finishes.
 *
 * Pictures (M12): "Picture" generates a code as Generate does, saves it drawn as a picture, and
 * opens the drop; "Use a picture", or a picture dropped on the view, opens the drop a picture holds
 * as its typed code would. A picture that isn't a drop's is read in the page and sends nothing.
 */
import type { PublicConfig } from '../../../shared/contract.ts';
import { writePicture } from '../../../shared/picture.ts';
import type { ApiClient } from '../core/api.ts';
import { checkPassword, generateCode } from '../core/password.ts';
import { pictureFileName } from '../core/picture.ts';
import { DropSession, type OpenStep } from '../core/session.ts';
import { button, field, icons, setBusy, spinner, toast } from './components.ts';
import { h, setChildren } from './dom.ts';
import { messageFor } from './errors.ts';
import { strings } from './i18n/index.ts';
import {
  acceptDroppedFile,
  pictureFileInput,
  pictureFileProblem,
  readPictureFile,
} from './picture-input.ts';
import { solvePowInWorker } from './pow-client.ts';
import { saveBlob } from './saver.ts';

/** A drop picture made on this page, which the drop view it opens shows with its code. */
export interface NewPicture {
  readonly code: string;
  readonly name: string;
  readonly blob: Blob;
}

export interface UnlockViewOptions {
  readonly api: ApiClient;
  readonly config: PublicConfig;
  readonly onOpen: (session: DropSession, picture?: NewPicture) => void;
}

type StepName = OpenStep | 'session';
type StepState = 'pending' | 'active' | 'done';

const STEP_LABELS: Readonly<Record<StepName, string>> = {
  keys: strings.stepKeys,
  pow: strings.stepPow,
  session: strings.stepSession,
};

export function unlockView(options: UnlockViewOptions): HTMLElement {
  const input = h('input', {
    type: 'password',
    name: 'password',
    class: 'input input-mono',
    // A generated code reads left to right; a custom password may be Arabic.
    dir: 'auto',
    autocomplete: 'off',
    autocapitalize: 'none',
    autocorrect: 'off',
    spellcheck: 'false',
    placeholder: strings.passwordPlaceholder,
  });
  // Icon buttons keep the whole code visible on narrow phones. The toggle's name stays the same
  // and aria-pressed carries its state.
  const toggle = button(icons.eye(), {
    variant: 'ghost',
    size: 'icon',
    attrs: {
      'aria-label': strings.showPassword,
      'aria-pressed': 'false',
      title: strings.showPassword,
    },
  });
  const copy = button(icons.copy(), {
    variant: 'ghost',
    size: 'icon',
    attrs: { 'aria-label': strings.copyPassword, title: strings.copyPassword },
  });
  const password = field(strings.passwordLabel, input, {
    hint: strings.passwordHint,
    addon: h('div', { class: 'input-addons' }, toggle, copy),
  });

  const generate = button(strings.generate, { variant: 'secondary' });
  const makePicture = button(strings.makePicture, { variant: 'secondary' });
  const usePicture = button([icons.image(), strings.usePicture], { variant: 'outline' });
  const open = button(strings.openDrop, { type: 'submit' });
  const cancel = button(strings.cancel, { variant: 'outline', attrs: { hidden: '' } });
  const steps = h('ol', { class: 'steps', 'aria-live': 'polite', hidden: '' });
  const failure = h('p', { class: 'form-error', role: 'alert' });

  const form = h(
    'form',
    { class: 'stack', novalidate: '' },
    password.el,
    h('div', { class: 'actions' }, generate, makePicture, usePicture, open, cancel),
    steps,
    failure,
  );

  const setVisible = (visible: boolean): void => {
    input.type = visible ? 'text' : 'password';
    setChildren(toggle, visible ? icons.eyeOff() : icons.eye());
    toggle.setAttribute('aria-pressed', String(visible));
  };

  toggle.addEventListener('click', () => setVisible(input.type === 'password'));

  /** The picture made for the code in the field, until the field changes. */
  let made: NewPicture | undefined;

  generate.addEventListener('click', () => {
    made = undefined;
    input.value = generateCode();
    setVisible(true);
    failure.textContent = '';
    password.setMessage(strings.generated, 'info');
  });

  makePicture.addEventListener('click', () => {
    if (controller || makePicture.disabled) return;
    made = undefined;
    const code = generateCode();
    input.value = code;
    setVisible(true);
    failure.textContent = '';
    password.setMessage('');
    makePicture.disabled = true;
    writePicture({ kind: 'drop', code })
      .then(
        (png) => {
          if (input.value !== code) return; // the field changed meanwhile
          made = {
            code,
            name: pictureFileName(new Date()),
            blob: new Blob([png], { type: 'image/png' }),
          };
          saveBlob(made.blob, made.name);
          form.requestSubmit();
        },
        () => password.setMessage(strings.pictureMakeFailed),
      )
      .finally(() => {
        makePicture.disabled = controller !== undefined;
      });
  });

  /** Opens the drop a picture holds; anything else stays in the page, with a word on why. */
  const usePictureFile = (file: File): void => {
    if (controller) return;
    failure.textContent = '';
    password.setMessage(strings.pictureReading, 'info');
    readPictureFile(file).then(
      (result) => {
        if (controller) return; // a drop is opening already
        const problem = pictureFileProblem(result);
        if (problem !== null) password.setMessage(problem);
        else if (result.kind === 'key') password.setMessage(strings.pictureIsKey);
        else if (result.kind !== 'drop') password.setMessage(strings.pictureNoDrop);
        else {
          made = undefined;
          input.value = result.password;
          password.setMessage('');
          form.requestSubmit();
        }
      },
      () => password.setMessage(strings.pictureUnreadable),
    );
  };
  const picker = pictureFileInput(usePictureFile);
  usePicture.addEventListener('click', () => picker.click());

  copy.addEventListener('click', () => {
    const text = input.value.trim();
    if (text === '') return;
    navigator.clipboard.writeText(text).then(
      () => toast(strings.copied, 'success'),
      () => toast(strings.copyFailed, 'error'),
    );
  });

  input.addEventListener('input', () => {
    made = undefined;
    password.setMessage('');
    failure.textContent = '';
  });

  let controller: AbortController | undefined;

  const renderSteps = (states: Readonly<Record<StepName, StepState>>): void => {
    setChildren(
      steps,
      ...(Object.keys(STEP_LABELS) as StepName[]).map((name) => {
        const state = states[name];
        const marker =
          state === 'done' ? icons.check() : state === 'active' ? spinner() : h('span', {});
        return h(
          'li',
          { class: 'step', 'data-state': state, 'data-step': name },
          h('span', { class: 'step-marker' }, marker),
          STEP_LABELS[name],
        );
      }),
    );
  };

  const setOpening = (opening: boolean): void => {
    setBusy(open, opening, strings.opening);
    generate.disabled = opening;
    makePicture.disabled = opening;
    usePicture.disabled = opening;
    input.readOnly = opening;
    cancel.hidden = !opening;
    steps.hidden = !opening;
  };

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (controller) return;
    failure.textContent = '';
    const check = checkPassword(input.value);
    if (!check.ok) {
      const messages = {
        EMPTY: strings.passwordEmpty,
        TOO_SHORT: strings.passwordTooShort,
        TOO_LONG: strings.passwordTooLong,
        TOO_WEAK: strings.passwordTooWeak,
      } as const;
      password.setMessage(messages[check.reason]);
      input.focus();
      return;
    }

    const states: Record<StepName, StepState> = {
      keys: 'active',
      pow: 'active',
      session: 'pending',
    };
    renderSteps(states);
    setOpening(true);
    const picture = made?.code === check.password ? made : undefined;
    const current = new AbortController();
    controller = current;
    DropSession.open(options.api, options.config, check.password, {
      solvePow: solvePowInWorker,
      signal: current.signal,
      onStep: (step) => {
        states[step] = 'done';
        if (states.keys === 'done' && states.pow === 'done') states.session = 'active';
        renderSteps(states);
      },
    }).then(
      (session) => {
        if (current.signal.aborted) return; // cancelled: the UI was already reset
        controller = undefined;
        options.onOpen(session, picture);
      },
      (err: unknown) => {
        if (current.signal.aborted) return;
        controller = undefined;
        setOpening(false);
        failure.textContent = messageFor(err);
      },
    );
  });

  cancel.addEventListener('click', () => {
    controller?.abort();
    controller = undefined;
    setOpening(false);
    input.focus();
  });

  const view = h(
    'section',
    { class: 'card stack', 'aria-labelledby': 'unlock-title', 'data-view': 'unlock' },
    h(
      'div',
      {},
      h('h2', { class: 'card-title', id: 'unlock-title' }, strings.unlockTitle),
      h('p', { class: 'muted' }, strings.unlockIntro),
    ),
    form,
    picker,
  );
  acceptDroppedFile(view, usePictureFile);
  return view;
}
