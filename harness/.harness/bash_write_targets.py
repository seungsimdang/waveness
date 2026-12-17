"""Bash 명령의 파일 쓰기 대상 판정

bash_targets는 쓰기 대상 경로 목록을, 대상을 정할 수 없으면 None을 반환
쓰기 대상: 리다이렉트 대상, cp·mv·rm·mkdir·touch·sed -i·tee·git rm·git mv 구간의 인자, python 코드(-c, heredoc)의 파일 쓰기 호출 인자, $(...)·subprocess로 실행하는 명령의 쓰기 대상
파이프 없이 파일로 쓰는 cat heredoc 본문과 $(cat <<X ... X) 치환은 문자열 데이터로 보고 제외
명령 안 단순 변수 대입과 상수 목록 for 반복은 펼침, 셸 코드 실행·eval·풀 수 없는 변수·풀 수 없는 python 쓰기는 None
"""

import ast
import os
import re
import shlex

REDIRECT = re.compile(r"(^|[^0-9&>=\x2d])>>?\s*(?!&|/dev/null)[\w\"'./$~-]")
REDIRECT_TARGET = re.compile(r"(?:^|[^0-9&>=\x2d])>>?\s*(?!&|/dev/null)[\"']?([\w./~$-]+)")
WRITE_COMMAND = re.compile(r"\bsed\s+(-\w+\s+)*-i|\btee\b|(^|[\s(])(cp|mv|rm|mkdir|touch)\s|(^|[\s(])git\s+(rm|mv)\b")
OPAQUE = re.compile(r"open\(|\.write|writeFileSync|\bgit\s+(apply|checkout|restore)\b|\b(?:sh|bash|zsh)\s+-\w*c\b|\beval\b|\bxargs\b|-exec\b|`")
SCRIPT = re.compile(r"(?:^|(?<=[\s;&|(]))(?:node|sh|bash|zsh|python3?)\s+(?:-\S+\s+)*[\w./~-]+")
CAT_SUBSTITUTION = re.compile(r"\$\(cat\s+<<-?\s*[\"']?(\w+)[\"']?\n.*?\n\s*\1\s*\n?\s*\)", re.S)
HEREDOC = re.compile(r"<<-?\s*[\"']?(\w+)")
PYTHON = re.compile(r"\bpython3?((?:[ \t]+[^\s;&|<>]+)*)")
PYTHON_INLINE = re.compile(r"\bpython3?((?:[ \t]+-[^\sc-]\w*)*)[ \t]+-c[ \t]+(?:'([^']*)'|\"((?:[^\"\\]|\\.)*)\")((?:[ \t]+[^\s;&|<>]+)*)")
FOR_LOOP = re.compile(r"\bfor\s+(\w+)\s+in\s+([^;\n]*?)\s*;\s*do\s+(.*?)\s*;?\s*done\b", re.S)
PATH_TYPES = {"Path", "pathlib.Path", "PurePath"}
PATH_CALLS = PATH_TYPES | {"os.path.join", "str", "os.fspath", "os.path.abspath", "os.path.expanduser"}
PATH_METHODS = {"write_text", "write_bytes", "touch", "mkdir", "unlink", "rmdir", "rename", "replace", "symlink_to", "hardlink_to"}
OS_WRITES = {"os.remove": (0,), "os.unlink": (0,), "os.rmdir": (0,), "os.removedirs": (0,), "os.mkdir": (0,), "os.makedirs": (0,), "os.truncate": (0,), "os.rename": (0, 1), "os.replace": (0, 1), "os.link": (1,), "os.symlink": (1,)}
SHUTIL_WRITES = {"shutil.copy": (1,), "shutil.copy2": (1,), "shutil.copyfile": (1,), "shutil.copytree": (1,), "shutil.copymode": (1,), "shutil.copystat": (1,), "shutil.move": (0, 1), "shutil.rmtree": (0,)}
RUN_CALLS = {"subprocess.run", "subprocess.call", "subprocess.check_call", "subprocess.check_output", "subprocess.Popen", "os.system"}
OPAQUE_CALLS = {"exec", "eval", "compile", "os.popen", "os.execv", "os.execvp", "os.execl", "os.spawnv", "__import__", "importlib.import_module"}
UNKNOWN = (None, False)
UNRESOLVED = "__UNRESOLVED__"


class _Unresolved(Exception):
    pass


def _static_loop(node, sequences):
    if isinstance(node, (ast.List, ast.Tuple)) and len(node.elts) <= 50:
        return node.elts
    source = node.args[0] if isinstance(node, ast.Call) and len(node.args) == 1 else None
    if isinstance(source, ast.Name):
        source = sequences.get(source.id)
    if (isinstance(node, ast.Call) and isinstance(node.func, ast.Name)
            and node.func.id == 'enumerate' and len(node.args) == 1 and not node.keywords
            and isinstance(source, (ast.List, ast.Tuple)) and len(source.elts) <= 50):
        return [ast.Tuple(elts=[ast.Constant(value=str(i)), item], ctx=ast.Load()) for i, item in enumerate(source.elts)]
    return None


def _bind_loop(target, value, env):
    bindings = []
    def collect(part, item):
        if isinstance(part, ast.Name):
            bindings.append((part.id, (_value(item, env), _is_path(item, env))))
        elif isinstance(part, ast.Tuple) and isinstance(item, (ast.Tuple, ast.List)) and len(part.elts) == len(item.elts):
            for child, element in zip(part.elts, item.elts):
                collect(child, element)
        else:
            raise _Unresolved
    collect(target, value)
    env.update(bindings)


def _value(node, env):
    """문자열 값, 풀 수 없으면 None"""
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    if isinstance(node, ast.JoinedStr):
        parts = [_value(v.value, env) if isinstance(v, ast.FormattedValue) else v.value for v in node.values]
        return None if None in parts else "".join(parts)
    if isinstance(node, ast.BinOp) and isinstance(node.op, (ast.Add, ast.Div)):
        left, right = _value(node.left, env), _value(node.right, env)
        if left is None or right is None:
            return None
        return left + right if isinstance(node.op, ast.Add) else os.path.join(left, right)
    if isinstance(node, ast.Name):
        return env.get(node.id, UNKNOWN)[0]
    if isinstance(node, ast.Subscript) and ast.unparse(node.value) == "sys.argv" and isinstance(node.slice, ast.Constant) and isinstance(node.slice.value, int):
        argv = env.get("\0argv", ([], False))[0]
        index = node.slice.value
        return argv[index] if 0 <= index < len(argv) and "$" not in argv[index] else None
    if isinstance(node, ast.Call) and ast.unparse(node.func) in PATH_CALLS and node.args and not node.keywords:
        parts = [_value(arg, env) for arg in node.args]
        return None if None in parts else os.path.join(*parts)
    return None


def _is_path(node, env):
    if isinstance(node, ast.Call):
        return ast.unparse(node.func) in PATH_TYPES
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Div):
        return _is_path(node.left, env)
    if isinstance(node, ast.Name):
        return env.get(node.id, UNKNOWN)[1]
    return False


def _stored(node):
    return {leaf.id for leaf in ast.walk(node) if isinstance(leaf, ast.Name) and isinstance(leaf.ctx, ast.Store)} | {
        arg.arg for leaf in ast.walk(node) if isinstance(leaf, (ast.Lambda, ast.FunctionDef, ast.AsyncFunctionDef)) for arg in leaf.args.args
    }


class _Python:
    def __init__(self, tree, argv, cwd, depth):
        self.functions = {n.name: n for n in tree.body if isinstance(n, ast.FunctionDef)}
        self.cwd = cwd
        self.depth = depth
        self.found = []
        self.stack = []
        self.argv = argv
        parents = {child: parent for parent in ast.walk(tree) for child in ast.iter_child_nodes(parent)}
        names = [n for n in ast.walk(tree) if isinstance(n, ast.Name)]
        self.sequences = {}
        for statement in tree.body:
            if not (isinstance(statement, ast.Assign) and len(statement.targets) == 1
                    and isinstance(statement.targets[0], ast.Name) and isinstance(statement.value, (ast.List, ast.Tuple))
                    and all(isinstance(v, ast.Constant) and isinstance(v.value, str) for v in statement.value.elts)):
                continue
            name = statement.targets[0].id
            if any((isinstance(n, ast.arg) and n.arg == name)
                   or (isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and n.name == name)
                   or (isinstance(n, ast.alias) and (n.asname or n.name.split('.')[0]) == name)
                   for n in ast.walk(tree)):
                continue
            references = [n for n in names if n.id == name]
            if sum(isinstance(n.ctx, ast.Store) for n in references) != 1:
                continue
            if all(isinstance(n.ctx, ast.Store) or (isinstance(parents.get(n), ast.Call)
                   and isinstance(parents[n].func, ast.Name) and parents[n].func.id == 'enumerate'
                   and parents[n].args == [n] and not parents[n].keywords) for n in references):
                self.sequences[name] = statement.value
        if any(n.id == 'enumerate' and isinstance(n.ctx, ast.Store) for n in names):
            self.sequences = {}
        self.enumerate_safe = not any(
            (isinstance(n, ast.Name) and n.id == 'enumerate' and isinstance(n.ctx, (ast.Store, ast.Del)))
            or (isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and n.name == 'enumerate')
            or (isinstance(n, ast.arg) and n.arg == 'enumerate')
            or (isinstance(n, ast.alias) and (n.asname or n.name.split('.')[0]) == 'enumerate')
            or (isinstance(n, ast.ImportFrom) and any(alias.name == '*' for alias in n.names))
            or (isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and n.func.id in {'globals', 'locals', 'vars', 'setattr'})
            for n in ast.walk(tree)
        )
        calls = {id(n.func) for n in ast.walk(tree) if isinstance(n, ast.Call)}
        # 함수 이름이 호출이 아닌 자리에 쓰이면 언제 실행될지 몰라 판정할 수 없음
        if any(isinstance(n, ast.Name) and n.id in self.functions and id(n) not in calls for n in ast.walk(tree)):
            raise _Unresolved

    def add(self, node, env):
        path = _value(node, env) if node is not None else None
        if path is None:
            raise _Unresolved
        self.found.append(path if os.path.isabs(path) or self.cwd is None else os.path.join(self.cwd, path))

    def block(self, statements, env, level=0):
        if level > 30:
            raise _Unresolved
        for statement in statements:
            if isinstance(statement, ast.FunctionDef) and statement.name in self.functions and level == 0:
                continue
            simple = isinstance(statement, ast.Assign) and all(isinstance(t, (ast.Name, ast.Tuple)) for t in statement.targets)
            # 상수 목록 for는 값마다 본문을 판정, 다른 반복·분기·with·try는 본문을 순서대로 판정하고 끝난 뒤 대입된 이름은 풀 수 없음으로 둠
            static_loop = _static_loop(statement.iter, self.sequences) if isinstance(statement, ast.For) and not statement.orelse else None
            if isinstance(statement, ast.For) and isinstance(statement.iter, ast.Call) and not self.enumerate_safe:
                static_loop = None
            if static_loop is not None:
                self.calls(statement.iter, env, level)
                for element in static_loop:
                    _bind_loop(statement.target, element, env)
                    self.block(statement.body, env, level + 1)
            elif isinstance(statement, (ast.For, ast.While, ast.If)):
                for name in _stored(statement):
                    env[name] = UNKNOWN
                self.calls(statement.test if not isinstance(statement, ast.For) else statement.iter, env, level)
                self.block(statement.body, env, level + 1)
                self.block(statement.orelse, env, level + 1)
            elif isinstance(statement, ast.With):
                for item in statement.items:
                    self.calls(item.context_expr, env, level)
                    for name in _stored(item.optional_vars) if item.optional_vars is not None else []:
                        env[name] = UNKNOWN
                self.block(statement.body, env, level + 1)
            elif isinstance(statement, ast.Try):
                for name in _stored(statement):
                    env[name] = UNKNOWN
                for part in [statement.body, statement.orelse, statement.finalbody] + [handler.body for handler in statement.handlers]:
                    self.block(part, env, level + 1)
            elif not simple:
                for name in _stored(statement):
                    env[name] = UNKNOWN
                self.calls(statement, env, level)
            else:
                self.calls(statement.value, env, level)
            if not simple:
                for name in _stored(statement):
                    env[name] = UNKNOWN
            else:
                for target in statement.targets:
                    pairs = [(target, statement.value)]
                    if isinstance(target, ast.Tuple):
                        values = statement.value.elts if isinstance(statement.value, ast.Tuple) and len(statement.value.elts) == len(target.elts) else [None] * len(target.elts)
                        pairs = list(zip(target.elts, values))
                    for name, value in pairs:
                        if isinstance(name, ast.Name):
                            env[name.id] = (_value(value, env), _is_path(value, env)) if value is not None else UNKNOWN
                        else:
                            for leaf in _stored(name):
                                env[leaf] = UNKNOWN

    def calls(self, statement, env, level):
        for node in ast.walk(statement):
            if isinstance(node, ast.Call):
                self.call(node, env, level)

    def call(self, node, env, level):
        name = ast.unparse(node.func)
        method = node.func.attr if isinstance(node.func, ast.Attribute) else None
        if name in OPAQUE_CALLS:
            raise _Unresolved
        if name in RUN_CALLS:
            command = node.args[0] if node.args else next((k.value for k in node.keywords if k.arg == "args"), None)
            if isinstance(command, (ast.List, ast.Tuple)):
                # 풀 수 없는 인자는 자리표시로 두고, 그 자리표시가 쓰기 대상이 되면 판정할 수 없음
                parts = [_value(part, env) for part in command.elts]
                text = shlex.join(UNRESOLVED if part is None else part for part in parts)
            else:
                text = _value(command, env) if command is not None else None
            targets = bash_targets(text, self.depth + 1) if text is not None else None
            if targets is None:
                raise _Unresolved
            self.found += targets
        elif name.startswith("subprocess."):
            raise _Unresolved
        elif name in {"open", "io.open", "codecs.open"} or (method == "open" and _is_path(node.func.value, env)):
            args = node.args if name in {"open", "io.open", "codecs.open"} else [node.func.value] + node.args
            mode = next((k.value for k in node.keywords if k.arg == "mode"), args[1] if len(args) > 1 else None)
            text = "r" if mode is None else _value(mode, env)
            if text is None:
                raise _Unresolved
            if re.search(r"[wax+]", text):
                self.add(args[0] if args else None, env)
        elif method in PATH_METHODS and (method in {"write_text", "write_bytes"} or _is_path(node.func.value, env)):
            self.add(node.func.value, env)
            if method in {"rename", "replace", "symlink_to", "hardlink_to"}:
                self.add(node.args[0] if node.args else None, env)
        elif name in OS_WRITES or name in SHUTIL_WRITES:
            for index in OS_WRITES.get(name) or SHUTIL_WRITES[name]:
                self.add(node.args[index] if index < len(node.args) else None, env)
        elif isinstance(node.func, ast.Name) and node.func.id in self.functions:
            function = self.functions[node.func.id]
            if function.name in self.stack:
                raise _Unresolved
            self.stack.append(function.name)
            params = [a.arg for a in function.args.args]
            inner = dict(env)
            for index, param in enumerate(params):
                arg = node.args[index] if index < len(node.args) else next((k.value for k in node.keywords if k.arg == param), None)
                inner[param] = (_value(arg, env), _is_path(arg, env)) if arg is not None else UNKNOWN
            self.block(function.body, inner, level + 1)
            self.stack.pop()


def python_targets(code, argv, cwd, depth=0):
    """python 코드의 쓰기 대상 목록, 정할 수 없으면 None"""
    try:
        tree = ast.parse(code)
        analysis = _Python(tree, argv, cwd, depth)
        analysis.block(tree.body, {"\0argv": (argv, False)})
    except (SyntaxError, _Unresolved, RecursionError, ValueError):
        return None
    return analysis.found


def _split(command):
    """(셸 줄 목록, {줄 번호: heredoc 본문})"""
    lines, bodies, end, body = [], {}, None, []
    for line in command.split("\n"):
        if end is not None:
            if line.strip() == end:
                bodies[len(lines) - 1] = "\n".join(body)
                end, body = None, []
            else:
                body.append(line)
            continue
        lines.append(line)
        match = HEREDOC.search(line.replace("<<<", ""))
        if match:
            end = match.group(1)
    if end is not None:
        bodies[len(lines) - 1] = "\n".join(body)
    return lines, bodies


def _python_argv(options):
    try:
        words = shlex.split(options)
    except ValueError:
        return None
    if "-" not in words:
        return None
    return words[words.index("-"):]


def _cwd(text):
    moves = re.findall(r"(?:^|[;&|(\n]\s*)cd\s+([^\s;&|]+)", text)
    if not moves:
        return None
    return None if "$" in moves[-1] else moves[-1].strip("\"'")


def _substitute(text, depth):
    """$(...) 안 명령의 쓰기 대상과 치환 자리를 $SUBST로 바꾼 명령, 풀 수 없으면 None"""
    out, found, index = [], [], 0
    while index < len(text):
        if text.startswith("$(", index) and not text.startswith("$((", index):
            level, end = 1, index + 2
            while end < len(text) and level:
                level += {"(": 1, ")": -1}.get(text[end], 0)
                end += 1
            inner = bash_targets(text[index + 2 : end - 1], depth + 1) if not level else None
            if inner is None:
                return None, None
            found += inner
            out.append("$SUBST")
            index = end
        else:
            out.append(text[index])
            index += 1
    return "".join(out), found


def _loops(text):
    """상수 목록 for 반복의 본문을 값마다 펼침, 목록을 풀 수 없으면 본문을 한 번만 남김"""
    for _ in range(10):
        match = FOR_LOOP.search(text)
        if not match:
            break
        name, body = match.group(1), match.group(3)
        try:
            words = shlex.split(match.group(2))
        except ValueError:
            words = None
        if words is None or any(re.search(r"[$*?\[]", word) for word in words):
            expanded = body
        else:
            expanded = "; ".join(re.sub(r"\$(?:\{" + name + r"\}|" + name + r"\b)", lambda _m, w=word: w, body) for word in words)
        text = text[: match.start()] + expanded + text[match.end():]
    return text


def bash_targets(command, depth=0):
    if command is None or depth > 5:
        return None
    command = CAT_SUBSTITUTION.sub("Q", command)
    # 프로세스 번호·난수 변수는 숫자로만 바뀌어 경로의 폴더를 바꾸지 않음
    command = re.sub(r"\$(?:\$|\{\$\}|RANDOM\b|BASHPID\b|PPID\b)", "0", command)
    lines, bodies = _split(command)
    # 명령 안 단순 변수 대입은 펼쳐서 판정
    for name, value in re.findall(r"(?:^|(?<=[\s;&|(]))(\w+)=([^\s;&|]+)", "\n".join(lines)):
        value = value.strip("\"'")
        if "$(" in value or "`" in value:
            continue
        lines = [re.sub(r"\$(?:\{" + name + r"\}|" + name + r"\b)", lambda _m, v=value: v, line) for line in lines]
    found, kept = [], []
    for index, line in enumerate(lines):
        kept.append(line)
        if index not in bodies:
            continue
        python = PYTHON.search(line)
        argv = _python_argv(python.group(1)) if python else None
        if argv is not None:
            targets = python_targets(bodies[index], argv, _cwd("\n".join(lines[: index + 1])), depth)
            if targets is None:
                return None
            found += targets
            kept[-1] = line[: python.start()] + "Q" + line[python.end():]
        # 파이프 없이 파일로 쓰는 cat heredoc 본문은 데이터, 그 밖의 heredoc 본문은 명령 일부로 판정
        elif not (re.search(r"\bcat\b", line) and "|" not in line and REDIRECT.search(line)):
            kept.append(bodies[index])
    shell = _loops("\n".join(kept))
    for match in reversed(list(PYTHON_INLINE.finditer(shell))):
        try:
            argv = ["-c"] + shlex.split(match.group(4))
        except ValueError:
            return None
        code = match.group(2) if match.group(2) is not None else re.sub(r"\\([\"\\$`])", r"\1", match.group(3))
        # 큰따옴표 코드에 펼치지 못한 셸 확장이 남으면 판정할 수 없음
        if match.group(3) is not None and re.search(r"(?<!\\)[$`]", match.group(3)):
            return None
        targets = python_targets(code, argv, _cwd(shell[: match.start()]), depth)
        if targets is None:
            return None
        found += targets
        shell = shell[: match.start()] + "Q" + shell[match.end():]
    shell, inner = _substitute(shell, depth)
    if shell is None:
        return None
    found += inner
    if OPAQUE.search(shell):
        return None
    shell = SCRIPT.sub(" ", shell)
    for part in re.split(r"&&|\|\||[;|\n]", shell):
        # 작은따옴표 안은 변수 확장이 없는 문자열이라 대상에서 뺌
        part = re.sub(r"'[^']*'", "Q", part)
        copy = re.search(r"(?:^|[\s(])cp\s+(.*)", part)
        if copy and not re.search(r"\s-t\b|--target-directory", part) and not WRITE_COMMAND.search(part[: copy.start()] + " " + part[copy.end():]):
            # cp는 마지막 인자만 쓰는 대상
            found += [t for t in re.findall(r"[\w./~$-]+", copy.group(1)) if not t.startswith("-")][-1:]
        elif WRITE_COMMAND.search(part):
            found += [t for t in re.findall(r"[\w./~$-]+", part) if "/" in t or "." in t]
        found += REDIRECT_TARGET.findall(part)
    if any("$" in target or UNRESOLVED in target for target in found):
        return None
    return found


def fallback_paths(command):
    """대상을 정할 수 없을 때 판정할 명령 속 모든 경로, 실행되는 스크립트 경로와 cat 데이터 본문은 제외"""
    command = CAT_SUBSTITUTION.sub("Q", command)
    lines, bodies = _split(command)
    kept = []
    for index, line in enumerate(lines):
        kept.append(line)
        if index in bodies and not (re.search(r"\bcat\b", line) and "|" not in line and REDIRECT.search(line)):
            kept.append(bodies[index])
    shell = SCRIPT.sub(" ", "\n".join(kept))
    return [t for t in re.findall(r"[\w./~-]+", shell) if "/" in t or "." in t]
