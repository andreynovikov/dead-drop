/**
 * Russian: says `вы`. A drop is a `тайник`; uploading is `загрузка`, downloading `скачивание`.
 * Drafted in M11; a native speaker reviews it before a release ships it.
 */

import { MAX_PICTURE_BYTES } from '../../../../shared/picture.ts';
import { formatBytes, formatDuration, formatNumber, formatPeriod } from '../../core/format.ts';
import type { Locale } from '../../core/locale.ts';
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from '../../core/password.ts';
import type { Messages, PluralName } from './en.ts';
import { isolate, type PluralForms, plural } from './text.ts';

const LOCALE: Locale = 'ru';
const size = (bytes: number): string => formatBytes(bytes, LOCALE);
const duration = (ms: number): string => formatDuration(ms, LOCALE);
const num = (n: number): string => formatNumber(n, LOCALE);

const PLURALS: Readonly<Record<PluralName, PluralForms>> = {
  files: { one: '# файл', few: '# файла', many: '# файлов', other: '# файла' },
  deleteAllBody: {
    one: 'У всех, кто знает пароль, будет удалён # файл. Это нельзя отменить.',
    few: 'У всех, кто знает пароль, будут удалены # файла. Это нельзя отменить.',
    many: 'У всех, кто знает пароль, будут удалены # файлов. Это нельзя отменить.',
    other: 'У всех, кто знает пароль, будут удалены # файла. Это нельзя отменить.',
  },
  deletedAll: {
    one: 'Удалён # файл',
    few: 'Удалено # файла',
    many: 'Удалено # файлов',
    other: 'Удалено # файла',
  },
};
const count = (name: PluralName, n: number): string => plural(LOCALE, n, PLURALS[name]);

export const ru = {
  plurals: PLURALS,

  appName: 'Dead Drop',
  tagline: 'Анонимный обмен файлами по паролю. Файлы шифруются прямо в вашем браузере.',

  // ── Footer: the operator's details (M17), when the server gives them ──
  operatorRunBy: (name: string) => `Оператор: ${isolate(name)}`,
  operatorPrivacy: 'Политика конфиденциальности',
  operatorImprint: 'Выходные данные',
  operatorContact: 'Контакты',

  // ── Loading and fatal states ──
  loading: 'Загрузка…',
  configFailedTitle: 'Нет связи с сервером',
  configFailedBody: 'Проверьте подключение и попробуйте ещё раз.',
  retry: 'Повторить',
  noCryptoTitle: 'Этот браузер не может шифровать файлы',
  noCryptoBody:
    'Для работы Dead Drop нужен Web Crypto API, а браузеры дают его только по HTTPS. Откройте эту страницу по https://.',

  // ── Unlock view ──
  unlockTitle: 'Открыть тайник',
  unlockIntro:
    'Тайник — это закрытое хранилище, доступное только по паролю. Любой, у кого есть пароль, может скачать то, что в нём лежит.',
  passwordLabel: 'Пароль',
  passwordHint:
    'Чтобы завести новый тайник, создайте код или картинку. Чтобы открыть тайник, введите его пароль или выберите его картинку.',
  passwordPlaceholder: 'напр. 7KQ2-M9XA-PLWN-R4TD-H3VE',
  generate: 'Создать код',
  generated: 'Новый код создан. Сообщите его только тем, кто должен получить файлы.',
  copyPassword: 'Скопировать пароль',
  copied: 'Пароль скопирован',
  copyFailed: 'Не удалось скопировать. Выделите пароль и скопируйте его вручную.',
  showPassword: 'Показать пароль',
  passwordEmpty: 'Введите пароль тайника или создайте код для нового.',
  passwordTooShort: `Свой пароль должен быть не короче ${num(MIN_PASSWORD_LENGTH)} символов. Или создайте код.`,
  passwordTooLong: `Пароль слишком длинный (не больше ${num(MAX_PASSWORD_LENGTH)} символов).`,
  passwordTooWeak:
    'Этот пароль слишком легко угадать: никаких повторов, последовательностей вроде «abcd» или «1234» и распространённых паролей. Или создайте код.',
  openDrop: 'Открыть тайник',
  opening: 'Открываем…',
  cancel: 'Отмена',
  stepKeys: 'Вычисляем ключи из пароля',
  stepPow: 'Решаем задачу защиты от злоупотреблений',
  stepSession: 'Открываем тайник',

  // ── Pictures (M12) ──
  makePicture: 'Картинка',
  usePicture: 'Выбрать картинку',
  pictureReading: 'Читаем картинку…',
  pictureIsKey:
    'Эта картинка — ключ загрузки: картинки ключей вертикальные и серые. Сначала откройте тайник, затем выберите её как ключ загрузки.',
  pictureNoDrop:
    'Эта картинка не открывает тайник. Картинки тайников квадратные и цветные, а обрезанную или изменённую копию прочитать нельзя.',
  pictureIsDrop:
    'Эта картинка открывает тайник: картинки тайников квадратные и цветные. Это не ключ загрузки, ничего не отправлено.',
  pictureNoKey:
    'Эта картинка не ключ загрузки. Картинки ключей вертикальные и серые, а обрезанную или изменённую копию прочитать нельзя.',
  pictureNotImage: 'Этот файл — не картинка.',
  pictureTooLarge: `Картинка слишком большая (не больше ${size(MAX_PICTURE_BYTES)}).`,
  pictureUnreadable: 'Этот браузер не может открыть картинку. Попробуйте копию в PNG или JPEG.',
  pictureMakeFailed: 'Этому браузеру не удалось создать картинку. Создайте код.',
  // Режим прикрытия (M13): что открывает картинка ключа.
  senderTitle: 'Отправить файлы',
  senderIntro:
    'Создайте картинку тайника и загрузите файлы в её тайник. Отправьте картинку тому, кто должен их получить: если выбрать её на этой странице, откроется тайник.',
  senderMiss:
    'Если после выбора картинки страница её просто сжимает, тайник пуст или истёк, либо картинку обрезали или изменили.',
  newDropPicture: 'Новая картинка тайника',
  useDropPicture: 'Выбрать картинку тайника',
  pictureSavedTitle: 'Картинка тайника сохранена',
  pictureSavedAs: (name: string) =>
    `Сохранена как «${isolate(name)}». Отправляйте её как фото или как файл, но не обрезайте.`,
  pictureIsSecret:
    'Картинка и есть пароль: любой, у кого она есть и кто знает этот сайт, может открыть тайник, даже если она попала к нему через групповой чат или резервную копию фотографий.',
  pictureCode: 'Код тайника, если картинка не подойдёт',

  // ── Drop view ──
  dropTitle: 'Ваш тайник',
  dropUsage: (files: number, bytes: number, maxFiles: number) =>
    `${count('files', files)} · ${size(bytes)} · максимум ${count('files', maxFiles)}`,
  lock: 'Запереть',
  lockTitle: 'Запереть тайник?',
  lockBusy: 'Незавершённые загрузки и скачивания будут отменены.',
  lockConfirm: 'Запереть и отменить',
  locked: 'Тайник заперт. Его ключи удалены с этой страницы.',
  lockedIdle: (minutes: number) =>
    `Тайник заперт: им не пользовались ${formatPeriod(minutes * 60, LOCALE)}. Его ключи удалены с этой страницы.`,

  // ── File list ──
  filesTitle: 'Файлы',
  refresh: 'Обновить',
  refreshList: 'Обновить список файлов',
  noFiles: 'Файлов пока нет. Загруженные файлы появятся здесь у всех, кто знает пароль.',
  unreadableName: '(не удалось расшифровать имя)',
  fileSize: size,
  expiresIn: (ms: number) => `удалится через ${duration(ms)}`,
  refreshFailed: 'Не удалось обновить список. Пробуем ещё раз…',
  burnBadge: 'Удаляется после скачивания',
  keepBadge: 'Хранится до конца срока',
  download: 'Скачать',
  downloadFile: (name: string) => `Скачать ${name}`,
  cancelDownload: (name: string) => `Отменить скачивание: ${name}`,
  deleteFile: (name: string) => `Удалить ${name}`,
  saveAgainFile: (name: string) => `Сохранить ${name} ещё раз`,
  dismissFile: (name: string) => `Убрать ${name}`,
  saveAgain: 'Сохранить ещё раз',
  keptOnPage:
    'Удалён из тайника. Копия останется на этой странице, пока вы её не уберёте, — на случай, если файл не сохранился.',
  downloadAll: 'Скачать все',
  stopDownloads: 'Остановить',
  deleteAll: 'Удалить все',
  downloadStarting: 'Расшифровка…',
  downloadProgress: (received: number, total: number) => `${size(received)} из ${size(total)}`,
  downloaded: 'Скачан',
  downloadedBurned: (name: string) => `Файл «${isolate(name)}» скачан и удалён из тайника.`,
  downloadCancelled: 'Отменено',
  downloadEndedByBrowser:
    'Браузер остановил скачивание, поэтому файл остался в тайнике. Если вы его не отменяли, браузер, возможно, блокирует скачивание с этого сайта: разрешите для него «Автоматическое скачивание» в настройках браузера.',
  downloadStalled:
    'Браузер перестал сохранять файл, поэтому он остался в тайнике. Попробуйте ещё раз.',
  blobWarnTitle: 'Большой файл',
  blobWarnBody: (bytes: number) =>
    `Этому браузеру нужно держать весь файл (${size(bytes)}) в памяти, прежде чем сохранить его. На телефонах и старых устройствах большие файлы могут не скачаться.`,
  blobWarnConfirm: 'Всё равно скачать',
  deleteTitle: (name: string) => `Удалить «${isolate(name)}»?`,
  deleteBody: 'Файл пропадёт у всех, кто знает пароль. Это нельзя отменить.',
  deleteConfirm: 'Удалить',
  deleteAllTitle: 'Удалить все файлы?',
  deleteAllBody: (files: number) => count('deleteAllBody', files),
  deleteAllConfirm: 'Удалить все',
  deleteKeyHint: 'Для удаления нужен ключ загрузки, как и для загрузки.',
  deleteKeyNeeded: 'Введите ключ загрузки, чтобы удалить.',
  deleted: (name: string) => `Файл «${isolate(name)}» удалён`,
  deletedAll: (files: number) => count('deletedAll', files),

  // ── Upload area ──
  uploadTitle: 'Загрузка файлов',
  uploadsClosedTitle: 'Загрузка закрыта',
  uploadsClosedBody:
    'Сейчас этот сервер не принимает файлы. Скачивать файлы из тайника по-прежнему можно.',
  keyLabel: 'Ключ загрузки',
  keyHint: 'Для загрузки нужен ключ от администратора сервера. Для скачивания — нет.',
  keyPlaceholder: 'ddk_…',
  keyChecking: 'Проверяем ключ…',
  keyIsDropCode: 'Это пароль тайника, а не ключ загрузки. Он не был отправлен.',
  keyMalformed: 'Это не ключ загрузки: ключи начинаются с «ddk_». Он не был отправлен.',
  keyOk: (remaining: number) => `Ключ принят · можно загрузить ещё ${size(remaining)}`,
  keyNeeded: 'Введите ключ загрузки, чтобы загружать файлы.',
  forgetKey: 'Забыть ключ',
  keyForgotten: 'Ключ загрузки удалён с этого устройства.',
  ttlLabel: 'Удалить через',
  ttlOption: (seconds: number) => formatPeriod(seconds, LOCALE),
  burnLabel: 'Удалить после первого скачивания',
  burnHint: 'Если файл никто не скачает, он всё равно удалится в конце срока.',
  dropzone: 'Перетащите файлы сюда',
  dropzoneOr: 'или',
  browse: 'Выбрать файлы',
  maxFileSize: (bytes: number) => `До ${size(bytes)} на файл`,
  uploadQueued: 'В очереди…',
  uploadPreparing: 'Шифрование…',
  uploadProgress: (sent: number, total: number) => `${size(sent)} из ${size(total)}`,
  uploadDone: 'Загружен',
  uploadCancelled: 'Отменено',
  uploadPaused: 'Связь потеряна. Пауза: загрузка продолжится, когда сеть вернётся.',
  uploadResuming: 'Продолжаем…',
  retryUpload: (name: string) => `Повторить загрузку: ${name}`,
  cancelUpload: (name: string) => `Отменить загрузку: ${name}`,
  leaveWarning: 'Загрузка ещё идёт. Если уйти со страницы, она отменится.',

  // ── Errors (codes from shared/contract.ts and the client) ──
  errors: {
    BAD_REQUEST: 'Сервер отклонил запрос.',
    POW_INVALID: 'Проверка защиты от злоупотреблений не пройдена. Попробуйте ещё раз.',
    TTL_INVALID: 'Такой срок хранения не разрешён.',
    BAD_CHUNK: 'Часть файла была отклонена. Попробуйте ещё раз.',
    TICKET_INVALID: 'Сеанс истёк. Откройте тайник заново.',
    KEY_REQUIRED: 'Для этого нужен ключ загрузки.',
    UPLOADS_DISABLED: 'На этом сервере загрузка закрыта.',
    KEY_INVALID: 'Этот ключ загрузки недействителен.',
    KEY_EXPIRED: 'Срок действия этого ключа загрузки истёк.',
    NOT_FOUND: 'Этого файла больше нет.',
    METHOD_NOT_ALLOWED: 'Сервер отклонил запрос.',
    QUOTA_DROP_BYTES: 'Тайник заполнен.',
    QUOTA_DROP_FILES: 'В тайнике уже максимальное число файлов.',
    QUOTA_KEY_LIVE:
      'По этому ключу загрузки уже хранится слишком много. Сначала удалите что-нибудь.',
    UPLOAD_INCOMPLETE: 'Загрузка не завершилась. Попробуйте ещё раз.',
    GONE: 'Срок хранения файла истёк, или его уже скачали.',
    PAYLOAD_TOO_LARGE: 'Запрос слишком большой.',
    QUOTA_FILE_SIZE: 'Файл больше, чем разрешает сервер.',
    RATE_LIMITED: 'Слишком много попыток. Подождите немного и попробуйте снова.',
    QUOTA_KEY_DAILY: 'Дневной объём этого ключа загрузки исчерпан.',
    INTERNAL: 'На сервере произошла ошибка. Попробуйте ещё раз.',
    QUOTA_GLOBAL: 'Сервер сейчас заполнен.',
    DISK_LOW: 'На сервере заканчивается место.',
    NETWORK: 'Проблема с подключением. Проверьте сеть и попробуйте ещё раз.',
    UNEXPECTED: 'Сервер прислал неожиданный ответ.',
  },
  cryptoErrors: {
    BAD_PARAMS: 'Не удалось обработать файл.',
    BAD_LENGTH: 'Файл повреждён: у одной из частей неверный размер.',
    BAD_META: 'Сведения о файле повреждены.',
    DECRYPT_FAILED: 'Файл повреждён или изменён. Ничего не сохранено.',
  },
  rateLimitedFor: (seconds: number) =>
    `Слишком много попыток. Попробуйте снова через ${duration(seconds * 1000)}.`,
  unknownError: 'Что-то пошло не так. Попробуйте ещё раз.',
  dismiss: 'Закрыть',
} satisfies Messages;
