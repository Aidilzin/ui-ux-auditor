#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
SOURCE_DIR="${REPO_ROOT}/skills/ui-ux-auditor"

TARGETS=(
  "${HOME}/.agents/skills/ui-ux-auditor"
  "${HOME}/.gemini/config/skills/ui-ux-auditor"
  "${HOME}/.claude/skills/ui-ux-auditor"
)

MODE="install"
case "${1:-}" in
  --check)     MODE="check" ;;
  --uninstall) MODE="uninstall" ;;
  --help|-h)
    echo "Usage: bash scripts/link-global.sh [--check | --uninstall]"
    exit 0
    ;;
  "") ;;
  *)
    echo "Error: Unknown option '$1'. Use --check, --uninstall, or --help." >&2
    exit 1
    ;;
esac

if [[ ! -f "${SOURCE_DIR}/SKILL.md" ]]; then
  echo "Error: Skill source not found at ${SOURCE_DIR}/SKILL.md" >&2
  exit 1
fi

STATUS=0

for TARGET in "${TARGETS[@]}"; do
  PARENT_DIR="$(dirname "${TARGET}")"

  if [[ "${MODE}" == "check" ]]; then
    if [[ -L "${TARGET}" ]]; then
      DEST="$(readlink -f "${TARGET}" 2>/dev/null || true)"
      if [[ "${DEST}" == "${SOURCE_DIR}" ]]; then
        echo "OK       ${TARGET} -> ${DEST}"
      else
        echo "MISMATCH ${TARGET} -> ${DEST} (expected ${SOURCE_DIR})"
        STATUS=1
      fi
    elif [[ -e "${TARGET}" ]]; then
      echo "CONFLICT ${TARGET} exists and is not a symlink"
      STATUS=1
    else
      echo "MISSING  ${TARGET}"
      STATUS=1
    fi
    continue
  fi

  if [[ "${MODE}" == "uninstall" ]]; then
    if [[ -L "${TARGET}" ]]; then
      DEST="$(readlink -f "${TARGET}" 2>/dev/null || true)"
      if [[ "${DEST}" == "${SOURCE_DIR}" ]]; then
        rm "${TARGET}"
        echo "REMOVED  ${TARGET}"
      else
        echo "SKIP     ${TARGET} points elsewhere (${DEST}); leaving untouched"
      fi
    elif [[ -e "${TARGET}" ]]; then
      echo "SKIP     ${TARGET} is not a symlink; leaving untouched"
    else
      echo "ABSENT   ${TARGET}"
    fi
    continue
  fi

  # install mode
  mkdir -p "${PARENT_DIR}"
  if [[ -L "${TARGET}" ]]; then
    DEST="$(readlink -f "${TARGET}" 2>/dev/null || true)"
    if [[ "${DEST}" == "${SOURCE_DIR}" ]]; then
      echo "OK       ${TARGET} (already linked)"
    else
      ln -sfn "${SOURCE_DIR}" "${TARGET}"
      echo "UPDATED  ${TARGET} -> ${SOURCE_DIR}"
    fi
  elif [[ -e "${TARGET}" ]]; then
    echo "WARNING  ${TARGET} exists and is not a symlink; refusing to overwrite. Move/remove it manually first." >&2
    STATUS=1
  else
    ln -s "${SOURCE_DIR}" "${TARGET}"
    echo "LINKED   ${TARGET} -> ${SOURCE_DIR}"
  fi
done

exit "${STATUS}"
