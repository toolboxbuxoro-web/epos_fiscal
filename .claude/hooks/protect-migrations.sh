#!/bin/sh
# Не даёт изменить уже выпущенную миграцию кассы. Tauri сверяет контрольные
# суммы: изменился старый файл — программа в магазине не запустится.
# Новые файлы миграций разрешены. «Выпущенная» = файл есть в origin/main.
input=$(cat)
file=$(printf '%s' "$input" | jq -r '.tool_input.file_path // .tool_input.notebook_path // empty')
case "$file" in
  */src-tauri/migrations/*.sql) ;;
  *) exit 0 ;;
esac
dir=$(dirname "$file")
name=$(basename "$file")
[ -d "$dir" ] || exit 0
if git -C "$dir" cat-file -e "origin/main:src-tauri/migrations/$name" 2>/dev/null; then
  jq -n --arg n "$name" '{hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"deny",permissionDecisionReason:("Миграция " + $n + " уже выпущена. Если её изменить, касса в магазине не запустится. Сделай новый файл со следующим номером.")}}'
fi
exit 0
