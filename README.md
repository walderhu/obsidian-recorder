# Voice Recorder Transcription for Obsidian

Локальный плагин диктофона: записывает голос, показывает `REC` справа сверху,
останавливается кнопкой или после паузы и вставляет готовую транскрипцию в
текущую Markdown-заметку.

## Использование

1. Включить `Voice Recorder Transcription` в Community plugins Obsidian.
2. В настройках плагина указать API key для личного тестирования или URL
   собственного backend endpoint.
3. Открыть заметку и нажать иконку микрофона в ribbon либо команду
   `Start/stop voice recording`.

По умолчанию используется `gpt-4o-mini-transcribe`, русский language hint и
отправка записи только в конце. Это не realtime: один запрос дешевле и не
вставляет промежуточные ошибочные фрагменты.

## API contract

`main.js` самодостаточен для загрузчика Obsidian и использует `requestUrl`
(без CORS-проблем). Та же логика отдельно сохранена в
`transcription-client.js` для будущего сайта или backend. Endpoint получает
`multipart/form-data`:

- `file`: `recording.webm` или `recording.ogg`
- `model`: модель транскрибации
- `response_format`: `text`
- `language`: необязательный языковой hint
- `prompt`: необязательная подсказка для транскрибации

Ответ может быть plain text или JSON вида `{ "text": "..." }`. Этот контракт
можно сохранить для backend сайта и Telegram-бота.

## Безопасность ключа

Прямой OpenAI endpoint удобен для локальной проверки, но ключ сохраняется в
локальных данных плагина. Для публикуемого плагина или сайта нельзя отдавать
OpenAI API key клиенту: backend должен принять аудио, подставить ключ из
переменной окружения и вернуть только транскрипцию.

## Локальный smoke test без OpenAI API

Для проверки локальной транскрибации рядом с плагином лежит `transcribe_local.py`.
Он использует `whisper.cpp`, конвертирует входной аудиофайл через `ffmpeg` в WAV
и запускает CPU-only модель:

```bash
python3 transcribe_local.py
python3 transcribe_local.py path/to/recording.mp4
```

Текущая модель по умолчанию: `models/ggml-tiny.bin` (`tiny`, multilingual,
75 MiB). На тестовом аудио она работает примерно в 4 раза быстрее `small`.

Для более качественного, но заметно более медленного режима можно явно указать
модель. Файлы `base` и `small` не хранятся в репозитории из-за размера, их можно
скачать локально:

```bash
curl -L -o models/ggml-base.bin https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.bin
curl -L -o models/ggml-small.bin https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.bin
```

После этого запуск:

```bash
python3 transcribe_local.py path/to/recording.mp4 --model models/ggml-base.bin
python3 transcribe_local.py path/to/recording.mp4 --model models/ggml-small.bin
```

Локальные замеры на тестовом русском аудио 13.7s:

- `tiny`: 2.6s, быстрый режим по умолчанию.
- `base`: 4.0s, компромисс скорости и качества.
- `small`: 10.8s, прежний качественный режим.
