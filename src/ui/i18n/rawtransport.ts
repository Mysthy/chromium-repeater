export const RAWTRANSPORT_EN = {
  'rawtransport.title': 'Raw Transport',
  'rawtransport.subtitle':
    'Experimental scaffold (§11). Raw-socket transport — HTTP request smuggling, raw HTTP/2, the single-packet attack — is impossible from the extension sandbox and needs a separate native-messaging host installed outside the Web Store.',
  'rawtransport.scaffoldBanner':
    'Scaffold only: no smuggling is performed here. This screen validates the wire protocol and the native-host bridge; a real host binary is a separate, out-of-store deliverable.',
  'rawtransport.flagOff':
    'The raw-transport feature flag is off. Enable it in Settings → Experimental to probe for a native host.',
  'rawtransport.openSettings': 'Open Settings',
  'rawtransport.statusTitle': 'Native host status',
  'rawtransport.checking': 'Checking for a native host…',
  'rawtransport.recheck': 'Re-check',
  'rawtransport.available': 'A native host responded. Raw sends can be attempted (reference host echoes a stub).',
  'rawtransport.status.disabled': 'Disabled — the feature flag is off.',
  'rawtransport.status.unsupported': 'Unavailable — native messaging is not accessible in this context.',
  'rawtransport.status.notInstalled': 'Not installed — no native host answered. This is expected without the host binary.',
  'rawtransport.detail': 'Detail: {detail}',
  'rawtransport.hostName': 'Expected host name: {name}',
  'rawtransport.docsHint':
    'Reference host and install steps live in the repository under tools/native-host (developer-only, not shipped).',
} as const;

export const RAWTRANSPORT_RU: Record<keyof typeof RAWTRANSPORT_EN, string> = {
  'rawtransport.title': 'Сырой транспорт',
  'rawtransport.subtitle':
    'Экспериментальный каркас (§11). Транспорт через сырые сокеты — контрабанда HTTP-запросов, сырой HTTP/2, атака одним пакетом — невозможен из песочницы расширения и требует отдельного хоста нативных сообщений, установленного вне Web Store.',
  'rawtransport.scaffoldBanner':
    'Только каркас: контрабанда здесь не выполняется. Экран проверяет протокол обмена и мост к нативному хосту; настоящий бинарный хост — отдельная поставка вне магазина.',
  'rawtransport.flagOff':
    'Флаг функции сырого транспорта выключен. Включите его в «Настройки → Экспериментальное», чтобы проверить наличие нативного хоста.',
  'rawtransport.openSettings': 'Открыть настройки',
  'rawtransport.statusTitle': 'Статус нативного хоста',
  'rawtransport.checking': 'Проверка наличия нативного хоста…',
  'rawtransport.recheck': 'Проверить снова',
  'rawtransport.available': 'Нативный хост ответил. Можно пробовать сырые отправки (эталонный хост отдаёт заглушку).',
  'rawtransport.status.disabled': 'Отключено — флаг функции выключен.',
  'rawtransport.status.unsupported': 'Недоступно — нативные сообщения недоступны в этом контексте.',
  'rawtransport.status.notInstalled': 'Не установлен — нативный хост не ответил. Это ожидаемо без бинарного хоста.',
  'rawtransport.detail': 'Подробности: {detail}',
  'rawtransport.hostName': 'Ожидаемое имя хоста: {name}',
  'rawtransport.docsHint':
    'Эталонный хост и шаги установки лежат в репозитории в tools/native-host (только для разработчиков, не поставляется).',
};
