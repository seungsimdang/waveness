"""CodeRabbit 리뷰 중 요청 범위에 없는 Atlassian 조회 차단."""

import json
import re
import sys
from pathlib import Path

REVIEW_REQUEST = re.compile(
    r"(?m)^\s*\$?coderabbit-triage\b|\bcoderabbit\s+review\b|코드래빗\s*리뷰[^\n]*(?:진행|실행|해줘)",
    re.I,
)
JIRA_READ_REQUEST = re.compile(
    r"(?mi)^(?!\s*>)[^?\n]*(?:jira|atlassian|지라)[^?\n]*(?:조회|확인|읽어)(?:도\s*)?(?:해|해줘|줘|서|하고)[.!\s]*$"
)
ISSUE_KEY = re.compile(r"\b[A-Z][A-Z0-9]+-\d+\b")
INTERNAL_MESSAGE = ("<hook_prompt", "<codex_internal_context", "<agent-message", "<task-notification")
ATLASSIAN_TOOL = re.compile(r"^mcp__(?:codex_apps__)?atlassian_+")


def message(payload):
    content = payload.get("content", [])
    return content if isinstance(content, str) else "\n".join(
        part.get("text", "") for part in content if isinstance(part, dict)
    )


def review_scope(transcript):
    active = False
    jira_keys = set()
    for line in Path(transcript).read_text().splitlines():
        try:
            entry = json.loads(line)
        except ValueError:
            continue
        payload = entry.get("payload") or {}
        if payload.get("type") in ("function_call_output", "custom_tool_call_output"):
            if re.search(r'\\?"status\\?"\s*:\s*\\?"review_completed\\?"', str(payload.get("output") or "")):
                active = False
                jira_keys.clear()
            continue
        if payload.get("role") != "user":
            continue
        text = message(payload).strip()
        if not text or text.startswith(INTERNAL_MESSAGE):
            continue
        text = re.sub(r"<pasted_content\b[\s\S]*?(?:</pasted_content[^>]*>|\Z)", "", text)
        text = re.sub(r"(?m)^>.*$", "", text)
        if REVIEW_REQUEST.search(text):
            active = True
            jira_keys.clear()
        if re.search(r"^(?:리뷰|코드래빗).{0,20}(?:취소|중단|그만)", text):
            active = False
            jira_keys.clear()
        for request in JIRA_READ_REQUEST.findall(text):
            if active and not re.search(r"하지\s*마|빼고|금지", request):
                jira_keys.update(ISSUE_KEY.findall(request))
    return active, jira_keys


def main():
    try:
        data = json.load(sys.stdin)
        tool = data.get("tool_name", "").lower()
        if data.get("hook_event_name") != "PreToolUse" or not ATLASSIAN_TOOL.match(tool):
            return
        active, jira_keys = review_scope(data["transcript_path"])
    except (KeyError, OSError, TypeError, ValueError):
        return

    suffix = ATLASSIAN_TOOL.sub("", tool)
    issue = str((data.get("tool_input") or {}).get("issueIdOrKey", ""))
    allowed_read = bool(jira_keys) and (
        suffix == "getaccessibleatlassianresources"
        or (suffix == "getjiraissue" and bool(jira_keys.intersection(ISSUE_KEY.findall(issue))))
    )
    if active and not allowed_read:
        print(json.dumps({"hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "permissionDecision": "deny",
            "permissionDecisionReason": "CodeRabbit 리뷰 범위에 이 Atlassian 호출이 포함되지 않았습니다.",
        }}, ensure_ascii=False))


if __name__ == "__main__":
    main()
