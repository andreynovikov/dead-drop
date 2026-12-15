/**
 * Chinese (Mandarin, Simplified characters): neutral in tone, `你` where a pronoun can't be
 * avoided. A drop is a `投递箱`. Drafted in M11; a native speaker reviews it before a release
 * ships it.
 */

import { MAX_PICTURE_BYTES } from '../../../../shared/picture.ts';
import { formatBytes, formatDuration, formatNumber, formatPeriod } from '../../core/format.ts';
import type { Locale } from '../../core/locale.ts';
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from '../../core/password.ts';
import type { Messages, PluralName } from './en.ts';
import { isolate, type PluralForms, plural } from './text.ts';

const LOCALE: Locale = 'zh-Hans';
const size = (bytes: number): string => formatBytes(bytes, LOCALE);
const duration = (ms: number): string => formatDuration(ms, LOCALE);
const num = (n: number): string => formatNumber(n, LOCALE);

/** Chinese has a single plural form. */
const PLURALS: Readonly<Record<PluralName, PluralForms>> = {
  files: { other: '# 个文件' },
  deleteAllBody: { other: '将为所有知道密码的人删除 # 个文件。此操作无法撤销。' },
  deletedAll: { other: '已删除 # 个文件' },
};
const count = (name: PluralName, n: number): string => plural(LOCALE, n, PLURALS[name]);

export const zhHans = {
  plurals: PLURALS,

  appName: 'Dead Drop',
  tagline: '匿名、受密码保护的文件交换。文件在你的浏览器中加密。',

  // ── Footer: the operator's details (M17), when the server gives them ──
  operatorRunBy: (name: string) => `由${isolate(name)}运营`,
  operatorPrivacy: '隐私声明',
  operatorImprint: '法律声明',
  operatorContact: '联系方式',

  // ── Loading and fatal states ──
  loading: '正在加载…',
  configFailedTitle: '无法连接到服务器',
  configFailedBody: '请检查网络连接，然后重试。',
  retry: '重试',
  noCryptoTitle: '此浏览器无法加密文件',
  noCryptoBody:
    'Dead Drop 需要 Web Crypto API，而浏览器只在 HTTPS 下提供它。请通过 https:// 打开此页面。',

  // ── Unlock view ──
  unlockTitle: '打开投递箱',
  unlockIntro: '投递箱是一个只凭密码识别的私密空间。任何知道密码的人都能下载其中的内容。',
  passwordLabel: '密码',
  passwordHint:
    '要创建新的投递箱，请生成一个代码或一张图片。要打开投递箱，请输入它的密码或使用它的图片。',
  passwordPlaceholder: '例如 7KQ2-M9XA-PLWN-R4TD-H3VE',
  generate: '生成代码',
  generated: '已生成新代码。只把它告诉应当收到文件的人。',
  copyPassword: '复制密码',
  copied: '密码已复制',
  copyFailed: '无法复制。请选中密码后手动复制。',
  showPassword: '显示密码',
  passwordEmpty: '请输入投递箱的密码，或为新投递箱生成一个代码。',
  passwordTooShort: `自定义密码至少需要 ${num(MIN_PASSWORD_LENGTH)} 个字符。也可以生成一个代码。`,
  passwordTooLong: `密码太长（最多 ${num(MAX_PASSWORD_LENGTH)} 个字符）。`,
  passwordTooWeak:
    '这个密码太容易被猜到：不能有重复字符、“abcd”或“1234”这样的序列，也不能是常见密码。也可以生成一个代码。',
  openDrop: '打开投递箱',
  opening: '正在打开…',
  cancel: '取消',
  stepKeys: '正在从密码派生密钥',
  stepPow: '正在完成防滥用验证',
  stepSession: '正在打开投递箱',

  // ── Pictures (M12) ──
  makePicture: '图片',
  usePicture: '使用图片',
  pictureReading: '正在读取图片…',
  pictureIsKey:
    '这张图片是上传密钥：密钥图片是竖长的灰色图片。请先打开一个投递箱，再把它用作上传密钥。',
  pictureNoDrop:
    '这张图片打不开任何投递箱。投递箱图片是方形的彩色图片，裁剪或编辑过的副本无法读取。',
  pictureIsDrop:
    '这张图片用于打开投递箱：投递箱图片是方形的彩色图片。它不是上传密钥，没有发送任何内容。',
  pictureNoKey: '这张图片不是上传密钥。密钥图片是竖长的灰色图片，裁剪或编辑过的副本无法读取。',
  pictureNotImage: '这个文件不是图片。',
  pictureTooLarge: `这张图片太大了（最大 ${size(MAX_PICTURE_BYTES)}）。`,
  pictureUnreadable: '这个浏览器打不开这张图片。请试试 PNG 或 JPEG 格式的副本。',
  pictureMakeFailed: '这个浏览器无法生成图片。请改为生成代码。',
  // 伪装模式（M13）：密钥图片打开的界面。
  senderTitle: '发送文件',
  senderIntro:
    '制作一张投递箱图片，然后把文件上传到它的投递箱。把图片发给应该收到文件的人：在这个页面上选择它就会打开投递箱。',
  senderMiss:
    '如果选择图片后只是把它压缩了，说明它的投递箱是空的或已过期，或者图片被裁剪或编辑过。',
  newDropPicture: '新建投递箱图片',
  useDropPicture: '使用投递箱图片',
  pictureSavedTitle: '投递箱图片已保存',
  pictureSavedAs: (name: string) =>
    `已保存为“${isolate(name)}”。可以作为照片或文件发送，但不要裁剪。`,
  pictureIsSecret:
    '图片就是密码：任何拿到它并且知道这个网站的人都能打开投递箱，即使图片是通过群聊或照片备份到了他手里。',
  pictureCode: '投递箱的代码，以备图片无法使用',

  // ── Drop view ──
  dropTitle: '你的投递箱',
  dropUsage: (files: number, bytes: number, maxFiles: number) =>
    `${count('files', files)} · ${size(bytes)} · 最多 ${count('files', maxFiles)}`,
  lock: '锁定',
  lockTitle: '锁定此投递箱？',
  lockBusy: '正在进行的上传和下载将被取消。',
  lockConfirm: '锁定并取消传输',
  locked: '投递箱已锁定。它的密钥已从此页面清除。',
  lockedIdle: (minutes: number) =>
    `投递箱闲置 ${formatPeriod(minutes * 60, LOCALE)}后已锁定。它的密钥已从此页面清除。`,

  // ── File list ──
  filesTitle: '文件',
  refresh: '刷新',
  refreshList: '刷新文件列表',
  noFiles: '还没有文件。上传的文件会在这里显示给所有知道密码的人。',
  unreadableName: '（无法解密文件名）',
  fileSize: size,
  expiresIn: (ms: number) => `${duration(ms)}后过期`,
  refreshFailed: '无法刷新列表，正在重试…',
  burnBadge: '下载后删除',
  keepBadge: '保留至过期',
  download: '下载',
  downloadFile: (name: string) => `下载 ${name}`,
  cancelDownload: (name: string) => `取消下载：${name}`,
  deleteFile: (name: string) => `删除 ${name}`,
  saveAgainFile: (name: string) => `再次保存 ${name}`,
  dismissFile: (name: string) => `移除 ${name}`,
  saveAgain: '再次保存',
  keptOnPage: '已从投递箱中删除。在你移除之前，此页面会保留一份副本，以防文件没有保存成功。',
  downloadAll: '全部下载',
  stopDownloads: '停止下载',
  deleteAll: '全部删除',
  downloadStarting: '正在解密…',
  downloadProgress: (received: number, total: number) => `${size(received)} / ${size(total)}`,
  downloaded: '已下载',
  downloadedBurned: (name: string) => `已下载“${isolate(name)}”。它已从投递箱中删除。`,
  downloadCancelled: '已取消',
  downloadEndedByBrowser:
    '浏览器停止了这次下载，因此文件仍在投递箱中。如果不是你取消的，浏览器可能在阻止此网站的下载：请在浏览器的网站设置中允许此网站“自动下载”。',
  downloadStalled: '浏览器停止了保存文件，因此文件仍保留在投递箱中。请重试。',
  blobWarnTitle: '大文件下载',
  blobWarnBody: (bytes: number) =>
    `此浏览器需要先把整个文件（${size(bytes)}）放在内存中，然后才能保存。在手机和较旧的设备上，大文件可能会下载失败。`,
  blobWarnConfirm: '仍然下载',
  deleteTitle: (name: string) => `删除“${isolate(name)}”？`,
  deleteBody: '所有知道密码的人都将失去这个文件。此操作无法撤销。',
  deleteConfirm: '删除',
  deleteAllTitle: '删除所有文件？',
  deleteAllBody: (files: number) => count('deleteAllBody', files),
  deleteAllConfirm: '全部删除',
  deleteKeyHint: '和上传一样，删除也需要上传密钥。',
  deleteKeyNeeded: '请输入上传密钥以删除。',
  deleted: (name: string) => `已删除“${isolate(name)}”`,
  deletedAll: (files: number) => count('deletedAll', files),

  // ── Upload area ──
  uploadTitle: '上传文件',
  uploadsClosedTitle: '上传已关闭',
  uploadsClosedBody: '此服务器目前不接受上传。你仍然可以从此投递箱下载文件。',
  keyLabel: '上传密钥',
  keyHint: '上传需要服务器运营者提供的密钥，下载则不需要。',
  keyPlaceholder: 'ddk_…',
  keyChecking: '正在验证密钥…',
  keyIsDropCode: '这是投递箱的密码，不是上传密钥。它没有被发送。',
  keyMalformed: '这不是上传密钥：密钥以“ddk_”开头。它没有被发送。',
  keyOk: (remaining: number) => `密钥有效 · 还可上传 ${size(remaining)}`,
  keyNeeded: '请输入上传密钥以上传文件。',
  forgetKey: '忘记密钥',
  keyForgotten: '此设备已不再保存上传密钥。',
  ttlLabel: '保存时长',
  ttlOption: (seconds: number) => formatPeriod(seconds, LOCALE),
  burnLabel: '首次下载后删除',
  burnHint: '如果没有人下载，仍会在到期时删除。',
  dropzone: '将文件拖放到这里',
  dropzoneOr: '或',
  browse: '选择文件',
  maxFileSize: (bytes: number) => `每个文件最大 ${size(bytes)}`,
  uploadQueued: '等待中…',
  uploadPreparing: '正在加密…',
  uploadProgress: (sent: number, total: number) => `${size(sent)} / ${size(total)}`,
  uploadDone: '已上传',
  uploadCancelled: '已取消',
  uploadPaused: '连接已断开。已暂停：恢复联网后会继续。',
  uploadResuming: '正在继续…',
  retryUpload: (name: string) => `重试上传：${name}`,
  cancelUpload: (name: string) => `取消上传：${name}`,
  leaveWarning: '上传仍在进行。离开页面会取消上传。',

  // ── Errors (codes from shared/contract.ts and the client) ──
  errors: {
    BAD_REQUEST: '服务器拒绝了此请求。',
    POW_INVALID: '防滥用验证失败。请重试。',
    TTL_INVALID: '不允许使用该保存时长。',
    BAD_CHUNK: '文件的一部分被拒绝。请重试。',
    TICKET_INVALID: '会话已过期。请重新打开投递箱。',
    KEY_REQUIRED: '此操作需要上传密钥。',
    UPLOADS_DISABLED: '此服务器已关闭上传。',
    KEY_INVALID: '此上传密钥无效。',
    KEY_EXPIRED: '此上传密钥已过期。',
    NOT_FOUND: '此文件已不存在。',
    METHOD_NOT_ALLOWED: '服务器拒绝了此请求。',
    QUOTA_DROP_BYTES: '此投递箱已满。',
    QUOTA_DROP_FILES: '此投递箱的文件数量已达上限。',
    QUOTA_KEY_LIVE: '此上传密钥存储的内容已达上限。请先删除一些文件。',
    UPLOAD_INCOMPLETE: '上传未完成。请重试。',
    GONE: '此文件已过期或已被下载。',
    PAYLOAD_TOO_LARGE: '请求过大。',
    QUOTA_FILE_SIZE: '此文件超过了服务器允许的大小。',
    RATE_LIMITED: '尝试次数过多。请稍后再试。',
    QUOTA_KEY_DAILY: '此上传密钥的每日额度已用完。',
    INTERNAL: '服务器出现问题。请重试。',
    QUOTA_GLOBAL: '服务器当前已满。',
    DISK_LOW: '服务器存储空间即将用完。',
    NETWORK: '连接出现问题。请检查网络后重试。',
    UNEXPECTED: '服务器返回了意外的响应。',
  },
  cryptoErrors: {
    BAD_PARAMS: '无法处理此文件。',
    BAD_LENGTH: '文件已损坏：其中一部分大小不正确。',
    BAD_META: '文件信息已损坏。',
    DECRYPT_FAILED: '文件已损坏或被篡改。未保存任何内容。',
  },
  rateLimitedFor: (seconds: number) => `尝试次数过多。请在 ${duration(seconds * 1000)}后重试。`,
  unknownError: '出了点问题。请重试。',
  dismiss: '关闭',
} satisfies Messages;
