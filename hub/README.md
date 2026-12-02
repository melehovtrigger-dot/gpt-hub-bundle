# gpt-hub — файловый хаб для субагентов GPT

Хаб, через который dsh раздаёт задачи чатам ChatGPT, подключённым к этому ПК
через Local Commander (https://localcmd.app). Каждый чат — автономный агент,
который опрашивает свой inbox-файл и пишет результат в outbox-файл.

## Структура

```
gpt-hub/
  AGENT_PROMPT.md         инструкция, которую вставляют в чат-агент
  hub.ps1                 хелпер dsh-стороны (init/send/wait/status/list)
  agents/A001/inbox.json  задача для агента (пишет dsh)
  agents/A001/outbox.json результат агента (пишет чат GPT)
  done/                   отработанные outbox (пишет dsh после сбора)
```

## Контракт файлов (строго JSON)

inbox.json:

```json
{"taskId":"t-...","agentId":"A001","prompt":"текст задачи"}
```

outbox.json:

```json
{"taskId":"t-...","agentId":"A001","status":"done|error","text":"ответ"}
```

## Жизненный цикл задачи

1. dsh: `send` — создаёт `inbox.json` с новым `taskId`.
2. Агент (чат GPT): опрашивает `inbox.json`, выполняет `prompt`, пишет `outbox.json`.
3. dsh: `wait` — ждёт `outbox.json` с тем же `taskId`, читает `text`,
   перемещает outbox в `done/<taskId>.json` и удаляет `inbox.json`.

## Как создать чат-агента

1. В ChatGPT создайте новый чат на нужной модели (указана «gpt 6.2»).
2. Вставьте содержимое `AGENT_PROMPT.md` как первое сообщение. Для второго и
   следующих агентов замените в нём `A001` на `A002`, `A003`, и т.д.
3. Отправьте. Чат начнёт опрашивать хаб.

## Хелпер dsh-стороны

```powershell
powershell -ExecutionPolicy Bypass -File hub.ps1 -Action init
powershell -ExecutionPolicy Bypass -File hub.ps1 -Action send   -AgentId A001 -Prompt "суммируй ..."
powershell -ExecutionPolicy Bypass -File hub.ps1 -Action wait   -AgentId A001 -TaskId t-... -TimeoutSec 600
powershell -ExecutionPolicy Bypass -File hub.ps1 -Action status
powershell -ExecutionPolicy Bypass -File hub.ps1 -Action list
```

Хост — Windows PowerShell 5.1, поэтому запуск `.ps1` требует `-ExecutionPolicy Bypass`.
Помощник dsh вызывает эти команды сам (с обходом политики). Файлы хаба — UTF-8 без BOM;
хелпер пишет и читает их в явном UTF-8.

`send` возвращает JSON `{"taskId":"..."}` — этот `taskId` передаётся в `wait`.
`wait` печатает результат как JSON `{"status":"done|error|timeout","text":"..."}`.

## Нативный dsh-плагин

Хаб оформлен как внешний dsh-плагин `@dsh-external/dsh-gpt-hub`
(`~\.dsh\profiles\node_modules\@dsh-external\dsh-gpt-hub\`), зарегистрированный в
`~\.dsh\cordis.patch.yml`. После перезапуска dsh агент получает 4 тула вместо
PowerShell-вызовов: `gpt_hub_send`, `gpt_hub_wait`, `gpt_hub_list_agents`,
`gpt_hub_status`. Логика ядра — в `hub.mjs` (чистый Node `fs`, UTF-8).

## Ограничения прототипа

- Одна незавершённая задача на агента: `send` откажет, пока `inbox.json` занят.
- Чат «живёт» пока длится его ответ; при упоре в лимит скажите ему «продолжай».
- Идемпотентность: если чат перезапустился, он сверяет `taskId` в outbox и не
  повторяет уже выполненную задачу.
- Кодировка: хаб предполагает, что Local Commander пишет `outbox.json` в UTF-8.
  Если ответ придёт в «кракозябрах» — добавим определение кодировки в хелпер.
