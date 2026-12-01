<p align="center">
  <img src="img/antigravity_logo.png" alt="Логотип Antigravity" width="120"/>
</p>

<h1 align="center">Antigravity-Proxy</h1>

<p align="center">
  <b>🚀 Стабильная работа Antigravity через прокси без режима TUN</b>
</p>

<p align="center">
  <a href="https://github.com/yuaotian/antigravity-proxy/actions"><img src="https://github.com/yuaotian/antigravity-proxy/actions/workflows/build.yml/badge.svg" alt="Статус сборки"/></a>
  <a href="LICENSE.txt"><img src="https://img.shields.io/badge/license-BSD--2--Clause-blue.svg" alt="Лицензия"/></a>
  <img src="https://img.shields.io/badge/platform-Windows%20x86%20%7C%20x64-lightgrey.svg" alt="Платформа"/>
</p>

<p align="center">
  <a href="README.md">🇨🇳 中文</a> |
  <a href="README_EN.md">🇬🇧 English</a>
</p>

---

## Введение

Antigravity-Proxy — это патч прокси (DLL), который начинает работать, как только его положить в каталог установки Antigravity:

- проксирует только процессы Antigravity и не затрагивает остальной трафик системы;
- не требует ни режима TUN, ни прав администратора;
- поддерживает прокси SOCKS5 / HTTP (в том числе с аутентификацией по логину и паролю);
- поддерживает **Antigravity IDE**, **Antigravity** (настольная версия) и **Antigravity CLI** (`agy`);
- проксирует Antigravity, используемый через ACP в **JetBrains / Zed / VS Code** и других редакторах (`agy acp` и `agy_acp_server` из ACP Registry);
- для Antigravity IDE есть расширение: состояние прокси, визуальные настройки, живой журнал, проверка внешнего IP/Gemini, самообновление расширения и автоматическое восстановление патча после обновления IDE.

## Спонсор

> 📣 **Есть место для рекламы**: в этом README доступны платные размещения для прокси-IP, облачных сервисов и инструментов разработки — картинка + ссылка + короткий текст, оплата за месяц. Связаться: WeChat **`JavaRookie666`** (приоритетный канал) или Telegram [@yuaotian](https://t.me/yuaotian).

<table>
  <tr>
    <td align="center" colspan="2">
      <a href="https://www.ipwo.net/?ref=githubantigravityproxy">
        <img src="img/ad/ipwo.jpg" alt="Резидентные прокси IPWO — 195+ регионов, более 90 млн активных IP" width="100%"/>
      </a>
    </td>
  </tr>
  <tr>
    <td colspan="2">
      <b>Резидентные прокси IPWO</b> охватывают более 195 стран и регионов и располагают более 90 млн активных резидентных IP; доступны ротационные, статические и безлимитные тарифы.<br/>
      Подходит для трансграничной электронной коммерции, работы в зарубежных соцсетях, SEO-мониторинга, проверки рекламы и сбора данных — гибкое сетевое подключение для глобального бизнеса.
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">💡 <b>Статический IP от 9.9</b></td>
    <td align="center" width="50%">🎟️ Промокод <code>0200</code> (скидка 10%)</td>
  </tr>
  <tr>
    <td align="center" colspan="2">
      <a href="https://www.ipwo.net/?ref=githubantigravityproxy"><b>👉 Перейти к выбору IPWO</b></a>
    </td>
  </tr>
</table>

<!-- Период размещения: 2026-11-09 ~ 2026-12-09 (только в исходнике, не отображается) -->

<table>
  <tr>
    <td align="center" colspan="2">
      <a href="https://www.deepsiderapi.com/?utm_source=antigravity-proxy">
        <img src="img/ad/deepsider-api.jpg" alt="deepsiderapi — единый API для GPT, Claude, Gemini и DeepSeek" width="100%"/>
      </a>
    </td>
  </tr>
  <tr>
    <td colspan="2">
      <b>deepsiderapi</b><br/>
      Единый API для работы с GPT, Claude, Gemini, DeepSeek и другими ведущими моделями. Запросы идут по официальным каналам поставщиков, без пулов аккаунтов и обратной разработки. Цены на запросы — от 29 % официальных тарифов. Статистика в реальном времени показывает объём использования и расходы, помогая снизить затраты на работу с ИИ.
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">💡 <b>От 29 % официальной цены</b></td>
    <td align="center" width="50%">📊 Статистика в реальном времени</td>
  </tr>
  <tr>
    <td align="center" colspan="2">
      <a href="https://www.deepsiderapi.com/?utm_source=antigravity-proxy"><b>👉 Подключиться к deepsiderapi</b></a>
    </td>
  </tr>
</table>

## Установка

### Способ 1: маркетплейс Antigravity IDE (рекомендуется)

Для Antigravity IDE сначала установите расширение из Open VSX:

- [Страница Open VSX](https://open-vsx.org/extension/yuaotian/antigravity-proxy)
- Найдите `Antigravity Proxy` в представлении расширений или выполните:

```powershell
& "$env:LOCALAPPDATA\Programs\Antigravity IDE\bin\antigravity-ide.cmd" --install-extension yuaotian.antigravity-proxy
```

После установки выполните `Reload Window`. При первом запуске расширение восстановит `version.dll`. Если поиск в маркетплейсе не находит расширение, используйте VSIX / командную строку из раздела «Расширение для Antigravity IDE»; если не поможет — онлайн-скрипт ниже.

### Способ 2: онлайн-скрипт установки (desktop / CLI / резерв для расширения)

Вставьте в PowerShell и выполните:

```powershell
[Net.ServicePointManager]::SecurityProtocol=3072; & ([scriptblock]::Create((New-Object Net.WebClient).DownloadString('https://raw.githubusercontent.com/yuaotian/antigravity-proxy/main/scripts/install-online.ps1')))
```

Скрипт сам определит установленные продукты, скачает нужную версию с проверкой SHA256, развернёт патч и `config.json`, а для Antigravity IDE заодно установит расширение. Существующий `config.json` не перезаписывается. Порядок загрузки: локальный прокси (переменная окружения или системный прокси, только если порт доступен) → зеркала → напрямую GitHub, до 3 попыток на каждый источник.

Параметры добавляйте в конец команды, например `... install-online.ps1'))) -Product ide`:

| Параметр | Описание |
|:--|:--|
| `-Product ide\|desktop\|cli\|all` | Установить только указанный продукт (по умолчанию, если найдено несколько, скрипт спросит) |
| `-Version 2.5` | Установить указанную версию (по умолчанию — последнюю) |
| `-InstallDir <каталог>` | Указать каталог установки вручную (каталог основной программы) |
| `-ProxyPort 7897` | Указать порт локального прокси (по умолчанию определяется автоматически) |
| `-Yes` | Устанавливать без вопросов |
| `-ExtensionOnly` | Установить только расширение для IDE; патч и конфигурация не меняются (можно при запущенной IDE) |

> Если скрипт не скачивается, включите «системный прокси» в прокси-клиенте и повторите попытку. Перед развёртыванием полностью закройте приложение, в которое ставите патч (для `-ExtensionOnly` не нужно).
> Скрипт работает во встроенной в Windows 10 / 11 Windows PowerShell 5.1 и в PowerShell 7.

### Способ 3: скачать пакет релиза

Скачайте из [Releases](https://github.com/yuaotian/antigravity-proxy/releases) (для 32-разрядных программ выбирайте `x86`):

| Файл | Для чего |
|:--|:--|
| `antigravity-proxy-vX-ide-win-x64.zip` | Antigravity IDE (`Antigravity IDE.exe`), Antigravity, настольная версия (`Antigravity.exe`) |
| `antigravity-proxy-vX-cli-win-x64.zip` | Antigravity CLI (`agy.exe`) |
| `antigravity-proxy-vX-ide-extension-win-x64.vsix` | Расширение для IDE (уже есть в `ide/` пакета для IDE) |
| `SHA256SUMS.txt` | Контрольные суммы |

**Распакуйте вне каталога установки** (например, в `%LOCALAPPDATA%\antigravity-proxy\`): эти файлы понадобятся позже для восстановления патча. Затем выберите любой вариант:

- **`setup.bat`**: мастер настройки; создаёт отдельный ярлык запуска «Antigravity (Прокси)», который при каждом запуске возвращает патч, удалённый обновлением;
- **`doctor.bat`**: развёртывание / проверка / восстановление одной командой (подробнее: [docs/doctor.md](docs/doctor.md));
- **ручное копирование**: для IDE / настольной версии скопируйте все файлы из `ide/` в каталог основной программы; для CLI — файлы из `cli/` в каталог с `agy.exe`. Не смешивайте `ide/` и `cli/`.

Каталоги установки по умолчанию (если не можете найти: правой кнопкой по ярлыку → «Расположение файла»):

| Продукт | Каталог |
|:--|:--|
| Antigravity IDE | `%LOCALAPPDATA%\Programs\Antigravity IDE` |
| Antigravity | `%LOCALAPPDATA%\Programs\Antigravity` |
| Antigravity CLI | `%LOCALAPPDATA%\agy\bin` (или выполните `where agy`) |

После развёртывания перезапустите приложение.

## Расширение для Antigravity IDE

- **Строка состояния**: один элемент внизу; щелчок открывает панель настроек. Внешний IP/провайдер, результат Gemini и обновления расширения — в той же всплывающей карточке;
- **Боковая панель**: состояние патча/конфигурации/прокси/доступности, внешний IP, три уровня проверки Gemini, живой журнал и быстрые действия; обновление вынесено в компактную иконку заголовка (без отдельной карточки), глобус переключает 中 / EN / RU;
- **Окно журнала**: встроено в нижнюю панель; фильтр по уровню, поиск по ключевым словам, пауза/копирование, открытие файла/папки; область журнала в боковой панели стала выше (примерно +8 строк);
- **Панель настроек**: визуальное изменение прокси, перед сохранением можно «Проверить подключение», старая конфигурация автоматически копируется в резерв; селектор языка в верхней панели применяется сразу;
- **Первая настройка**: если прокси недоступен, расширение само открывает настройки и ищет прокси на компьютере (текущая конфигурация, настройки прокси IDE, системный прокси, переменные окружения, распространённые порты) и подставляет найденный одним щелчком;
- **Проверка Gemini**: три уровня (сеть / регион Gemini API / сессия Antigravity), настраиваемый интервал, результат дублируется в боковой панели;
- **Защита патча**: если обновление IDE удалило патч, при следующем запуске он восстанавливается автоматически (с предложением перезапустить IDE);
- **Самообновление**: локальный прокси → зеркало GitHub → напрямую, перед установкой проверяется SHA256;
- **Сводка беседы в чате Agent**: с входящей в комплект `version.dll` в строке заголовка чата и рядом с выбором модели показываются ввод / вывод / занятость контекста, квоты на 5 часов и на неделю, скорость вывода и токены за сегодня; по клику открывается панель «Обзор сессии» или «Квоты и использование». Четыре стиля (A текст / B капсулы / C значки / D шкалы); поля можно отмечать и переупорядочивать;
- **Монитор сессий**: команда «Open Session Monitor» показывает расход токенов, оценку стоимости, цены и настройки сводки (только чтение);
- **Цены моделей**: приоритет — ваши цены > официальные цены Google / Anthropic, синхронизируемые с models.dev раз в сутки > встроенные цены; при сбое синхронизации происходит тихий откат, её можно отключить параметром `antigravityProxy.summary.priceSync`;
- **Подробности вызовов MCP** (настольный клиент, по умолчанию выключено): после включения по клику на вызов MCP в разделе «Активность» видны его параметры и возвращаемое значение; содержимое шагов читается из базы сессий по требованию, не кэшируется и не пишется на диск, поля, похожие на секреты, маскируются, длинные значения обрезаются;
- интерфейс: 中文 / English / Русский, по умолчанию — язык IDE.

### Установка расширения (рекомендуется: Open VSX)

**Лучший вариант**: откройте [Antigravity Proxy в Open VSX](https://open-vsx.org/extension/yuaotian/antigravity-proxy) или найдите `Antigravity Proxy` в представлении расширений. Также можно установить из маркетплейса через CLI:

```powershell
& "$env:LOCALAPPDATA\Programs\Antigravity IDE\bin\antigravity-ide.cmd" --install-extension yuaotian.antigravity-proxy
```

После установки выполните `Reload Window`; при первом запуске расширение восстановит `version.dll`.

**Если поиск не находит / установка не удалась:**

1. Скачайте VSIX со [страницы Open VSX](https://open-vsx.org/extension/yuaotian/antigravity-proxy) или из [GitHub Releases](https://github.com/yuaotian/antigravity-proxy/releases);
2. Представление «Расширения» → `…` → «Установить из VSIX…»; или:

```powershell
$vsix = Join-Path $env:TEMP "antigravity-proxy-2.6.3.vsix"
[Net.ServicePointManager]::SecurityProtocol = 3072
Invoke-WebRequest "https://open-vsx.org/api/yuaotian/antigravity-proxy/2.6.3/file/yuaotian.antigravity-proxy-2.6.3.vsix" -OutFile $vsix
& "$env:LOCALAPPDATA\Programs\Antigravity IDE\bin\antigravity-ide.cmd" --install-extension $vsix --force
```

(замените версию на актуальную; можно также скачать VSIX из GitHub Releases и указать его путь.)

**Если всё ещё не работает: онлайн-скрипт (только расширение, напрямую GitHub):**

```powershell
[Net.ServicePointManager]::SecurityProtocol=3072; & ([scriptblock]::Create((New-Object Net.WebClient).DownloadString('https://raw.githubusercontent.com/yuaotian/antigravity-proxy/main/scripts/install-online.ps1'))) -ExtensionOnly -Yes
```

| Строка состояния | Значение |
|:--|:--|
| `Прокси 7890` | Патч работает, порт прокси доступен |
| `Прокси · нет agy.exe` | В `target_processes` нет фонового процесса IDE, чат не идёт через прокси; нажмите «Добавить» во всплывающей подсказке |
| `Прокси · нужен перезапуск` | Конфигурация или патч обновлены, изменения вступят в силу после перезапуска IDE |
| `Прокси 7890 недоступен` | Прокси-клиент не запущен или указан неверный порт |
| `Нет патча прокси` / `Ошибка конфигурации` | `version.dll` удалён / `config.json` отсутствует или не разбирается |
| `Прокси отключён` | `proxy.port = 0`, все соединения напрямую |

| Параметр | По умолчанию | Описание |
|:--|:--|:--|
| `antigravityProxy.language` | `auto` | Язык интерфейса: `auto` (как в системе / IDE, если язык не определён — китайский упрощённый) / `zh-cn` / `en` / `ru`; по умолчанию `auto` |
| `antigravityProxy.patchGuard.autoRestore` | `true` | При запуске автоматически восстанавливать патч, удалённый обновлением |
| `antigravityProxy.statusBar.enabled` | `true` | Показывать элемент в строке состояния |
| `antigravityProxy.statusBar.probeIntervalSeconds` | `60` | Интервал проверки доступности прокси (секунды); `0` — проверять только при запуске и после сохранения |
| `antigravityProxy.summary.enabled` | `true` | Показывать сводку беседы в чате Agent (нужна `version.dll` из комплекта; после установки один раз перезапустите IDE) |
| `antigravityProxy.summary.style` | `a` | Стиль сводки: `a` текст / `b` капсулы / `c` значки / `d` шкалы |
| `antigravityProxy.summary.unit` | `cn` | Единицы чисел токенов: `cn` = 万 / 亿, `en` = K / M / B |
| `antigravityProxy.summary.titleFields` | `["io", "ctx"]` | Поля в строке заголовка; любые из `io` `ctx` `tps` `hit` `total` `ttft` `cost`, порядок задаёт приоритет |
| `antigravityProxy.summary.usageFields` | `["q5", "qw", "tps", "today"]` | Поля рядом с выбором модели; любые из `q5` `qw` `tps` `today` `todayCost` `qOther` |
| `antigravityProxy.summary.priceSync` | `true` | Раз в сутки синхронизировать цены моделей с models.dev (только официальные записи Google / Anthropic); ваши цены приоритетнее |
| `antigravityProxy.summary.prices` | `{}` | Ваши цены (доллары за миллион токенов), например `{ "Gemini 3 Pro (High)": { "input": 2, "cacheRead": 0.2, "output": 12 } }` |

### Скриншоты

| 简体中文 | English | Русский |
|:--:|:--:|:--:|
| ![Китайский интерфейс](docs/images/ide-extension/logview.zh-cn.png) | ![English UI](docs/images/ide-extension/logview.png) | ![Русский интерфейс](docs/images/ide-extension/logview.ru.png) |

> Снимки сделаны в Antigravity IDE 1.107.0 (Windows): боковая панель и встроенная панель «Журнал прокси». Язык оболочки IDE зависит от IDE; тексты расширения — от `antigravityProxy.language`.

Подробнее: [docs/ide-extension.md](docs/ide-extension.md).

## Конфигурация

Файл конфигурации — `config.json` в каталоге установки. Чаще всего в нём меняют адрес прокси:

```json
{
  "proxy": {
    "host": "127.0.0.1",
    "port": 7890,
    "type": "socks5",
    "username": "",
    "password": ""
  }
}
```

- `type`: `socks5` (рекомендуется) или `http`; `port` со значением `0` означает, что все соединения идут напрямую;
- изменить можно через панель настроек расширения IDE или открыв в браузере `config-web.html` из пакета релиза (отредактировать и экспортировать);
- после изменения перезапустите приложение;
- все параметры (целевые процессы, правила маршрутизации, IPv6 / UDP и др.) описаны в [docs/configuration.md](docs/configuration.md).

## Другие редакторы (ACP)

Если Antigravity используется через ACP в JetBrains, Zed, VS Code (расширение ACP Client) и других редакторах, агента запускает сам редактор, поэтому для работы через прокси нужна обёртка `agy-acp-proxy.exe`:

- **Пользователям Antigravity IDE**: нажмите «ACP-прокси для других редакторов» на боковой панели расширения — оно найдёт `agy acp` / `agy_acp_server.exe` из Registry, запишет настройки JetBrains или скопирует настройки Zed / VS Code;
- **Вручную**: укажите в редакторе команду агента `cli/agy-acp-proxy.exe` из пакета релиза, а настоящего агента передайте аргументами, например `["C:\\Users\\<вы>\\.gemini\\bin\\agy.exe", "acp"]`;
- Принцип работы, примеры и проверка: [docs/acp.md](docs/acp.md) (на китайском).

## Патч перестал работать после обновления приложения

Автообновление Antigravity может удалить файлы патча из каталога установки:

- **Antigravity IDE**: расширение восстановит патч при следующем запуске, просто перезапустите IDE по запросу;
- **Antigravity (настольная версия)**: при запуске через ярлык «Antigravity (Прокси)» патч возвращается автоматически; либо запустите `doctor.bat -Action Repair` из пакета релиза;
- **Antigravity CLI**: запустите `doctor.bat -Action Repair` из пакета релиза или повторите онлайн-установку.

Пакет релиза при онлайн-установке хранится в `%LOCALAPPDATA%\antigravity-proxy\<версия>\`; команда восстановления также выводится в конце установки.

## Частые вопросы

**Чат выдаёт ошибку `Agent execution terminated due to error` / `User location is not supported`?**
Чаще всего сервер не принимает выходной IP-адрес прокси (обычно это IP дата-центров / хостингов) — попробуйте узел с обычным домашним IP. Если в журнале патча есть «已注入新建进程» (внедрено в новый процесс) и «SOCKS5: 隧道建立成功» (туннель установлен), сам патч работает. Подробнее: [docs/agent-ip-diagnosis.md](docs/agent-ip-diagnosis.md).

**Трафик не идёт через прокси, главная страница пустая?**
Сначала запустите `doctor.bat` (проверка без изменений): он покажет, отсутствует ли патч, не загружен ли он, недоступен ли порт прокси или `proxy.type` не соответствует протоколу порта, и подскажет, что делать дальше.

**В ошибках упоминается `198.18.x.x` (отказ / тайм-аут)?**
`198.18.x.x` — внутренний адрес-заглушка (FakeIP), который патч назначает доменным именам, а не настоящий адрес назначения. Если он появляется в ошибке, обычно это значит, что **не удалось подключиться к прокси**: проверьте, что прокси-клиент запущен, порт указан верно и `proxy.type` соответствует протоколу порта (смешанный порт принимает оба; для порта только HTTP нужен `http`). `doctor.bat` определяет протокол порта автоматически.

**Где журналы?**
`<каталог установки>\logs\proxy-YYYYMMDD.log`; если в каталог нельзя писать — `%TEMP%\antigravity-proxy-logs\`.

**Ошибка при запуске?**

| Ошибка | Решение |
|:--|:--|
| `0xC0000142` / `0xC000007B` | Архитектура патча не совпадает с программой (x86 / x64) — возьмите подходящую версию; либо не хватает библиотек времени выполнения — установите набор библиотек времени выполнения Microsoft [`microsoft/微软常用运行库合集-2025.exe`](microsoft/微软常用运行库合集-2025.exe) |
| `0xC0000135` / нет `VCRUNTIME140_1.dll` | Установите набор библиотек, указанный выше |
| `0xC0000906` | Заблокировано защитным ПО — добавьте каталог установки в исключения |
| `10061` / `10060` в журнале | Прокси-клиент не запущен или неверный порт / истекло время ожидания подключения; если журнал сообщает, что порт похож на HTTP или SOCKS5, измените `proxy.type` |

**Работает ли в WSL?**
Нет: патч действует только на процессы Windows. Альтернативы для WSL — в [docs/wsl.md](docs/wsl.md).

Дополнительные шаги диагностики — в [docs/troubleshooting.md](docs/troubleshooting.md); если проблема не решена, создайте [Issue](https://github.com/yuaotian/antigravity-proxy/issues) и приложите журналы и `config.json` (без пароля).

## Документация

| Документ (на китайском) | Содержание |
|:--|:--|
| [docs/configuration.md](docs/configuration.md) | Все параметры конфигурации, правила маршрутизации, IPv6 / UDP, проксирование других программ |
| [docs/troubleshooting.md](docs/troubleshooting.md) | Руководство по устранению неполадок, коды ошибок |
| [docs/doctor.md](docs/doctor.md) | Скрипт развёртывания / проверки / восстановления |
| [docs/ide-extension.md](docs/ide-extension.md) | Расширение для IDE |
| [docs/acp.md](docs/acp.md) | Прокси для Antigravity через ACP в других редакторах (agy acp / agy-acp-server) |
| [docs/wsl.md](docs/wsl.md) | Альтернативы для WSL |
| [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) | Сборка, принцип работы, доработка |

## Сборка

Нужны Visual Studio 2022 (разработка классических приложений на C++) и CMake. Выполните `.\build.ps1` — все артефакты появятся в `output/`. Подробнее: [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).

## Лицензия

[BSD-2-Clause](LICENSE.txt). Авторские права на часть MinHook принадлежат Tsuda Kageyu (`AUTHORS.txt` — список авторов MinHook).

## Об авторе

**煎饼果子（86）**, независимый разработчик.

| Платформа | Данные |
|------|------|
| **WeChat** | JavaRookie666 |
| **Telegram** | [@yuaotian](https://t.me/yuaotian) |
| **GitHub** | [@yuaotian](https://github.com/yuaotian) |

Если проект вам помог, поставьте ⭐, поделитесь им с теми, кому он пригодится, или создайте Issue / PR.

<table>
  <tr>
    <td align="center">
      <img src="img/wx_add_qr.png" alt="QR-код WeChat" width="200"/><br/>
      <sub>Добавить в WeChat</sub>
    </td>
    <td align="center">
      <img src="img/wx_gzh_qr.jpg" alt="QR-код официального аккаунта" width="200"/><br/>
      <sub>Подписаться на официальный аккаунт</sub>
    </td>
    <td align="center">
      <img src="img/qun-23.jpg" alt="QR-код группы WeChat" width="200"/><br/>
      <sub>🔥 Вступить в группу WeChat</sub>
    </td>
  </tr>
</table>

### Поддержать автора

Если проект вам помог, можете угостить автора кофе ☕

<table>
  <tr>
    <td align="center">
      <img src="img/wx_zsm.jpg" alt="QR-код для пожертвования через WeChat" width="200"/><br/>
      <sub>Пожертвование через WeChat</sub>
    </td>
    <td align="center">
      <img src="img/zfb.png" alt="QR-код Alipay" width="200"/><br/>
      <sub>Пожертвование через Alipay</sub>
    </td>
  </tr>
</table>

## Об источнике псевдокода (pseudocode_dll)

`pseudocode_dll/` содержит псевдокод, полученный декомпиляцией DLL из сообщения на форуме (Binary Ninja / IDA Hex-Rays). Он нужен только для разбора сбоев в Windows 11 и для сравнения при изучении:

- он не участвует в сборке и выпуске проекта; код проекта написан с нуля и поддерживается автором, это не исходный код оригинальной DLL;
- репозиторий не распространяет DLL из исходного сообщения; чтобы её получить, перейдите в исходную тему: https://linux.do/t/topic/1189424;
- если автор исходного сообщения хочет удалить эти материалы, создайте Issue — я сразу этим займусь.

## Источники и благодарности

- [agy-powertools](https://github.com/WhiteBr1ck/agy-powertools) (автор WhiteBr1ck, лицензия MIT) — инструмент расширения для настольного клиента Antigravity. Оценка стоимости и список цен, панель использования и пометка падения кэша на странице монитора опираются на его идеи и приёмы взаимодействия. Спасибо автору за открытый исходный код;
- agy-powertools охватывает только настольный клиент. Расширение для IDE внедряется и получает данные совсем иначе, поэтому эта часть исследована и реализована самим проектом. Заимствованы только идеи: весь код написан самостоятельно, исходный код напрямую не копировался (если код когда-нибудь будет приведён напрямую, уведомление об авторских правах MIT сохранится);
- встроенные цены Gemini по умолчанию (USD за миллион токенов) взяты со [страницы цен Google AI Studio](https://aistudio.google.com/docs/pricing). Оценка стоимости приведена только для справки: Antigravity фактически тарифицирует по квоте.

---

<p align="center">
  <sub>Made with ❤️ by 煎饼果子（86）</sub>
</p>
