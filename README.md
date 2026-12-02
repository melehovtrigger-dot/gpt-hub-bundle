# gpt-hub-bundle

Переносимый пакет для подключения чатов ChatGPT (через Local Commander / UTK bridge) к DeepSeek Harness как субагентов — **без расхода API-квоты**.

Содержит:
- `plugin/` — dsh-плагин `@dsh-external/dsh-gpt-hub` (тулы `gpt_hub_send / gpt_hub_wait / gpt_hub_list_agents / gpt_hub_status / gpt_hub_start`).
- `hub/` — файловый хаб (inbox/outbox-почта), nudger (будит чат через Chrome CDP), стартовые скрипты, инструкции для чатов.
- `install.ps1` — установщик.
- `docs/DEVICES.md` — **обязательно к прочтению при установке на вторую машину**: как разведены устройства в одном аккаунте.

## Мультимашинная схема (важно при установке на второй ПК)

В одном аккаунте ChatGPT может быть несколько компьютеров, на каждом свой хаб. Если все они указывают на один чат, чат открывает сеанс Local Commander на случайном устройстве: задача либо падает с `PATH_NOT_FOUND`, либо выполняется **на чужой машине**. Поэтому:

1. **Свой проект ChatGPT на машину** — со своими «Инструкциями» из `hub/PROJECT_INSTRUCTION.md`.
2. **Свой чат и свой агент с машинным префиксом** (`HOME-A001`, `WORK-A001`); в `hub/nudger/agents.json` — только адреса чатов этой машины.
3. **Поле `machine` в протоколе**: плагин кладёт `machine` в `inbox.json` и отклоняет ответ с чужим значением (статус `wrong-machine`).

Подробности, список правок и порядок установки — в [`docs/DEVICES.md`](docs/DEVICES.md).


## Требования на целевой машине

- Windows, Node.js ≥ 20 (npm), Google Chrome.
- dsh (DeepSeek Harness) с профилем `web` и каталогом `~\.dsh`.
- В ChatGPT: подключены MCP Local Commander и UTK bridge (имя ПК подставится само).

## Установка

```powershell
powershell -ExecutionPolicy Bypass -File install.ps1
```

Параметры (необязательно):
- `-HubPath` — куда ставить хаб (по умолчанию `%USERPROFILE%\gpt-hub`).
- `-DshHome` — где лежит dsh-home (по умолчанию `%USERPROFILE%\.dsh`).

Установщик: копирует плагин в `~\.dsh\profiles\node_modules\@dsh-external\dsh-gpt-hub\`, раскладывает хаб в `-HubPath` (подставляя реальные пути в инструкции), ставит `playwright-core`, добавляет запись в `~\.dsh\cordis.patch.yml`.

## После установки

1. **Перезапустите dsh** (плагин грузится при старте).
2. В ChatGPT создайте **Проект** и вставьте в его инструкции содержимое `hub\PROJECT_INSTRUCTION.md` (пути уже подставлены под эту машину).
3. Создайте чат в проекте, первое сообщение: `Ты — агент A001.`
4. Запишите URL этого чата в `hub\nudger\agents.json` (ключ `A001`).
5. Запустите `hub\start.ps1` (или из dsh вызовите тул `gpt_hub_start`) — поднимутся Chrome (CDP) и nudger.

## Использование

Из dsh (нативные тулы):
- `gpt_hub_send(agent_id, prompt)` → `taskId`
- `gpt_hub_wait(agent_id, task_id, timeout_sec)` → `{status, text}`
- `gpt_hub_list_agents()`, `gpt_hub_status()`, `gpt_hub_start()`

Nudger сам будит чат при новой задаче и сам открывает вкладку чата, если она закрыта.

## Масштабирование

Для второго агента: новый чат в проекте (`Ты — агент A002.`), запись `A002` в `agents.json`, каталог `agents\A002` создастся при первой отправке.

## Примечания

- `chrome-profile` и логины **не** переносятся — на новой машине войдите в ChatGPT в окне, которое открывает `start.ps1` / `gpt_hub_start`.
- Если сессия ChatGPT истечёт — залогиньтесь заново в том же окне (nudger вкладку открывает, но не логинится).
- `hub\AGENT_PROMPT.md` — старый busy-poll вариант инструкции (оставлен как запасной); основной — `PROJECT_INSTRUCTION.md` (реактивный).
