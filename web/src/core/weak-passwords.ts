/**
 * The strength floor for custom passwords (review L9). A copy of `drops/` is enough to test
 * password guesses offline (the KDF salt is public), so a drop is only as safe as its password.
 * This is no strength meter: it refuses what guessing tools try first. Long repeats, simple
 * sequences (the alphabet, digits, keyboard rows), and a short list of common passwords, also with
 * digits or symbols around them and with the usual letter swaps (p@ssw0rd). Generated codes never
 * get here.
 */

/** Runs typed as "random": checked forwards and backwards, wrapping around. */
const SEQUENCES: readonly string[] = [
  'abcdefghijklmnopqrstuvwxyz',
  '0123456789',
  'qwertyuiopasdfghjklzxcvbnm',
  'qwertzuiopasdfghjklyxcvbnm',
  'azertyuiopqsdfghjklmwxcvbn',
  '1qaz2wsx3edc4rfv5tgb6yhn7ujm8ik9ol0p',
  'абвгдеёжзийклмнопрстуфхцчшщъыьэюя',
  'йцукенгшщзхъфывапролджэячсмитьбю',
];

/**
 * Common passwords and the words people pad to 12 characters (`Summer2024!!`), lower case, without
 * spaces, after the swaps in `LEET`. Short on purpose: the floor stops the first guesses, and the
 * 12-character minimum does the rest.
 */
const COMMON: ReadonlySet<string> = new Set([
  'password',
  'passwort',
  'motdepasse',
  'contrasena',
  'contraseña',
  'senha',
  'parola',
  'haslo',
  'hasło',
  'salasana',
  'wachtwoord',
  'losenord',
  'adgangskode',
  'passord',
  'jelszo',
  'heslo',
  'sifre',
  'пароль',
  'mypassword',
  'newpassword',
  'yourpassword',
  'secretpassword',
  'supersecret',
  'topsecret',
  'mysecret',
  'secret',
  'confidential',
  'private',
  'security',
  'letmein',
  'letmeinplease',
  'welcome',
  'welcomehome',
  'iloveyou',
  'iloveyouforever',
  'loveyou',
  'lovely',
  'trustno',
  'trustme',
  'opensesame',
  'changeme',
  'changeit',
  'default',
  'admin',
  'administrator',
  'root',
  'login',
  'guest',
  'user',
  'test',
  'testing',
  'master',
  'hello',
  'helloworld',
  'whatever',
  'nothing',
  'freedom',
  'access',
  'qwerty',
  'qwertz',
  'azerty',
  'asdf',
  'zxcvbnm',
  'qazwsx',
  'zaqwsx',
  'dragon',
  'monkey',
  'shadow',
  'sunshine',
  'princess',
  'football',
  'baseball',
  'basketball',
  'soccer',
  'hockey',
  'superman',
  'batman',
  'spiderman',
  'starwars',
  'pokemon',
  'minecraft',
  'fortnite',
  'computer',
  'internet',
  'google',
  'facebook',
  'instagram',
  'linkedin',
  'apple',
  'samsung',
  'microsoft',
  'windows',
  'nintendo',
  'playstation',
  'mustang',
  'ferrari',
  'mercedes',
  'harley',
  'matrix',
  'maverick',
  'merlin',
  'hunter',
  'ranger',
  'killer',
  'michael',
  'jennifer',
  'jordan',
  'charlie',
  'thomas',
  'robert',
  'daniel',
  'ashley',
  'jessica',
  'liverpool',
  'chelsea',
  'arsenal',
  'barcelona',
  'cowboys',
  'summer',
  'winter',
  'spring',
  'autumn',
  'monday',
  'friday',
  'january',
  'flower',
  'purple',
  'orange',
  'banana',
  'chocolate',
  'cheese',
  'pepper',
  'ginger',
  'buster',
  'correcthorsebatterystaple',
  'deaddrop',
  'dropbox',
  'filedrop',
  'sharefiles',
  'myfiles',
  'files',
  'upload',
  'download',
]);

/** Letter swaps undone before the list is consulted. */
const LEET: Readonly<Record<string, string>> = {
  '0': 'o',
  '1': 'i',
  '3': 'e',
  '4': 'a',
  '5': 's',
  '7': 't',
  '8': 'b',
  '@': 'a',
  $: 's',
  '!': 'i',
};

/** Digits, punctuation, symbols and spaces: what gets padded around a word. */
const PADDING = /^[\p{N}\p{P}\p{S}\s]+|[\p{N}\p{P}\p{S}\s]+$/gu;
const SEPARATORS = /[\s._-]+/gu;

/** True if `password` (canonical, custom, at least 12 characters) is too easy to guess. */
export function isWeakPassword(password: string): boolean {
  const lower = password.toLowerCase();
  if (new Set(lower).size < 5) return true;
  if (isRepetition(lower) || isSequence(lower.replace(SEPARATORS, ''))) return true;

  const core = lower.replace(PADDING, '').replace(SEPARATORS, '');
  if (core === '') return false; // digits and symbols only: the rules above apply
  const unswapped = [...core].map((ch) => LEET[ch] ?? ch).join('');
  return (
    COMMON.has(core) ||
    COMMON.has(unswapped) ||
    isRepetition(core) ||
    ([...core].length >= 4 && isSequence(core))
  );
}

/** The same unit two or more times: `abcabcabc`, `hellohello`. */
function isRepetition(text: string): boolean {
  const chars = [...text];
  for (let unit = 1; unit <= chars.length / 2; unit++) {
    if (chars.length % unit !== 0) continue;
    if (chars.every((ch, i) => ch === chars[i % unit])) return true;
  }
  return false;
}

/** A run along one of `SEQUENCES`, forwards or backwards: `abcdef`, `987654`, `qwerty`. */
function isSequence(text: string): boolean {
  const length = [...text].length;
  if (length < 3) return false;
  return SEQUENCES.some((sequence) => {
    const chars = [...sequence];
    const laps = Math.ceil(length / chars.length) + 1;
    const forwards = chars.join('').repeat(laps);
    const backwards = chars.reverse().join('').repeat(laps);
    return forwards.includes(text) || backwards.includes(text);
  });
}
