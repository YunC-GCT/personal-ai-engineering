"""Compare declared Python imports without loading or executing candidate code."""
import ast
import json
import sys


def dependencies(tree):
    result = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            result.update(alias.name.split(".")[0] for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and not node.level:
            result.add(node.module.split(".")[0])
        elif isinstance(node, ast.Call):
            name = getattr(node.func, "id", None) or getattr(node.func, "attr", None)
            if name in {"__import__", "import_module"}:
                if node.args and isinstance(node.args[0], ast.Constant) and isinstance(node.args[0].value, str):
                    result.add(node.args[0].value.split(".")[0])
                else:
                    result.add("dynamic_import")
    return result


data = json.load(sys.stdin)
known = sys.stdlib_module_names.union(data["local"])
pending = set()
excerpt = None
for path, before, after in data["changes"]:
    tree = ast.parse(after)
    pending.update(dependencies(tree) - dependencies(ast.parse(before or "")) - known)
    if path == data.get("excerpt"):
        functions = [n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == "scale"]
        if len(functions) == 1:
            source = ast.get_source_segment(after, functions[0])
            if source and len(source) <= 2000:
                excerpt = source
print(json.dumps({"pending": sorted(pending), "excerpt": excerpt}, ensure_ascii=False))
