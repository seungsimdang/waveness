#!/bin/sh
# PreToolUse(Bash) 훅: git commit 직전에 프로젝트 linter를 경고도 실패로 처리하는 옵션으로 실행해 경고·오류가 있으면 커밋 차단
# 프로젝트 lint 스크립트 설정과 무관하게 동작하도록 linter 설정 파일을 보고 명령과 옵션을 직접 정함
#   biome.json(c) -> 공용 Biome·빈 줄 검사 (--error-on-warnings)
#   eslint.config.* -> eslint --max-warnings=0
#   .oxlintrc.json(c) -> oxlint --deny-warnings --no-error-on-unmatched-pattern
#   .archlint.yaml(yml) -> archlint scan --quiet (기본 linter와 함께 추가 실행)
# ponytail: 위 linter의 저장소 루트 설정만 지원하고 다른 linter·하위 폴더 설정·eslintrc 구형 설정은 검사 없이 통과
# 사람이 터미널에서 직접 하는 커밋은 막지 못하므로 프로젝트 pre-commit 훅과 함께 사용

input=$(cat)
cmd=$(printf '%s' "$input" | jq -r '.tool_input.command // empty' 2>/dev/null)

# heredoc 본문과 따옴표 문자열 속 "git commit"을 명령으로 오인하지 않도록 지운 실행 구문
shell=$(printf '%s\n' "$cmd" | awk '
  in_doc { if ($0 ~ "^[ \t]*" delim "[ \t]*$") in_doc = 0; next }
  {
    print
    if (match($0, /<<-?[ \t]*["\047]?[A-Za-z_][A-Za-z0-9_]*["\047]?/)) {
      d = substr($0, RSTART, RLENGTH)
      sub(/^<<-?[ \t]*["\047]?/, "", d); sub(/["\047]$/, "", d)
      delim = d; in_doc = 1
    }
  }' | tr '\n' '\036' | sed -e 's/"[^"]*"//g' -e "s/'[^']*'//g" | tr '\036' '\n')

printf '%s\n' "$shell" | grep -qE '(^|[;&|(][ 	]*)git([ 	]+-C[ 	]+[^ 	;&|]+)?[ 	]+commit\b' || exit 0

dir=$(printf '%s' "$input" | jq -r '.cwd // empty' 2>/dev/null)
cd "${dir:-.}" 2>/dev/null || exit 0
# 명령 안에서 cd 또는 git -C로 옮긴 경우 마지막 경로를 커밋 대상 저장소로 봄
target=$(printf '%s\n' "$shell" | grep -oE '(^|[;&|(][ 	]*)cd[ 	]+[^ 	;&|)]+|git[ 	]+-C[ 	]+[^ 	;&|)]+' | tail -1 | awk '{print $NF}')
case "$target" in "~"*) target="$HOME${target#\~}" ;; esac
[ -z "$target" ] || cd "$target" 2>/dev/null || exit 0
root=$(git rev-parse --show-toplevel 2>/dev/null) || exit 0
cd "$root" || exit 0

# 같은 명령에 git add나 commit -a가 있으면 훅 시점에 커밋될 파일이 정해지지 않아 HEAD 대비 변경 파일과 추적하지 않는 파일을 모두 검사
# 그 외에는 이번 커밋에 들어갈 스테이징한 파일만 검사
# ponytail: 파일 내용은 스테이징본이 아니라 작업 트리 기준으로 검사함
if printf '%s\n' "$shell" | grep -qE 'git([ 	]+-C[ 	]+[^ 	;&|]+)?[ 	]+add\b|git([ 	]+-C[ 	]+[^ 	;&|]+)?[ 	]+commit\b[^;&|]*[ 	](-[A-Za-z]*a[A-Za-z]*|--all)\b'; then
  changed=$({
    git diff --name-only --diff-filter=ACMR HEAD 2>/dev/null || git diff --cached --name-only --diff-filter=ACMR
    git ls-files --others --exclude-standard
  } | sort -u)
else
  changed=$(git diff --cached --name-only --diff-filter=ACMR | sort -u)
fi
[ -n "$changed" ] || exit 0

pattern=''
if [ -f biome.json ] || [ -f biome.jsonc ]; then
  if [ -x node_modules/.bin/biome ]; then
    if [ -f .harness/biome-check.mjs ]; then
      set -- node .harness/biome-check.mjs check --error-on-warnings --no-errors-on-unmatched
    else
      set -- node_modules/.bin/biome check --error-on-warnings --no-errors-on-unmatched --files-ignore-unknown=true
    fi
    pattern='.'
  fi
elif ls eslint.config.* >/dev/null 2>&1; then
  if [ -x node_modules/.bin/eslint ]; then
    set -- node_modules/.bin/eslint --max-warnings=0 --no-warn-ignored
    pattern='\.[cm]?[jt]sx?$'
  fi
elif [ -f .oxlintrc.json ] || [ -f .oxlintrc.jsonc ]; then
  if [ -x node_modules/.bin/oxlint ]; then
    set -- node_modules/.bin/oxlint --deny-warnings --no-error-on-unmatched-pattern
    pattern='\.[cm]?[jt]sx?$'
  fi
fi

if [ -n "$pattern" ]; then
  files=$(printf '%s\n' "$changed" | grep -E "$pattern")
  if [ -n "$files" ]; then
    if ! out=$(printf '%s\n' "$files" | tr '\n' '\0' | xargs -0 "$@" 2>&1); then
      echo "차단: 변경 파일에 lint 경고 또는 오류가 있습니다. 경고까지 모두 고친 뒤 커밋하세요." >&2
      echo "실행한 명령: $* <변경 파일>" >&2
      printf '%s\n' "$out" | tail -40 >&2
      exit 2
    fi
  fi
fi

if { [ -f .archlint.yaml ] || [ -f .archlint.yml ]; } && [ -x node_modules/.bin/archlint ]; then
  if printf '%s\n' "$changed" | grep -qE '(\.[cm]?[jt]sx?$|\.archlint\.ya?ml$)'; then
    if ! out=$(node_modules/.bin/archlint scan --quiet 2>&1); then
      echo "차단: 아키텍처 lint(archlint) 경고가 있습니다. 문제를 해결한 뒤 커밋하세요." >&2
      echo "실행한 명령: node_modules/.bin/archlint scan --quiet" >&2
      printf '%s\n' "$out" | tail -40 >&2
      exit 2
    fi
  fi
fi

exit 0
