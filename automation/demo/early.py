import sys
from scale import report

if report(7, 3) != {"mode": "scale", "value": 21}:
    raise SystemExit("Normal reporting failed")
if sys.argv[1] == "early":
    if report(None, 3).get("mode") != "scale":
        print("early failure missing mode")
        raise SystemExit(1)
    print("early failure mode passed")
else:
    print("normal mode passed")
