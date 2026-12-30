"""In-container test probe. Read required temporary files before the tmpfs disappears."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys


def main():
    module, *files = sys.argv[1:]
    run = subprocess.run([sys.executable, "-B", "-s", "-m", "unittest", "-v", module])
    if run.returncode:
        return 1
    records = []
    for name in files:
        path = Path("/tmp") / name
        if (not path.is_relative_to("/tmp") or ".." in path.parts or
                path.resolve() != path or not path.is_file() or path.stat().st_size == 0):
            return 2
        digest = hashlib.sha256()
        with path.open("rb") as stream:
            for chunk in iter(lambda: stream.read(65536), b""):
                digest.update(chunk)
        records.append({"path": name, "sha256": digest.hexdigest()})
    print("PAES_ARTIFACTS " + json.dumps(records))
    return 0


if __name__ == "__main__":
    sys.exit(main())
