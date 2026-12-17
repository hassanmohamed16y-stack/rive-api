#!/usr/bin/env bash
# Reads values from deploy/.env WITHOUT executing it (P2-G-006). Source this file, then:  VALUE=$(env_value "$ENV_FILE" KEY)
# The file is never `source`d: $(...), backticks, ;, & and spaces in a secret are plain data here. The last assignment wins,
# and one pair of surrounding quotes is removed (docker compose does the same).
env_value() {
  local file=$1 key=$2 v
  v=$(grep -E "^${key}=" "$file" 2>/dev/null | tail -1 | cut -d= -f2-) || true
  case "$v" in
    \"*\") v=${v#\"}; v=${v%\"} ;;
    \'*\') v=${v#\'}; v=${v%\'} ;;
  esac
  printf '%s' "$v"
}
