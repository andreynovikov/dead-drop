/**
 * Spanish: says `tú`, and avoids regional words (`archivo`, not `fichero`). A drop is a `buzón`.
 * Drafted in M11; a native speaker reviews it before a release ships it.
 */

import { MAX_PICTURE_BYTES } from '../../../../shared/picture.ts';
import { formatBytes, formatDuration, formatNumber, formatPeriod } from '../../core/format.ts';
import type { Locale } from '../../core/locale.ts';
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from '../../core/password.ts';
import type { Messages, PluralName } from './en.ts';
import { isolate, type PluralForms, plural } from './text.ts';

const LOCALE: Locale = 'es';
const size = (bytes: number): string => formatBytes(bytes, LOCALE);
const duration = (ms: number): string => formatDuration(ms, LOCALE);
const num = (n: number): string => formatNumber(n, LOCALE);

const PLURALS: Readonly<Record<PluralName, PluralForms>> = {
  files: { one: '# archivo', many: '# de archivos', other: '# archivos' },
  deleteAllBody: {
    one: 'Se eliminará # archivo para todos los que tengan la contraseña. No se puede deshacer.',
    many: 'Se eliminarán # de archivos para todos los que tengan la contraseña. No se puede deshacer.',
    other:
      'Se eliminarán # archivos para todos los que tengan la contraseña. No se puede deshacer.',
  },
  deletedAll: {
    one: 'Se eliminó # archivo',
    many: 'Se eliminaron # de archivos',
    other: 'Se eliminaron # archivos',
  },
};
const count = (name: PluralName, n: number): string => plural(LOCALE, n, PLURALS[name]);

export const es = {
  plurals: PLURALS,

  appName: 'Dead Drop',
  tagline:
    'Intercambio de archivos anónimo y protegido con contraseña. Los archivos se cifran en tu navegador.',

  // ── Footer: the operator's details (M17), when the server gives them ──
  operatorRunBy: (name: string) => `Gestionado por ${isolate(name)}`,
  operatorPrivacy: 'Aviso de privacidad',
  operatorImprint: 'Aviso legal',
  operatorContact: 'Contacto',

  // ── Loading and fatal states ──
  loading: 'Cargando…',
  configFailedTitle: 'No se puede conectar con el servidor',
  configFailedBody: 'Comprueba tu conexión e inténtalo de nuevo.',
  retry: 'Reintentar',
  noCryptoTitle: 'Este navegador no puede cifrar archivos',
  noCryptoBody:
    'Dead Drop necesita la API Web Crypto, que los navegadores solo ofrecen a través de HTTPS. Abre esta página con https://.',

  // ── Unlock view ──
  unlockTitle: 'Abrir un buzón',
  unlockIntro:
    'Un buzón es un espacio privado que solo se identifica por su contraseña. Cualquiera que tenga la contraseña puede descargar lo que contiene.',
  passwordLabel: 'Contraseña',
  passwordHint:
    'Para crear un buzón nuevo, genera un código o una imagen. Para abrir uno, escribe su contraseña o usa su imagen.',
  passwordPlaceholder: 'p. ej. 7KQ2-M9XA-PLWN-R4TD-H3VE',
  generate: 'Generar',
  generated:
    'Código nuevo generado. Compártelo solo con las personas que deban recibir los archivos.',
  copyPassword: 'Copiar contraseña',
  copied: 'Contraseña copiada',
  copyFailed: 'No se pudo copiar. Selecciona la contraseña y cópiala a mano.',
  showPassword: 'Mostrar contraseña',
  passwordEmpty: 'Escribe la contraseña del buzón o genera un código para uno nuevo.',
  passwordTooShort: `Las contraseñas propias necesitan al menos ${num(MIN_PASSWORD_LENGTH)} caracteres. También puedes generar un código.`,
  passwordTooLong: `Esa contraseña es demasiado larga (como máximo ${num(MAX_PASSWORD_LENGTH)} caracteres).`,
  passwordTooWeak:
    'Esa contraseña es demasiado fácil de adivinar: nada de repeticiones, secuencias como «abcd» o «1234» ni contraseñas comunes. También puedes generar un código.',
  openDrop: 'Abrir buzón',
  opening: 'Abriendo…',
  cancel: 'Cancelar',
  stepKeys: 'Derivando las claves de la contraseña',
  stepPow: 'Resolviendo el desafío antiabuso',
  stepSession: 'Abriendo el buzón',

  // ── Pictures (M12) ──
  makePicture: 'Imagen',
  usePicture: 'Usar una imagen',
  pictureReading: 'Leyendo la imagen…',
  pictureIsKey:
    'Esta imagen es una clave de subida: las imágenes de clave son verticales y grises. Abre primero un buzón y úsala después como clave de subida.',
  pictureNoDrop:
    'Esta imagen no abre ningún buzón. Las imágenes de buzón son cuadradas y de colores, y una copia recortada o editada no se puede leer.',
  pictureIsDrop:
    'Esa imagen abre un buzón: las imágenes de buzón son cuadradas y de colores. No es una clave de subida y no se envió nada.',
  pictureNoKey:
    'Esta imagen no es una clave de subida. Las imágenes de clave son verticales y grises, y una copia recortada o editada no se puede leer.',
  pictureNotImage: 'Ese archivo no es una imagen.',
  pictureTooLarge: `Esa imagen es demasiado grande (como máximo ${size(MAX_PICTURE_BYTES)}).`,
  pictureUnreadable:
    'Este navegador no puede abrir esa imagen. Prueba con una copia en PNG o JPEG.',
  pictureMakeFailed: 'Este navegador no pudo crear la imagen. Genera un código en su lugar.',
  // Modo encubierto (M13): lo que abre una imagen de clave.
  senderTitle: 'Enviar archivos',
  senderIntro:
    'Crea una imagen de buzón y sube archivos a su buzón. Envía la imagen a quien deba recibirlos: al elegirla en esta página se abre el buzón.',
  senderMiss:
    'Si al elegir la imagen solo se comprime, su buzón está vacío o ha caducado, o la imagen se recortó o se editó.',
  newDropPicture: 'Nueva imagen de buzón',
  useDropPicture: 'Usar una imagen de buzón',
  pictureSavedTitle: 'Imagen del buzón guardada',
  pictureSavedAs: (name: string) =>
    `Se guardó como «${isolate(name)}». Envíala como foto o como archivo, pero sin recortarla.`,
  pictureIsSecret:
    'La imagen es la contraseña: cualquiera que la tenga y conozca este sitio puede abrir el buzón, también si le llega por un chat de grupo o por una copia de seguridad de fotos.',
  pictureCode: 'Su código, por si la imagen no sirve',

  // ── Drop view ──
  dropTitle: 'Tu buzón',
  dropUsage: (files: number, bytes: number, maxFiles: number) =>
    `${count('files', files)} · ${size(bytes)} · hasta ${count('files', maxFiles)}`,
  lock: 'Bloquear',
  lockTitle: '¿Bloquear este buzón?',
  lockBusy: 'Se cancelarán las subidas y descargas en curso.',
  lockConfirm: 'Bloquear y cancelar',
  locked: 'Buzón bloqueado. Sus claves se borraron de esta página.',
  lockedIdle: (minutes: number) =>
    `Buzón bloqueado tras ${formatPeriod(minutes * 60, LOCALE)} sin uso. Sus claves se borraron de esta página.`,

  // ── File list ──
  filesTitle: 'Archivos',
  refresh: 'Actualizar',
  refreshList: 'Actualizar la lista de archivos',
  noFiles:
    'Todavía no hay archivos. Los archivos subidos aparecen aquí para todos los que tengan la contraseña.',
  unreadableName: '(no se puede descifrar el nombre)',
  fileSize: size,
  expiresIn: (ms: number) => `caduca en ${duration(ms)}`,
  refreshFailed: 'No se pudo actualizar la lista. Reintentando…',
  burnBadge: 'Se elimina al descargarlo',
  keepBadge: 'Se guarda hasta que caduque',
  download: 'Descargar',
  downloadFile: (name: string) => `Descargar ${name}`,
  cancelDownload: (name: string) => `Cancelar la descarga: ${name}`,
  deleteFile: (name: string) => `Eliminar ${name}`,
  saveAgainFile: (name: string) => `Guardar ${name} de nuevo`,
  dismissFile: (name: string) => `Descartar ${name}`,
  saveAgain: 'Guardar de nuevo',
  keptOnPage:
    'Se eliminó del buzón. Queda una copia en esta página hasta que la descartes, por si no se guardó.',
  downloadAll: 'Descargar todo',
  stopDownloads: 'Detener descargas',
  deleteAll: 'Eliminar todo',
  downloadStarting: 'Descifrando…',
  downloadProgress: (received: number, total: number) => `${size(received)} de ${size(total)}`,
  downloaded: 'Descargado',
  downloadedBurned: (name: string) => `Se descargó «${isolate(name)}». Se eliminó del buzón.`,
  downloadCancelled: 'Cancelada',
  downloadEndedByBrowser:
    'El navegador detuvo esta descarga, así que el archivo sigue en el buzón. Si no la cancelaste, puede que el navegador esté bloqueando las descargas de este sitio: permite las «Descargas automáticas» para este sitio en su configuración.',
  downloadStalled:
    'Tu navegador dejó de guardar el archivo, así que se conservó en el buzón. Inténtalo de nuevo.',
  blobWarnTitle: 'Descarga grande',
  blobWarnBody: (bytes: number) =>
    `Este navegador tiene que mantener todo el archivo (${size(bytes)}) en memoria antes de guardarlo. En teléfonos y equipos antiguos, los archivos grandes pueden fallar.`,
  blobWarnConfirm: 'Descargar de todos modos',
  deleteTitle: (name: string) => `¿Eliminar «${isolate(name)}»?`,
  deleteBody: 'Lo perderán todos los que tengan la contraseña. No se puede deshacer.',
  deleteConfirm: 'Eliminar',
  deleteAllTitle: '¿Eliminar todos los archivos?',
  deleteAllBody: (files: number) => count('deleteAllBody', files),
  deleteAllConfirm: 'Eliminar todo',
  deleteKeyHint: 'Para eliminar se necesita una clave de subida, igual que para subir.',
  deleteKeyNeeded: 'Escribe una clave de subida para eliminar.',
  deleted: (name: string) => `Se eliminó «${isolate(name)}»`,
  deletedAll: (files: number) => count('deletedAll', files),

  // ── Upload area ──
  uploadTitle: 'Subir archivos',
  uploadsClosedTitle: 'Las subidas están cerradas',
  uploadsClosedBody:
    'Este servidor no acepta subidas en este momento. Aún puedes descargar archivos de este buzón.',
  keyLabel: 'Clave de subida',
  keyHint:
    'Para subir archivos hace falta una clave del administrador del servidor. Para descargar, no.',
  keyPlaceholder: 'ddk_…',
  keyChecking: 'Comprobando la clave…',
  keyIsDropCode: 'Eso es una contraseña de buzón, no una clave de subida. No se envió.',
  keyMalformed: 'Eso no es una clave de subida: las claves empiezan por «ddk_». No se envió.',
  keyOk: (remaining: number) => `Clave aceptada · hasta ${size(remaining)} más`,
  keyNeeded: 'Escribe tu clave de subida para subir archivos.',
  forgetKey: 'Olvidar clave',
  keyForgotten: 'Este dispositivo olvidó la clave de subida.',
  ttlLabel: 'Eliminar tras',
  ttlOption: (seconds: number) => formatPeriod(seconds, LOCALE),
  burnLabel: 'Eliminar tras la primera descarga',
  burnHint: 'Si nadie lo descarga, se elimina igualmente al caducar.',
  dropzone: 'Suelta los archivos aquí',
  dropzoneOr: 'o',
  browse: 'Elegir archivos',
  maxFileSize: (bytes: number) => `Hasta ${size(bytes)} por archivo`,
  uploadQueued: 'En espera…',
  uploadPreparing: 'Cifrando…',
  uploadProgress: (sent: number, total: number) => `${size(sent)} de ${size(total)}`,
  uploadDone: 'Subido',
  uploadCancelled: 'Cancelada',
  uploadPaused: 'Se perdió la conexión. En pausa: continuará cuando vuelvas a estar en línea.',
  uploadResuming: 'Reanudando…',
  retryUpload: (name: string) => `Reintentar la subida: ${name}`,
  cancelUpload: (name: string) => `Cancelar la subida: ${name}`,
  leaveWarning: 'Todavía hay subidas en curso. Si sales, se cancelarán.',

  // ── Errors (codes from shared/contract.ts and the client) ──
  errors: {
    BAD_REQUEST: 'El servidor rechazó la solicitud.',
    POW_INVALID: 'Falló la comprobación antiabuso. Inténtalo de nuevo.',
    TTL_INVALID: 'Ese plazo de caducidad no está permitido.',
    BAD_CHUNK: 'Se rechazó una parte del archivo. Inténtalo de nuevo.',
    TICKET_INVALID: 'Tu sesión caducó. Abre el buzón de nuevo.',
    KEY_REQUIRED: 'Para esto hace falta una clave de subida.',
    UPLOADS_DISABLED: 'Las subidas están cerradas en este servidor.',
    KEY_INVALID: 'Esta clave de subida no es válida.',
    KEY_EXPIRED: 'Esta clave de subida caducó.',
    NOT_FOUND: 'Este archivo ya no existe.',
    METHOD_NOT_ALLOWED: 'El servidor rechazó la solicitud.',
    QUOTA_DROP_BYTES: 'Este buzón está lleno.',
    QUOTA_DROP_FILES: 'Este buzón alcanzó su límite de archivos.',
    QUOTA_KEY_LIVE: 'Esta clave de subida ya tiene demasiado almacenado. Elimina algo primero.',
    UPLOAD_INCOMPLETE: 'La subida no terminó. Inténtalo de nuevo.',
    GONE: 'Este archivo caducó o ya se descargó.',
    PAYLOAD_TOO_LARGE: 'La solicitud era demasiado grande.',
    QUOTA_FILE_SIZE: 'Este archivo es más grande de lo que permite el servidor.',
    RATE_LIMITED: 'Demasiados intentos. Espera un rato y vuelve a intentarlo.',
    QUOTA_KEY_DAILY: 'Se agotó el volumen diario de esta clave de subida.',
    INTERNAL: 'El servidor tuvo un problema. Inténtalo de nuevo.',
    QUOTA_GLOBAL: 'El servidor está lleno en este momento.',
    DISK_LOW: 'Al servidor se le está acabando el espacio.',
    NETWORK: 'Problema de conexión. Comprueba tu red e inténtalo de nuevo.',
    UNEXPECTED: 'El servidor envió una respuesta inesperada.',
  },
  cryptoErrors: {
    BAD_PARAMS: 'No se pudo procesar el archivo.',
    BAD_LENGTH: 'El archivo está dañado: una parte tiene un tamaño incorrecto.',
    BAD_META: 'Los datos del archivo están dañados.',
    DECRYPT_FAILED: 'El archivo está dañado o fue manipulado. No se guardó nada.',
  },
  rateLimitedFor: (seconds: number) =>
    `Demasiados intentos. Vuelve a intentarlo en ${duration(seconds * 1000)}.`,
  unknownError: 'Algo salió mal. Inténtalo de nuevo.',
  dismiss: 'Cerrar',
} satisfies Messages;
