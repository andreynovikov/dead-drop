// Dead Drop landing page. Speaks the app's five languages, picked from the browser's list as the app
// picks them (web/src/core/locale.ts): English is the page's own text, so it is what visitors
// without JavaScript and crawlers read; the others are below, as drafts like the app's. Also shows
// the demo's current upload key (demo-key.txt, which deploy/demo/rotate-demo-key.sh rewrites daily)
// and copies text on request.
//
// A classic script in <head>, so the language and direction are set before the page is first drawn,
// and the page stays hidden until its text is replaced. Written for a strict CSP (script-src
// 'self'): no inline handlers, and text only ever goes in as text.
//
// An element with data-t="key" takes TEXT[locale][key] as its content; data-t-label="key" sets its
// aria-label. In a text, [[…]] fills the element's next child element (a <b>, a link…), which keeps
// its tag and attributes. test/unit/deploy/landing.test.ts checks that every language translates
// every key, with the same [[…]] as the page.

/** Arabic is written right to left. */
const RTL = new Set(['ar']);

/** Chinese regions whose readers use Traditional characters, which we don't have. */
const TRADITIONAL_REGIONS = new Set(['TW', 'HK', 'MO']);

const TEXT = {
  // English: only the script's own strings; the rest is the page itself.
  en: {
    copied: 'Copied',
    selected: 'Selected',
    copiedMessage: 'Copied to the clipboard.',
    copyFailedMessage: 'Couldn’t copy. The text is selected: copy it by hand.',
    keyUnavailable: 'The demo key is unavailable right now. Please try again later.',
  },

  // Spanish: says `tú`; a drop is a `buzón`, as in the app.
  es: {
    title: 'Dead Drop: entrega archivos con solo una contraseña',
    skip: 'Saltar al contenido',
    navLabel: 'Principal',
    navFeatures: 'Funciones',
    navSelfHost: 'Autoalojar',
    tryDemo: 'Prueba la demo',
    eyebrow: 'Cifrado de extremo a extremo · autoalojado',
    h1: 'Entrega archivos [[con solo una contraseña.]]',
    lead: 'Dead Drop cifra los archivos en tu navegador antes de subirlos. Quien tenga el código abre el mismo buzón y los descarga, mientras el servidor solo guarda datos cifrados que no puede leer.',
    runOwn: 'Instala el tuyo',
    specsLabel: 'Bajo el capó',
    specRounds: 'PBKDF2 · 600 mil iteraciones',
    specDeps: '0 dependencias en ejecución',
    visualLabel:
      'En el navegador, un buzón abierto con un código generado muestra tres archivos por su nombre. En el servidor, el mismo buzón no es más que registros cifrados bajo un nombre ilegible.',
    mockPassword: 'Contraseña',
    mockSize1: '4 KB',
    mockSize2: '640 KB',
    mockSize3: '64 B',
    tagBurn: 'Tras descargar',
    tagHour: '1 hora',
    pipe: 'cifrado antes de subir',
    vaultTitle: 'Lo que guarda el servidor',
    vaultBadge: 'solo datos cifrados',
    demoTitle: 'Pruébalo en un minuto',
    demoIntro:
      'La demo sirve para probar Dead Drop, no para intercambios reales. Acepta archivos de texto e imágenes web de hasta 1 MB, y elimina cada uno tras su primera descarga, o en una hora como mucho.',
    step1: 'Abre la demo, pulsa [[Generar]] y luego [[Abrir buzón]].',
    step2: 'Pega la clave de subida en la zona de subida y suelta un archivo.',
    step3: 'Abre el mismo código en otro navegador, o envíaselo a alguien, y descárgalo.',
    demoKeyLabel: 'Clave de subida de la demo',
    loading: 'Cargando…',
    copy: 'Copiar',
    demoKeyHint:
      'La clave es pública a propósito y cambia cada día. Para descargar no hace falta clave.',
    openDemo: 'Abrir la demo',
    featuresTitle: 'Construido como un buzón muerto de verdad',
    featuresIntro:
      'Casi todas las herramientas para compartir archivos cifrados reparten un enlace, y quien tiene el enlace tiene los archivos. Dead Drop no usa enlaces. Como en un buzón muerto de verdad, los archivos esperan en un lugar oculto, y solo la contraseña lleva hasta ellos.',
    f1Title: 'La contraseña es la dirección',
    f1Body:
      'Un buzón se encuentra con una clave derivada de su contraseña. No hay enlace que se filtre por las vistas previas de un chat, el historial del navegador o los registros de un proxy.',
    f2Title: 'El servidor no puede leer nada',
    f2Body:
      'El contenido, los nombres y los tipos de archivo se cifran en tu navegador con AES-256-GCM, el estándar de cifrado que también usan los sitios web seguros. El servidor nunca ve la contraseña y no puede saber de quién es cada buzón.',
    f3Title: 'Se destruye al descargarlo',
    f3Body:
      'Está activado por defecto, así que un archivo se elimina en cuanto el navegador del destinatario confirma que lo descifró por completo. Los archivos que nadie descarga caducan solos.',
    f4Title: 'Claves de subida, no cuentas',
    f4Body:
      'El administrador reparte claves de subida con caducidad y cuotas, y revoca una, con todos sus archivos, con un solo comando. Para descargar basta la contraseña.',
    f5Title: 'Ni rastro de los visitantes',
    f5Body:
      'El servidor no escribe direcciones IP, ID de buzones, claves ni nombres de archivo en ningún registro o archivo, y la configuración de nginx incluida no guarda registro de accesos.',
    f6Title: 'Difícil de adivinar',
    f6Body:
      'Abrir un buzón cuesta una prueba de trabajo y tiene un límite de intentos. Los códigos generados llevan 100 bits de aleatoriedad, y las contraseñas propias deben superar un control de robustez.',
    fineprint:
      'Como toda aplicación web que cifra en el navegador, Dead Drop depende de que el servidor entregue el código sin alterar. Cada versión publica los hashes de los archivos de su página, y [[una pequeña herramienta pública]] compara con esa lista la página que sirve un servidor. Si prefieres no depender del servidor de nadie más, instala el tuyo. Se hace en pocos minutos.',
    selfHostIntro:
      'Funciona como un solo proceso de Node.js con una carpeta de datos, sin base de datos ni dependencias en ejecución.',
    check1: 'Imagen de Docker para amd64 y arm64, sin privilegios y de solo lectura',
    check2: 'Configuraciones de nginx, systemd y Compose incluidas',
    check3: 'Archivos grandes enviados por partes, que se reanudan si se corta la conexión',
    check4: 'Claves de subida gestionadas desde la línea de comandos, aplicadas sin reiniciar',
    installGuide: 'Guía de instalación',
    hosted:
      'Si prefieres no ocuparte de un servidor, el desarrollador de Dead Drop gestiona instancias privadas para empresas, cada una en el dominio de la propia empresa, en [[dead-drop.cloud]] (en inglés).',
    terminalNote:
      'Después ponlo detrás de HTTPS (la configuración de nginx está incluida) y dale a Alice su clave.',
    license:
      'Dead Drop es de código disponible, no de código abierto. Úsalo con la licencia PolyForm Noncommercial o la PolyForm Internal Use, la que elijas: para cualquier fin no comercial, o para el intercambio de archivos de tu propia organización, clientes y socios incluidos. No está permitido venderlo ni ofrecerlo a terceros como servicio comercial. [[Licencia]]',
    footerSource: 'Código en GitHub',
    footerDemo: 'Demo',
    copied: 'Copiado',
    selected: 'Seleccionado',
    copiedMessage: 'Copiado al portapapeles.',
    copyFailedMessage: 'No se pudo copiar. El texto está seleccionado: cópialo a mano.',
    keyUnavailable: 'La clave de la demo no está disponible ahora. Inténtalo más tarde.',
  },

  // Chinese (Simplified): neutral, `你` where a pronoun can't be avoided; a drop is a `投递箱`.
  'zh-Hans': {
    title: 'Dead Drop：只凭一个密码传递文件',
    skip: '跳到正文',
    navLabel: '主导航',
    navFeatures: '功能',
    navSelfHost: '自行部署',
    tryDemo: '试用演示',
    eyebrow: '端到端加密 · 自行托管',
    h1: '传递文件，[[只需一个密码。]]',
    lead: 'Dead Drop 在上传之前就在你的浏览器中加密文件。任何拿到代码的人都能打开同一个投递箱并下载这些文件，而服务器只保存它读不懂的加密数据。',
    runOwn: '自行部署',
    specsLabel: '技术细节',
    specRounds: 'PBKDF2 · 60 万轮',
    specDeps: '0 个运行时依赖',
    visualLabel:
      '在浏览器中，用生成的代码打开的投递箱按名称列出三个文件。在服务器上，同一个投递箱只是一个无法辨认的名称下的加密记录。',
    mockPassword: '密码',
    mockSize1: '4 KB',
    mockSize2: '640 KB',
    mockSize3: '64 B',
    tagBurn: '下载后删除',
    tagHour: '1小时',
    pipe: '上传前已加密',
    vaultTitle: '服务器存储的内容',
    vaultBadge: '只有加密数据',
    demoTitle: '一分钟上手',
    demoIntro:
      '演示站点仅供试用 Dead Drop，不适合真正的文件交换。它只接受 1 MB 以内的文本文件和网页图片，每个文件在首次下载后删除，最迟一小时后删除。',
    step1: '打开演示，点击[[生成代码]]，然后点击[[打开投递箱]]。',
    step2: '把上传密钥粘贴到上传区域，然后拖入一个文件。',
    step3: '在另一个浏览器中打开同一个代码，或者把代码发给朋友，然后下载文件。',
    demoKeyLabel: '演示上传密钥',
    loading: '正在加载…',
    copy: '复制',
    demoKeyHint: '此密钥有意公开，每天更换。下载无需密钥。',
    openDemo: '打开演示',
    featuresTitle: '像真正的秘密投递点一样运作',
    featuresIntro:
      '大多数加密文件分享工具都会给出一个链接，谁拿到链接，谁就拿到文件。Dead Drop 不使用链接。就像真正的秘密投递点一样，文件放在一个隐蔽的地方，只有密码能找到它们。',
    f1Title: '密码就是地址',
    f1Body:
      '投递箱通过由密码派生的密钥来定位。没有链接，也就不会通过聊天预览、浏览器历史或代理日志泄露。',
    f2Title: '服务器什么也读不到',
    f2Body:
      '文件内容、文件名和类型都在你的浏览器中用 AES-256-GCM 加密，这也是安全网站使用的加密标准。服务器从不接触密码，也无法分辨哪个投递箱属于谁。',
    f3Title: '下载即焚',
    f3Body:
      '此功能默认开启，一旦接收方的浏览器确认已完整解密，文件就会被删除。无人下载的文件到期后自动删除。',
    f4Title: '用上传密钥，不用账户',
    f4Body:
      '运营者发放带有效期和配额的上传密钥，一条命令就能吊销某个密钥及其全部文件。下载只需要密码。',
    f5Title: '不留访客痕迹',
    f5Body:
      '服务器上的任何日志或文件中都没有 IP 地址、投递箱 ID、密钥或文件名。随附的 nginx 配置也不记录访问日志。',
    f6Title: '难以猜中',
    f6Body:
      '打开投递箱需要完成工作量证明，并受频率限制。生成的代码有 100 位随机性，自定义密码必须通过强度检查。',
    fineprint:
      '与所有在浏览器中加密的网页应用一样，Dead Drop 依赖服务器提供未经篡改的代码。每个版本都会列出其页面文件的哈希值，[[一个小型公开工具]]可以将服务器提供的页面与该列表进行比对。如果你不想依赖别人的服务器，可以自行部署，只需几分钟。',
    selfHostIntro: '它以一个 Node.js 进程和一个数据文件夹运行，不需要数据库，也没有运行时依赖。',
    check1: '提供 amd64 和 arm64 的 Docker 镜像，以非特权、只读方式运行',
    check2: '附带 nginx、systemd 和 Compose 配置',
    check3: '大文件分块传输，连接中断后可续传',
    check4: '通过命令行管理上传密钥，无需重启即可生效',
    installGuide: '安装指南',
    hosted:
      '如果你不想自己维护服务器，Dead Drop 的开发者为企业运营私有实例，每个实例都使用企业自己的域名，详见 [[dead-drop.cloud]]（英文页面）。',
    terminalNote: '然后为它配置 HTTPS（已附带 nginx 配置），再把密钥交给 Alice。',
    license:
      'Dead Drop 源码可见，但不是开源软件。你可以按 PolyForm Noncommercial 或 PolyForm Internal Use 许可使用它，任选其一：用于任何非商业目的，或用于运行你所在组织自己的文件交换服务（包括面向客户和合作伙伴）。不允许出售它，也不允许将它作为商业服务提供给他人。[[许可证]]',
    footerSource: 'GitHub 上的源代码',
    footerDemo: '演示',
    copied: '已复制',
    selected: '已选中',
    copiedMessage: '已复制到剪贴板。',
    copyFailedMessage: '无法复制。文字已选中，请手动复制。',
    keyUnavailable: '演示密钥暂时无法获取。请稍后再试。',
  },

  // Arabic (Modern Standard Arabic), right to left: verbal nouns rather than gendered imperatives,
  // as in the app; a drop is a `صندوق`.
  ar: {
    title: 'Dead Drop: تسليم الملفات بكلمة مرور فقط',
    skip: 'الانتقال إلى المحتوى',
    navLabel: 'القائمة الرئيسية',
    navFeatures: 'الميزات',
    navSelfHost: 'الاستضافة الذاتية',
    tryDemo: 'تجربة العرض التجريبي',
    eyebrow: 'تشفير من طرف إلى طرف · استضافة ذاتية',
    h1: 'سلّم الملفات [[بكلمة مرور فقط.]]',
    lead: 'يشفّر Dead Drop الملفات في متصفحك قبل رفعها. ومن لديه الرمز يفتح الصندوق نفسه وينزّلها، بينما لا يحتفظ الخادم إلا ببيانات مشفّرة لا يستطيع قراءتها.',
    runOwn: 'تشغيل نسختك الخاصة',
    specsLabel: 'التفاصيل التقنية',
    specRounds: 'PBKDF2 · 600 ألف جولة',
    specDeps: '0 اعتماديات للتشغيل',
    visualLabel:
      'في المتصفح، يعرض صندوق فُتح برمز مُنشأ ثلاثة ملفات بأسمائها. وعلى الخادم، ليس الصندوق نفسه سوى سجلات مشفّرة تحت اسم غير مقروء.',
    mockPassword: 'كلمة المرور',
    mockSize1: '4 كيلوبايت',
    mockSize2: '640 كيلوبايت',
    mockSize3: '64 بايت',
    tagBurn: 'بعد التنزيل',
    tagHour: 'ساعة',
    pipe: 'مشفّرة قبل الرفع',
    vaultTitle: 'ما يخزّنه الخادم',
    vaultBadge: 'بيانات مشفّرة فقط',
    demoTitle: 'تجربة في دقيقة واحدة',
    demoIntro:
      'العرض التجريبي مخصّص لتجربة Dead Drop، لا لتبادل حقيقي. فهو يقبل الملفات النصية وصور الويب حتى 1 ميغابايت، ويحذف كل ملف بعد أول تنزيل له، أو خلال ساعة على الأكثر.',
    step1: 'فتح العرض التجريبي، ثم الضغط على [[إنشاء رمز]] ثم [[فتح الصندوق]].',
    step2: 'لصق مفتاح الرفع في منطقة الرفع، ثم إفلات ملف فيها.',
    step3: 'فتح الرمز نفسه في متصفح آخر، أو إرساله إلى صديق، ثم تنزيل الملف.',
    demoKeyLabel: 'مفتاح الرفع للعرض التجريبي',
    loading: 'جارٍ التحميل…',
    copy: 'نسخ',
    demoKeyHint: 'المفتاح عام عن قصد ويتغيّر كل يوم. التنزيل لا يتطلب مفتاحًا.',
    openDemo: 'فتح العرض التجريبي',
    featuresTitle: 'مصمَّم مثل نقطة تسليم سرية حقيقية',
    featuresIntro:
      'تمنح معظم أدوات مشاركة الملفات المشفّرة رابطًا، ومن يملك الرابط يملك الملفات. أما Dead Drop فلا يستخدم روابط. فكما في صندوق سري حقيقي، تنتظر الملفات في مكان مخفي، ولا تقود إليها إلا كلمة المرور.',
    f1Title: 'كلمة المرور هي العنوان',
    f1Body:
      'يُعثر على الصندوق بمفتاح مشتق من كلمة مروره. فلا رابط يمكن أن يتسرّب عبر معاينات المحادثات أو سجل المتصفح أو سجلات الوكيل.',
    f2Title: 'لا يستطيع الخادم قراءة شيء',
    f2Body:
      'يُشفَّر المحتوى وأسماء الملفات وأنواعها في متصفحك باستخدام AES-256-GCM، وهو معيار التشفير الذي تستخدمه المواقع الآمنة أيضًا. لا يرى الخادم كلمة المرور أبدًا، ولا يستطيع معرفة أي صندوق يعود لمن.',
    f3Title: 'الحرق بعد التنزيل',
    f3Body:
      'مفعّل افتراضيًا، إذ يُحذف الملف بمجرد أن يؤكد متصفح المستلم أنه فكّ تشفيره كاملًا. والملفات التي لا ينزّلها أحد تنتهي مدتها من تلقاء نفسها.',
    f4Title: 'مفاتيح رفع بدل الحسابات',
    f4Body:
      'يوزّع مشغّل الخادم مفاتيح رفع لها تواريخ انتهاء وحصص، ويلغي أيًّا منها مع كل ملفاته بأمر واحد. أما التنزيل فلا يتطلب سوى كلمة المرور.',
    f5Title: 'لا أثر للزوار',
    f5Body:
      'لا يكتب الخادم عناوين IP أو معرّفات الصناديق أو المفاتيح أو أسماء الملفات في أي سجل أو ملف، وإعداد nginx المرفق لا يحتفظ بسجل وصول.',
    f6Title: 'يصعب تخمينه',
    f6Body:
      'يتطلب فتح الصندوق إثبات عمل، ويخضع لحدّ لعدد المحاولات. تحمل الرموز المُنشأة 100 بت من العشوائية، ويجب أن تجتاز كلمات المرور المخصّصة فحص القوة.',
    fineprint:
      'مثل كل تطبيق ويب يشفّر في المتصفح، يعتمد Dead Drop على أن يقدّم الخادم الشيفرة دون تعديل. ويُدرج كل إصدار قيم التجزئة لملفات صفحته، وتقارن [[أداة عامة صغيرة]] الصفحة التي يقدّمها الخادم بتلك القائمة. وإن كنت تفضّل ألا تعتمد على خادم أحد غيرك، يمكنك تشغيل نسختك الخاصة، ويستغرق ذلك بضع دقائق.',
    selfHostIntro:
      'يعمل كعملية Node.js واحدة مع مجلد بيانات واحد، دون قاعدة بيانات أو أي اعتماديات للتشغيل.',
    check1: 'صورة Docker لمعماريتي amd64 وarm64، بلا صلاحيات وللقراءة فقط',
    check2: 'إعدادات nginx وsystemd وCompose مرفقة',
    check3: 'تُرسل الملفات الكبيرة على أجزاء، ويُستأنف الإرسال بعد انقطاع الاتصال',
    check4: 'إدارة مفاتيح الرفع من سطر الأوامر، وتطبيقها دون إعادة تشغيل',
    installGuide: 'دليل التثبيت',
    hosted:
      'بدلًا من تشغيل خادم خاص، يمكن الاستعانة بمطوّر Dead Drop، فهو يدير نسخًا خاصة للشركات، كلٌّ منها على نطاق الشركة نفسها: [[dead-drop.cloud]] (بالإنجليزية)',
    terminalNote: 'بعد ذلك، يكفي وضعه خلف HTTPS (إعداد nginx مرفق) وتسليم Alice مفتاحها.',
    license:
      'الشيفرة المصدرية لـ Dead Drop متاحة، لكنه ليس مفتوح المصدر. يمكنك استخدامه بموجب ترخيص PolyForm Noncommercial أو PolyForm Internal Use، حسب اختيارك: لأي غرض غير تجاري، أو لتشغيل خدمة تبادل الملفات الخاصة بمؤسستك، بما في ذلك العملاء والشركاء. لا يُسمح ببيعه، ولا بتقديمه للآخرين كخدمة تجارية. [[الترخيص]]',
    footerSource: 'الشيفرة المصدرية على GitHub',
    footerDemo: 'العرض التجريبي',
    copied: 'تم النسخ',
    selected: 'تم التحديد',
    copiedMessage: 'تم النسخ إلى الحافظة.',
    copyFailedMessage: 'تعذّر النسخ. النص محدَّد: يمكنك نسخه يدويًا.',
    keyUnavailable: 'مفتاح العرض التجريبي غير متاح حاليًا. يُرجى المحاولة لاحقًا.',
  },

  // Russian: says `вы`; a drop is a `тайник`, as in the app.
  ru: {
    title: 'Dead Drop: передача файлов по одному лишь паролю',
    skip: 'Перейти к содержимому',
    navLabel: 'Основное меню',
    navFeatures: 'Возможности',
    navSelfHost: 'Свой сервер',
    tryDemo: 'Попробовать демо',
    eyebrow: 'Сквозное шифрование · на своём сервере',
    h1: 'Передавайте файлы [[только по паролю.]]',
    lead: 'Dead Drop шифрует файлы прямо в браузере, ещё до загрузки. Любой, у кого есть код, открывает тот же тайник и скачивает их, а сервер хранит только зашифрованные данные, которые не может прочитать.',
    runOwn: 'Свой сервер',
    specsLabel: 'Под капотом',
    specRounds: 'PBKDF2 · 600 тыс. итераций',
    specDeps: '0 зависимостей для запуска',
    visualLabel:
      'В браузере тайник, открытый по созданному коду, показывает три файла с их именами. На сервере тот же тайник — лишь зашифрованные записи под нечитаемым именем.',
    mockPassword: 'Пароль',
    mockSize1: '4 КБ',
    mockSize2: '640 КБ',
    mockSize3: '64 Б',
    tagBurn: 'После скачивания',
    tagHour: '1 час',
    pipe: 'зашифровано до загрузки',
    vaultTitle: 'Что хранит сервер',
    vaultBadge: 'только зашифрованное',
    demoTitle: 'Попробуйте за минуту',
    demoIntro:
      'Демо — чтобы попробовать Dead Drop, а не для настоящего обмена. Оно принимает текстовые файлы и веб-картинки до 1 МБ и удаляет каждый после первого скачивания или самое позднее через час.',
    step1: 'Откройте демо, нажмите [[Создать код]], затем [[Открыть тайник]].',
    step2: 'Вставьте ключ загрузки в область загрузки и перетащите туда файл.',
    step3: 'Откройте тот же код в другом браузере или отправьте его другу и скачайте файл.',
    demoKeyLabel: 'Ключ загрузки для демо',
    loading: 'Загрузка…',
    copy: 'Копировать',
    demoKeyHint:
      'Ключ открыт для всех намеренно и меняется каждый день. Для скачивания ключ не нужен.',
    openDemo: 'Открыть демо',
    featuresTitle: 'Устроен как настоящий тайник',
    featuresIntro:
      'Большинство сервисов зашифрованного обмена файлами выдают ссылку, и у кого ссылка, у того и файлы. В Dead Drop ссылок нет. Как в настоящем тайнике, файлы ждут в скрытом месте, и привести к ним может только пароль.',
    f1Title: 'Пароль — это адрес',
    f1Body:
      'Тайник находят по ключу, вычисленному из его пароля. Нет ссылки, которая могла бы утечь через превью в чатах, историю браузера или логи прокси.',
    f2Title: 'Сервер не прочтёт ни строчки',
    f2Body:
      'Содержимое, имена и типы файлов шифруются в вашем браузере алгоритмом AES-256-GCM — тем же стандартом шифрования, что используют защищённые сайты. Сервер никогда не видит пароль и не может понять, какой тайник чей.',
    f3Title: 'Сжечь после скачивания',
    f3Body:
      'Это включено по умолчанию, поэтому файл удаляется, как только браузер получателя подтвердит, что полностью его расшифровал. Файлы, которые никто не скачал, удаляются сами в конце срока.',
    f4Title: 'Ключи загрузки вместо аккаунтов',
    f4Body:
      'Администратор выдаёт ключи загрузки со сроком действия и квотами и одной командой отзывает любой из них вместе со всеми его файлами. Для скачивания нужен только пароль.',
    f5Title: 'Никаких следов посетителей',
    f5Body:
      'Сервер не записывает IP-адреса, идентификаторы тайников, ключи и имена файлов ни в логи, ни в файлы, а прилагаемый конфиг nginx не ведёт журнал доступа.',
    f6Title: 'Трудно угадать',
    f6Body:
      'Чтобы открыть тайник, нужно решить задачу proof-of-work, а число попыток ограничено. Созданные коды несут 100 бит случайности, а свой пароль должен пройти проверку на стойкость.',
    fineprint:
      'Как и любое веб-приложение, которое шифрует в браузере, Dead Drop полагается на то, что сервер отдаёт неизменённый код. Каждый выпуск публикует хеши файлов своей страницы, а [[небольшая общедоступная утилита]] сверяет с этим списком страницу, которую отдаёт сервер. Если не хотите зависеть от чужого сервера, запустите свой — это займёт несколько минут.',
    selfHostIntro:
      'Работает как один процесс Node.js с одной папкой для данных, без базы данных и без зависимостей во время работы.',
    check1: 'Docker-образ для amd64 и arm64, без привилегий и только для чтения',
    check2: 'Конфиги для nginx, systemd и Compose в комплекте',
    check3: 'Большие файлы передаются частями и докачиваются после обрыва связи',
    check4: 'Ключи загрузки управляются из командной строки и применяются без перезапуска',
    installGuide: 'Руководство по установке',
    hosted:
      'Если не хотите заниматься сервером, разработчик Dead Drop ведёт отдельные экземпляры для компаний, каждый на домене самой компании: [[dead-drop.cloud]] (на английском).',
    terminalNote:
      'Затем поставьте его за HTTPS (конфиг nginx прилагается) и выдайте Алисе её ключ.',
    license:
      'Исходный код Dead Drop доступен, но это не open source. Используйте его по лицензии PolyForm Noncommercial или PolyForm Internal Use, на ваш выбор: для любых некоммерческих целей или для файлообмена вашей организации, в том числе с клиентами и партнёрами. Продавать его или предлагать другим как коммерческий сервис нельзя. [[Лицензия]]',
    footerSource: 'Исходный код на GitHub',
    footerDemo: 'Демо',
    copied: 'Скопировано',
    selected: 'Выделено',
    copiedMessage: 'Скопировано в буфер обмена.',
    copyFailedMessage: 'Не удалось скопировать. Текст выделен: скопируйте его вручную.',
    keyUnavailable: 'Ключ для демо сейчас недоступен. Попробуйте позже.',
  },
};

const KEY_PATTERN = /^ddk_[A-Za-z0-9_-]{43}$/;
const FEEDBACK_MS = 2000;

/** Our language for one tag, or null: the rules of the app's localeOf(). */
function localeOf(tag) {
  let parsed;
  try {
    parsed = new Intl.Locale(tag);
  } catch {
    return null; // not a well-formed tag, or no Intl.Locale
  }
  switch (parsed.language) {
    case 'en':
    case 'es':
    case 'ar':
    case 'ru':
      return parsed.language;
    case 'zh':
      if (parsed.script === 'Hant') return null;
      if (parsed.script === 'Hans') return 'zh-Hans';
      return parsed.region !== undefined && TRADITIONAL_REGIONS.has(parsed.region)
        ? null
        : 'zh-Hans';
    default:
      return null;
  }
}

/** The first of `languages` (most preferred first) that we have, or English. */
function pickLocale(languages) {
  for (const tag of languages) {
    if (typeof tag !== 'string') continue;
    const locale = localeOf(tag);
    if (locale !== null) return locale;
  }
  return 'en';
}

/** Puts `text` in `element`; each [[…]] goes into the element's next child element. */
function fill(element, text) {
  const slots = [...element.children];
  const parts = text.split(/\[\[(.*?)\]\]/);
  element.replaceChildren(
    ...parts.map((part, i) => {
      const slot = i % 2 === 1 ? slots.shift() : undefined;
      if (!slot) return part;
      slot.textContent = part;
      return slot;
    }),
  );
}

function translate(strings) {
  for (const element of document.querySelectorAll('[data-t]')) {
    const text = strings[element.dataset.t ?? ''];
    if (text !== undefined) fill(element, text);
  }
  for (const element of document.querySelectorAll('[data-t-label]')) {
    const text = strings[element.dataset.tLabel ?? ''];
    if (text !== undefined) element.setAttribute('aria-label', text);
  }
}

async function showDemoKey(t) {
  const box = document.getElementById('demo-key');
  const button = document.querySelector('[data-copy="demo-key"]');
  if (!box || !button) return;
  try {
    const response = await fetch('demo-key.txt', { cache: 'no-store' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const key = (await response.text()).trim();
    if (!KEY_PATTERN.test(key)) throw new Error('not an upload key');
    box.textContent = key;
    box.dir = 'ltr';
    box.dataset.state = 'ready';
    button.disabled = false;
  } catch {
    box.textContent = t('keyUnavailable');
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

function wireCopyButtons(t) {
  const announce = document.getElementById('announce');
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
        label.textContent = t('copied');
        message = t('copiedMessage');
      } catch {
        select(source);
        label.textContent = t('selected');
        message = t('copyFailedMessage');
      }
      if (announce) announce.textContent = message;
      clearTimeout(timer);
      timer = setTimeout(() => {
        label.textContent = idle;
      }, FEEDBACK_MS);
    });
  }
}

function start() {
  const locale = pickLocale(navigator.languages ?? [navigator.language]);
  const strings = TEXT[locale];
  const t = (key) => strings[key] ?? TEXT.en[key];
  const root = document.documentElement;
  if (locale !== 'en') {
    root.lang = locale;
    root.dir = RTL.has(locale) ? 'rtl' : 'ltr';
    root.dataset.i18n = 'pending'; // styles.css hides the page until its text is replaced
  }
  document.addEventListener(
    'DOMContentLoaded',
    () => {
      try {
        if (locale !== 'en') translate(strings);
      } finally {
        delete root.dataset.i18n;
      }
      wireCopyButtons(t);
      showDemoKey(t);
    },
    { once: true },
  );
}

// test/unit/deploy/landing.test.ts loads this script without a page.
if (typeof document === 'object') start();
