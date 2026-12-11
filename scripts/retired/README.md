# Retired suites

`legacy/` keeps test source for capabilities removed from the shipped product.
These files are not product gates and must not be reported as passing tests.
`REGISTRY.json` is printed by `scripts/run-all-tests.mjs` with the replacement
gate and the reason each suite is skipped.

The runnable entry points at the former `scripts/test-*.mjs` locations print a
single `skip retired: ...` line and exit successfully so ad-hoc review scripts
do not confuse retirement with a regression.
