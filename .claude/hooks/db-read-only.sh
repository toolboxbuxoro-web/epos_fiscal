#!/bin/sh
# Рабочую базу mytoolbox — только читать. Пропускает psql к удалённой базе, лишь
# когда соединение само запрещает запись: тогда базу защищает Postgres, а не
# догадки по тексту запроса. Локальную базу (localhost) не трогает.
# Скрипты, которые ходят в базу сами (node, python), хук не видит.
cmd=$(jq -r '.tool_input.command // empty')

deny() {
  jq -n --arg r "$1" '{hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"deny",permissionDecisionReason:$r}}'
  exit 0
}
has() { printf '%s' "$cmd" | grep -Eiq -- "$1"; }

# Есть ли в команде сам вызов psql (а не слово psql в поиске или тексте).
has "(^|[;&|(])[[:space:]]*((env|command|time|timeout[[:space:]]+[^[:space:]]+)[[:space:]]+)?([A-Za-z_]+=('[^']*'|\"[^\"]*\"|[^[:space:]]*)[[:space:]]+)*([^[:space:]]*/)?psql([[:space:]]|\$)" || exit 0

# Удалённая ли база: чужой хост, адрес подключения или переменная с ним.
remote=0
has 'rlwy\.net|railway|DATABASE_URL|PGHOST=' && remote=1
has 'postgres(ql)?://' && ! has 'postgres(ql)?://[^[:space:]]*(localhost|127\.0\.0\.1)' && remote=1
has '(-h|--host)[=[:space:]]*[^[:space:]]' && ! has '(-h|--host)[=[:space:]]*(localhost|127\.0\.0\.1|/)' && remote=1
[ "$remote" = 1 ] || exit 0

if has 'read_only[^a-z]*(=|to)[^a-z]*(off|false|0)|read[[:space:]]+write'; then
  deny "Рабочую базу mytoolbox можно только читать. Режим «только чтение» отключать нельзя: если запись действительно нужна, её делает владелец."
fi
has 'default_transaction_read_only(=|%3D)on' ||
  deny "Рабочую базу mytoolbox можно только читать. Добавь перед psql: PGOPTIONS='-c default_transaction_read_only=on'"
exit 0
