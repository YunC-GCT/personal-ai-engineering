from scale import scale

for x, n, expected in [(9, 0, 0), (-6, 0, 0), (0, 3, 0), (5, -2, -10)]:
    if scale(x, n) != expected:
        raise SystemExit("Probe failed")
print("4 independent examples passed")
