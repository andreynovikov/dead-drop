/**
 * Arabic (Modern Standard Arabic), written right to left. Prefers verbal nouns (`تنزيل`, `حذف`)
 * and `يُرجى` / `يمكنك` to gendered imperatives. A drop is a `صندوق`. Latin text that ends a
 * sentence (`https://`) is isolated, or its slashes would drift to the other side of the period.
 * Drafted in M11; a native speaker reviews it before a release ships it.
 */

import { MAX_PICTURE_BYTES } from '../../../../shared/picture.ts';
import { formatBytes, formatDuration, formatNumber, formatPeriod } from '../../core/format.ts';
import type { Locale } from '../../core/locale.ts';
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from '../../core/password.ts';
import type { Messages, PluralName } from './en.ts';
import { isolate, type PluralForms, plural } from './text.ts';

const LOCALE: Locale = 'ar';
const size = (bytes: number): string => formatBytes(bytes, LOCALE);
const duration = (ms: number): string => formatDuration(ms, LOCALE);
const num = (n: number): string => formatNumber(n, LOCALE);

/** Six forms: zero, one and two take no numeral; 3–10 a plural, 11–99 an accusative singular. */
const PLURALS: Readonly<Record<PluralName, PluralForms>> = {
  files: {
    zero: 'لا ملفات',
    one: 'ملف واحد',
    two: 'ملفان',
    few: '# ملفات',
    many: '# ملفًا',
    other: '# ملف',
  },
  deleteAllBody: {
    zero: 'لا توجد ملفات لحذفها.',
    one: 'سيُحذف ملف واحد لدى كل من يعرف كلمة المرور. لا يمكن التراجع عن ذلك.',
    two: 'سيُحذف ملفان لدى كل من يعرف كلمة المرور. لا يمكن التراجع عن ذلك.',
    few: 'ستُحذف # ملفات لدى كل من يعرف كلمة المرور. لا يمكن التراجع عن ذلك.',
    many: 'سيُحذف # ملفًا لدى كل من يعرف كلمة المرور. لا يمكن التراجع عن ذلك.',
    other: 'سيُحذف # ملف لدى كل من يعرف كلمة المرور. لا يمكن التراجع عن ذلك.',
  },
  deletedAll: {
    zero: 'لم يُحذف أي ملف',
    one: 'تم حذف ملف واحد',
    two: 'تم حذف ملفين',
    few: 'تم حذف # ملفات',
    many: 'تم حذف # ملفًا',
    other: 'تم حذف # ملف',
  },
};
const count = (name: PluralName, n: number): string => plural(LOCALE, n, PLURALS[name]);

export const ar = {
  plurals: PLURALS,

  appName: 'Dead Drop',
  tagline: 'تبادل ملفات مجهول الهوية ومحمي بكلمة مرور. تُشفَّر الملفات في متصفحك.',

  // ── Footer: the operator's details (M17), when the server gives them ──
  operatorRunBy: (name: string) => `يديره ${isolate(name)}`,
  operatorPrivacy: 'إشعار الخصوصية',
  operatorImprint: 'بيانات الناشر',
  operatorContact: 'التواصل',

  // ── Loading and fatal states ──
  loading: 'جارٍ التحميل…',
  configFailedTitle: 'تعذّر الاتصال بالخادم',
  configFailedBody: 'يُرجى التحقق من الاتصال ثم إعادة المحاولة.',
  retry: 'إعادة المحاولة',
  noCryptoTitle: 'لا يستطيع هذا المتصفح تشفير الملفات',
  noCryptoBody: `يحتاج Dead Drop إلى واجهة Web Crypto API، ولا تتيحها المتصفحات إلا عبر HTTPS. يُرجى فتح هذه الصفحة عبر ${isolate('https://')}.`,

  // ── Unlock view ──
  unlockTitle: 'فتح صندوق',
  unlockIntro:
    'الصندوق مساحة خاصة لا يُعرف إلا بكلمة مروره. يمكن لكل من يعرف كلمة المرور تنزيل ما فيه.',
  passwordLabel: 'كلمة المرور',
  passwordHint:
    'لبدء صندوق جديد، يمكنك إنشاء رمز أو صورة. ولفتح صندوق، يمكنك إدخال كلمة مروره أو استخدام صورته.',
  passwordPlaceholder: `مثال: ${isolate('7KQ2-M9XA-PLWN-R4TD-H3VE')}`,
  generate: 'إنشاء رمز',
  generated: 'تم إنشاء رمز جديد. يُنصح بمشاركته فقط مع من ينبغي أن يتلقوا الملفات.',
  copyPassword: 'نسخ كلمة المرور',
  copied: 'تم نسخ كلمة المرور',
  copyFailed: 'تعذّر النسخ. يمكنك تحديد كلمة المرور ونسخها يدويًا.',
  showPassword: 'إظهار كلمة المرور',
  passwordEmpty: 'يُرجى إدخال كلمة مرور الصندوق، أو إنشاء رمز لصندوق جديد.',
  passwordTooShort: `تحتاج كلمة المرور المخصّصة إلى ${num(MIN_PASSWORD_LENGTH)} حرفًا على الأقل. أو يمكنك إنشاء رمز.`,
  passwordTooLong: `كلمة المرور هذه طويلة جدًا (${num(MAX_PASSWORD_LENGTH)} حرفًا كحد أقصى).`,
  passwordTooWeak:
    'كلمة المرور هذه سهلة التخمين: لا تُقبل التكرارات، ولا التسلسلات مثل «abcd» أو «1234»، ولا كلمات المرور الشائعة. أو يمكنك إنشاء رمز.',
  openDrop: 'فتح الصندوق',
  opening: 'جارٍ الفتح…',
  cancel: 'إلغاء',
  stepKeys: 'اشتقاق المفاتيح من كلمة المرور',
  stepPow: 'حلّ أحجية الحماية من إساءة الاستخدام',
  stepSession: 'فتح الصندوق',

  // ── Pictures (M12) ──
  makePicture: 'صورة',
  usePicture: 'استخدام صورة',
  pictureReading: 'جارٍ قراءة الصورة…',
  pictureIsKey:
    'هذه الصورة مفتاح رفع: صور المفاتيح طولية ورمادية. يُرجى فتح صندوق أولًا، ثم استخدامها مفتاحًا للرفع.',
  pictureNoDrop:
    'هذه الصورة لا تفتح أي صندوق. صور الصناديق مربعة وملوّنة، ولا يمكن قراءة نسخة مقصوصة أو معدَّلة.',
  pictureIsDrop:
    'هذه الصورة تفتح صندوقًا: صور الصناديق مربعة وملوّنة. وهي ليست مفتاح رفع، ولم يُرسَل شيء.',
  pictureNoKey:
    'هذه الصورة ليست مفتاح رفع. صور المفاتيح طولية ورمادية، ولا يمكن قراءة نسخة مقصوصة أو معدَّلة.',
  pictureNotImage: 'هذا الملف ليس صورة.',
  pictureTooLarge: `هذه الصورة كبيرة جدًا (${size(MAX_PICTURE_BYTES)} كحد أقصى).`,
  pictureUnreadable: 'لا يستطيع هذا المتصفح فتح هذه الصورة. يُرجى تجربة نسخة بصيغة PNG أو JPEG.',
  pictureMakeFailed: 'تعذّر على هذا المتصفح إنشاء الصورة. يمكنك إنشاء رمز بدلًا منها.',
  // وضع التمويه (M13): ما تفتحه صورة المفتاح.
  senderTitle: 'إرسال ملفات',
  senderIntro:
    'أنشئ صورة صندوق، ثم ارفع الملفات إلى صندوقها. أرسل الصورة إلى من يجب أن يستلمها: اختيارها في هذه الصفحة يفتح الصندوق.',
  senderMiss:
    'إذا اكتفت الصفحة بضغط الصورة عند اختيارها، فصندوقها فارغ أو منتهي الصلاحية، أو أن الصورة قُصّت أو عُدّلت.',
  newDropPicture: 'صورة صندوق جديدة',
  useDropPicture: 'استخدام صورة صندوق',
  pictureSavedTitle: 'حُفظت صورة الصندوق',
  pictureSavedAs: (name: string) =>
    `حُفظت باسم «${isolate(name)}». يمكن إرسالها صورةً أو ملفًا، ولكن دون قصّها.`,
  pictureIsSecret:
    'الصورة هي كلمة المرور: يستطيع كل من يملكها ويعرف هذا الموقع فتح الصندوق، حتى لو وصلته عبر محادثة جماعية أو نسخة احتياطية للصور.',
  pictureCode: 'رمز الصندوق، إن تعذّر استخدام الصورة',

  // ── Drop view ──
  dropTitle: 'صندوقك',
  dropUsage: (files: number, bytes: number, maxFiles: number) =>
    `${count('files', files)} · ${size(bytes)} · الحد الأقصى ${count('files', maxFiles)}`,
  lock: 'قفل',
  lockTitle: 'قفل هذا الصندوق؟',
  lockBusy: 'سيتم إلغاء عمليات الرفع والتنزيل الجارية.',
  lockConfirm: 'القفل وإلغاء النقل',
  locked: 'تم قفل الصندوق وحُذفت مفاتيحه من هذه الصفحة.',
  lockedIdle: (minutes: number) =>
    `تم قفل الصندوق بعد ${formatPeriod(minutes * 60, LOCALE)} دون استخدام، وحُذفت مفاتيحه من هذه الصفحة.`,

  // ── File list ──
  filesTitle: 'الملفات',
  refresh: 'تحديث',
  refreshList: 'تحديث قائمة الملفات',
  noFiles: 'لا توجد ملفات بعد. تظهر الملفات المرفوعة هنا لكل من يعرف كلمة المرور.',
  unreadableName: '(تعذّر فك تشفير الاسم)',
  fileSize: size,
  expiresIn: (ms: number) => `يُحذف بعد ${duration(ms)}`,
  refreshFailed: 'تعذّر تحديث القائمة. جارٍ إعادة المحاولة…',
  burnBadge: 'يُحذف بعد التنزيل',
  keepBadge: 'يُحتفظ به حتى انتهاء المدة',
  download: 'تنزيل',
  downloadFile: (name: string) => `تنزيل ${name}`,
  cancelDownload: (name: string) => `إلغاء التنزيل: ${name}`,
  deleteFile: (name: string) => `حذف ${name}`,
  saveAgainFile: (name: string) => `حفظ ${name} مرة أخرى`,
  dismissFile: (name: string) => `إزالة ${name}`,
  saveAgain: 'حفظ مرة أخرى',
  keptOnPage: 'حُذف من الصندوق. تبقى نسخة منه في هذه الصفحة إلى أن تتم إزالتها، تحسّبًا لعدم حفظه.',
  downloadAll: 'تنزيل الكل',
  stopDownloads: 'إيقاف التنزيل',
  deleteAll: 'حذف الكل',
  downloadStarting: 'جارٍ فك التشفير…',
  downloadProgress: (received: number, total: number) => `${size(received)} من ${size(total)}`,
  downloaded: 'تم التنزيل',
  downloadedBurned: (name: string) => `تم تنزيل «${isolate(name)}» وحُذف من الصندوق.`,
  downloadCancelled: 'تم الإلغاء',
  downloadEndedByBrowser:
    'أوقف المتصفح هذا التنزيل، لذا بقي الملف في الصندوق. إن لم يكن الإلغاء منك، فقد يكون المتصفح يحظر التنزيلات من هذا الموقع: يمكنك السماح بـ«التنزيلات التلقائية» لهذا الموقع من إعدادات المتصفح.',
  downloadStalled: 'توقّف المتصفح عن حفظ الملف، لذا بقي في الصندوق. يُرجى إعادة المحاولة.',
  blobWarnTitle: 'تنزيل كبير',
  blobWarnBody: (bytes: number) =>
    `يحتاج هذا المتصفح إلى الاحتفاظ بالملف كاملًا (${size(bytes)}) في الذاكرة قبل حفظه. قد يفشل تنزيل الملفات الكبيرة على الهواتف والأجهزة القديمة.`,
  blobWarnConfirm: 'التنزيل على أي حال',
  deleteTitle: (name: string) => `حذف «${isolate(name)}»؟`,
  deleteBody: 'سيفقده كل من يعرف كلمة المرور. لا يمكن التراجع عن ذلك.',
  deleteConfirm: 'حذف',
  deleteAllTitle: 'حذف كل الملفات؟',
  deleteAllBody: (files: number) => count('deleteAllBody', files),
  deleteAllConfirm: 'حذف الكل',
  deleteKeyHint: 'يتطلب الحذف مفتاح رفع، مثل الرفع تمامًا.',
  deleteKeyNeeded: 'يُرجى إدخال مفتاح رفع للحذف.',
  deleted: (name: string) => `تم حذف «${isolate(name)}»`,
  deletedAll: (files: number) => count('deletedAll', files),

  // ── Upload area ──
  uploadTitle: 'رفع الملفات',
  uploadsClosedTitle: 'الرفع مغلق',
  uploadsClosedBody:
    'لا يقبل هذا الخادم الرفع حاليًا. لا يزال بإمكانك تنزيل الملفات من هذا الصندوق.',
  keyLabel: 'مفتاح الرفع',
  keyHint: 'يتطلب الرفع مفتاحًا من مشغّل الخادم، أما التنزيل فلا.',
  keyPlaceholder: 'ddk_…',
  keyChecking: 'جارٍ التحقق من المفتاح…',
  keyIsDropCode: 'هذه كلمة مرور صندوق، وليست مفتاح رفع. لم تُرسَل.',
  keyMalformed: 'هذا ليس مفتاح رفع: تبدأ المفاتيح بـ«ddk_». لم يُرسَل.',
  keyOk: (remaining: number) => `تم قبول المفتاح · المتاح للرفع: حتى ${size(remaining)}`,
  keyNeeded: 'يُرجى إدخال مفتاح الرفع لرفع الملفات.',
  forgetKey: 'نسيان المفتاح',
  keyForgotten: 'لم يعد هذا الجهاز يحتفظ بمفتاح الرفع.',
  ttlLabel: 'الحذف بعد',
  ttlOption: (seconds: number) => formatPeriod(seconds, LOCALE),
  burnLabel: 'الحذف بعد أول تنزيل',
  burnHint: 'إن لم ينزّله أحد، فسيُحذف عند انتهاء المدة.',
  dropzone: 'إفلات الملفات هنا',
  dropzoneOr: 'أو',
  browse: 'اختيار الملفات',
  maxFileSize: (bytes: number) => `حتى ${size(bytes)} لكل ملف`,
  uploadQueued: 'في الانتظار…',
  uploadPreparing: 'جارٍ التشفير…',
  uploadProgress: (sent: number, total: number) => `${size(sent)} من ${size(total)}`,
  uploadDone: 'تم الرفع',
  uploadCancelled: 'تم الإلغاء',
  uploadPaused: 'انقطع الاتصال. متوقف مؤقتًا: سيُستأنف الرفع عند عودة الاتصال.',
  uploadResuming: 'جارٍ الاستئناف…',
  retryUpload: (name: string) => `إعادة محاولة الرفع: ${name}`,
  cancelUpload: (name: string) => `إلغاء الرفع: ${name}`,
  leaveWarning: 'لا تزال عمليات الرفع جارية، ومغادرة الصفحة تلغيها.',

  // ── Errors (codes from shared/contract.ts and the client) ──
  errors: {
    BAD_REQUEST: 'رفض الخادم الطلب.',
    POW_INVALID: 'فشل التحقق من الحماية من إساءة الاستخدام. يُرجى إعادة المحاولة.',
    TTL_INVALID: 'مدة الحفظ هذه غير مسموح بها.',
    BAD_CHUNK: 'رُفض جزء من الملف. يُرجى إعادة المحاولة.',
    TICKET_INVALID: 'انتهت الجلسة. يُرجى فتح الصندوق مرة أخرى.',
    KEY_REQUIRED: 'يتطلب هذا مفتاح رفع.',
    UPLOADS_DISABLED: 'الرفع مغلق على هذا الخادم.',
    KEY_INVALID: 'مفتاح الرفع هذا غير صالح.',
    KEY_EXPIRED: 'انتهت صلاحية مفتاح الرفع هذا.',
    NOT_FOUND: 'لم يعد هذا الملف موجودًا.',
    METHOD_NOT_ALLOWED: 'رفض الخادم الطلب.',
    QUOTA_DROP_BYTES: 'هذا الصندوق ممتلئ.',
    QUOTA_DROP_FILES: 'بلغ هذا الصندوق الحد الأقصى لعدد الملفات.',
    QUOTA_KEY_LIVE: 'بلغ مفتاح الرفع هذا حدّ التخزين. يُرجى حذف بعض الملفات أولًا.',
    UPLOAD_INCOMPLETE: 'لم يكتمل الرفع. يُرجى إعادة المحاولة.',
    GONE: 'انتهت مدة هذا الملف أو سبق تنزيله.',
    PAYLOAD_TOO_LARGE: 'الطلب كبير جدًا.',
    QUOTA_FILE_SIZE: 'هذا الملف أكبر مما يسمح به الخادم.',
    RATE_LIMITED: 'محاولات كثيرة جدًا. يُرجى الانتظار قليلًا ثم إعادة المحاولة.',
    QUOTA_KEY_DAILY: 'نفدت الحصة اليومية لمفتاح الرفع هذا.',
    INTERNAL: 'حدثت مشكلة في الخادم. يُرجى إعادة المحاولة.',
    QUOTA_GLOBAL: 'الخادم ممتلئ حاليًا.',
    DISK_LOW: 'توشك المساحة على الخادم أن تنفد.',
    NETWORK: 'مشكلة في الاتصال. يُرجى التحقق من الشبكة ثم إعادة المحاولة.',
    UNEXPECTED: 'أرسل الخادم ردًا غير متوقع.',
  },
  cryptoErrors: {
    BAD_PARAMS: 'تعذّرت معالجة الملف.',
    BAD_LENGTH: 'الملف تالف: أحد أجزائه بحجم غير صحيح.',
    BAD_META: 'بيانات الملف تالفة.',
    DECRYPT_FAILED: 'الملف تالف أو جرى العبث به. لم يُحفظ أي شيء.',
  },
  rateLimitedFor: (seconds: number) =>
    `محاولات كثيرة جدًا. يُرجى إعادة المحاولة بعد ${duration(seconds * 1000)}.`,
  unknownError: 'حدث خطأ ما. يُرجى إعادة المحاولة.',
  dismiss: 'إغلاق',
} satisfies Messages;
