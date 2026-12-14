/**
 * The cover page's words (M13), in the app's five languages, picked as the app picks (`pickLocale`).
 * They live here, not in web/src/ui/i18n/, whose modules name the project: nothing the cover loads
 * may. test/unit/web/cover.test.ts checks them as i18n.test.ts checks the app's.
 */
import { formatPercent } from '../core/format.ts';
import type { Locale } from '../core/locale.ts';

export interface CoverStrings {
  /** The page's title and heading. */
  readonly title: string;
  readonly intro: string;
  readonly dropHere: string;
  readonly or: string;
  readonly choose: string;
  readonly quality: string;
  readonly qualitySmall: string;
  readonly qualityBalanced: string;
  readonly qualityHigh: string;
  readonly processing: string;
  /** The sizes before and after compressing. */
  readonly before: string;
  readonly after: string;
  /** How much smaller the result is: 0.72 → "72% smaller". */
  readonly smaller: (fraction: number) => string;
  readonly notSmaller: string;
  readonly save: string;
  readonly notImage: string;
  readonly unreadable: string;
  /** No answer from the network, a rate limit, a server error: only pictures of ours get it. */
  readonly failed: string;
}

const en: CoverStrings = {
  title: 'Image compressor',
  intro:
    'Make a photo smaller before you send or upload it. Choose a quality, then save the result.',
  dropHere: 'Drop an image here',
  or: 'or',
  choose: 'Choose an image',
  quality: 'Quality',
  qualitySmall: 'Smallest file',
  qualityBalanced: 'Balanced',
  qualityHigh: 'Best quality',
  processing: 'Processing…',
  before: 'Before',
  after: 'After',
  smaller: (fraction) => `${formatPercent(fraction, 'en')} smaller`,
  notSmaller: 'At this quality it’s no smaller than the original.',
  save: 'Save',
  notImage: 'Choose an image file, such as a JPEG, PNG or WebP.',
  unreadable: 'This image can’t be opened.',
  failed: 'Couldn’t process the image. Try again.',
};

const es: CoverStrings = {
  title: 'Compresor de imágenes',
  intro:
    'Reduce el tamaño de una foto antes de enviarla o subirla. Elige una calidad y guarda el resultado.',
  dropHere: 'Suelta una imagen aquí',
  or: 'o',
  choose: 'Elegir una imagen',
  quality: 'Calidad',
  qualitySmall: 'Archivo más pequeño',
  qualityBalanced: 'Equilibrada',
  qualityHigh: 'Máxima calidad',
  processing: 'Procesando…',
  before: 'Antes',
  after: 'Después',
  smaller: (fraction) => `${formatPercent(fraction, 'es')} más pequeña`,
  notSmaller: 'Con esta calidad no queda más pequeña que la original.',
  save: 'Guardar',
  notImage: 'Elige un archivo de imagen, como JPEG, PNG o WebP.',
  unreadable: 'No se puede abrir esta imagen.',
  failed: 'No se pudo procesar la imagen. Inténtalo de nuevo.',
};

const zhHans: CoverStrings = {
  title: '图片压缩',
  intro: '在发送或上传之前缩小照片。选择质量，然后保存结果。',
  dropHere: '将图片拖放到这里',
  or: '或',
  choose: '选择图片',
  quality: '质量',
  qualitySmall: '最小文件',
  qualityBalanced: '均衡',
  qualityHigh: '最佳质量',
  processing: '正在处理…',
  before: '压缩前',
  after: '压缩后',
  smaller: (fraction) => `缩小了 ${formatPercent(fraction, 'zh-Hans')}`,
  notSmaller: '以此质量压缩后并不比原图小。',
  save: '保存',
  notImage: '请选择图片文件，例如 JPEG、PNG 或 WebP。',
  unreadable: '无法打开此图片。',
  failed: '无法处理此图片。请重试。',
};

const ar: CoverStrings = {
  title: 'ضاغط الصور',
  intro: 'صغّر حجم الصورة قبل إرسالها أو رفعها. اختر الجودة، ثم احفظ النتيجة.',
  dropHere: 'أفلت صورة هنا',
  or: 'أو',
  choose: 'اختر صورة',
  quality: 'الجودة',
  qualitySmall: 'أصغر ملف',
  qualityBalanced: 'متوازنة',
  qualityHigh: 'أفضل جودة',
  processing: 'جارٍ المعالجة…',
  before: 'قبل',
  after: 'بعد',
  smaller: (fraction) => `أصغر بنسبة ${formatPercent(fraction, 'ar')}`,
  notSmaller: 'بهذه الجودة لا تصبح أصغر من الأصل.',
  save: 'حفظ',
  notImage: 'اختر ملف صورة، مثل JPEG أو PNG أو WebP.',
  unreadable: 'تعذّر فتح هذه الصورة.',
  failed: 'تعذّرت معالجة الصورة. حاول مرة أخرى.',
};

const ru: CoverStrings = {
  title: 'Сжатие изображений',
  intro: 'Уменьшите фото перед отправкой или загрузкой. Выберите качество и сохраните результат.',
  dropHere: 'Перетащите изображение сюда',
  or: 'или',
  choose: 'Выбрать изображение',
  quality: 'Качество',
  qualitySmall: 'Минимальный размер',
  qualityBalanced: 'Баланс',
  qualityHigh: 'Лучшее качество',
  processing: 'Обработка…',
  before: 'До',
  after: 'После',
  smaller: (fraction) => `Меньше на ${formatPercent(fraction, 'ru')}`,
  notSmaller: 'При таком качестве файл не становится меньше исходного.',
  save: 'Сохранить',
  notImage: 'Выберите файл изображения, например JPEG, PNG или WebP.',
  unreadable: 'Не удалось открыть это изображение.',
  failed: 'Не удалось обработать изображение. Попробуйте ещё раз.',
};

export const COVER_STRINGS: Readonly<Record<Locale, CoverStrings>> = {
  en,
  es,
  'zh-Hans': zhHans,
  ar,
  ru,
};
