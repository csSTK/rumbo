#!/usr/bin/env bash
# Shell test for red-green-check.sh with a throwaway git repo and stubbed mvnw/pnpm/python.
# Needs only bash, git and node: no Maven, pnpm, Python, Playwright, Docker, database or network. It sets its own area
# table (RED_GREEN_AREAS), so it tests the generic parts: argument parsing, test discovery, RED / GREEN-ON-OLD /
# RED-COMPILE classification, --files, pytest and Playwright areas and the SKIP of unsupported areas.
# Usage: .claude/scripts/red-green-check.test.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/red-green-check.sh"
TMP="$(mktemp -d)"
export RED_GREEN_AREAS="backend|maven|backend
frontend|vitest|frontend
svc|unsupported|svc
py|unsupported|py
web|unsupported|web"
trap 'rm -rf "$TMP"' EXIT
FAILS=0
check() { # description, condition result (0 = ok)
  if [[ "$2" -eq 0 ]]; then echo "ok   - $1"; else echo "FAIL - $1"; FAILS=$((FAILS + 1)); fi
}

# Stub mvnw: a test class "*RedTest" fails unless backend/src/main/feature.txt exists, "*GreenTest" always passes.
# BREAK file -> compilation error; FAIL_TOOL file -> exit 1 with no report.
make_repo() {
  local r="$1"
  mkdir -p "$r/backend/src/main" "$r/backend/src/test/java/x" "$r/frontend/src" "$r/svc" "$r/bin" "$r/py/tests" "$r/py/.venv/bin" "$r/web/e2e"
  echo lock > "$r/frontend/pnpm-lock.yaml"
  # py: found as pytest by its pyproject.toml; web: Playwright by its playwright.config.ts.
  echo '[project]' > "$r/py/pyproject.toml"
  echo '.venv/' > "$r/.gitignore"
  echo lock > "$r/web/pnpm-lock.yaml"
  echo 'export default {}' > "$r/web/playwright.config.ts"
  # python stub in py/.venv: "-m pytest <files> ... --junitxml=<f>"; one testcase per "def test_" line; a test named
  # *red* fails unless py/feature.txt exists, a file named *broken* does not import. Fails without the old code first on
  # PYTHONPATH.
  cat > "$r/py/.venv/bin/python" <<'STUB'
#!/usr/bin/env bash
[[ "$PYTHONPATH" == "$PWD/src:$PWD" ]] || { echo "PYTHONPATH must put the old code first: $PYTHONPATH"; exit 3; }
xml=""; files=()
for a in "$@"; do case "$a" in --junitxml=*) xml="${a#--junitxml=}" ;; -m|pytest|-q|-p|no:cacheprovider|--continue-on-collection-errors) ;; *) files+=("$a") ;; esac; done
echo '<testsuites><testsuite name="pytest">' > "$xml"
for f in "${files[@]}"; do
  mod="${f%.py}"; mod="${mod//\//.}"
  if [[ "$f" == *broken* ]]; then echo "<testcase classname=\"\" name=\"$mod\"><error message=\"collection failure\"/></testcase>" >> "$xml"; continue; fi
  grep -o 'def test_[a-z_]*' "$f" | while read -r _ name; do
    if [[ "$name" == *red* && ! -e "$PWD/feature.txt" ]]; then
      echo "<testcase classname=\"$mod\" name=\"$name\"><failure message=\"assert\"/></testcase>"
    else
      echo "<testcase classname=\"$mod\" name=\"$name\"/>"
    fi
  done >> "$xml"
done
echo '</testsuite></testsuites>' >> "$xml"
STUB
  chmod +x "$r/py/.venv/bin/python"
  cat > "$r/backend/mvnw" <<'STUB'
#!/usr/bin/env bash
root="$(cd "$(dirname "$0")/.." && pwd)"
[[ -e "$root/backend/src/main/FAIL_TOOL" ]] && { echo "Docker not running"; exit 1; }
[[ -e "$root/backend/src/main/BREAK" ]] && { echo "[ERROR] COMPILATION ERROR :"; exit 1; }
for a in "$@"; do [[ "$a" == -Dtest=* ]] && list="${a#-Dtest=}"; done
mkdir -p "$root/backend/target/surefire-reports"
echo '<testsuite>' > "$root/backend/target/surefire-reports/TEST-all.xml"
IFS=, read -ra cls <<< "$list"
for c in "${cls[@]}"; do
  if [[ "$c" == *NoiseTest ]]; then
    # realistic surefire output: properties block, passing test with entities in its name, noise in system-out/err
    echo "<properties><property name=\"x\" value=\"<error>\"/></properties>"
    echo "<testcase classname=\"x.$c\" name=\"it&apos;s &#233; &#x41;\" time=\"0.1\"><system-out><![CDATA[<failure> noise <error>]]></system-out><system-err>&lt;skipped&gt; <failure></system-err></testcase>"
  elif [[ "$c" == *RedTest && ! -e "$root/backend/src/main/feature.txt" ]]; then
    echo "<testcase classname=\"x.$c\" name=\"works\"><failure message=\"boom\"/></testcase>"
  else
    echo "<testcase classname=\"x.$c\" name=\"works\"/>"
  fi
done >> "$root/backend/target/surefire-reports/TEST-all.xml"
echo '</testsuite>' >> "$root/backend/target/surefire-reports/TEST-all.xml"
STUB
  chmod +x "$r/backend/mvnw"
  # pnpm stub (put on PATH): install is a no-op; vitest writes JSON, failing "red space.test.ts" when feature.txt is absent.
  cat > "$r/bin/pnpm" <<'STUB'
#!/usr/bin/env bash
[[ "$1" == install ]] && exit 0
if [[ "$1" == exec && "$2" == playwright ]]; then
  # Playwright stub: a spec named *red* fails unless web/feature.txt exists; *nostart* writes no report (app down).
  shift 3; files=()
  for a in "$@"; do case "$a" in --reporter=json) ;; *) files+=("$a") ;; esac; done
  [[ "$CI" == 1 ]] || { echo "CI must be set, so no running dev server is reused"; exit 1; }
  for f in "${files[@]}"; do [[ "$f" == *nostart* ]] && { echo "webServer did not start"; exit 1; }; done
  printf '{"suites":[' > "$PLAYWRIGHT_JSON_OUTPUT_NAME"; sep=""
  for f in "${files[@]}"; do
    st=passed; [[ "$f" == *red* && ! -e "$PWD/feature.txt" ]] && st=failed
    rel="${f#e2e/}"   # real Playwright reports paths relative to its testDir (here web/e2e)
    printf '%s{"title":"%s","file":"%s","specs":[{"title":"journey","file":"%s","tests":[{"projectName":"chromium","status":"expected","results":[{"status":"%s"}]}]}]}' "$sep" "$rel" "$rel" "$rel" "$st" >> "$PLAYWRIGHT_JSON_OUTPUT_NAME"; sep=","
  done
  printf ']}' >> "$PLAYWRIGHT_JSON_OUTPUT_NAME"
  exit 0
fi
out=""; files=()
for a in "$@"; do
  case "$a" in --outputFile=*) out="${a#--outputFile=}" ;; vitest|run|--reporter=json) ;; *) files+=("$a") ;; esac
done
root="$(cd ../ && pwd)"
printf '{"testResults":[' > "$out"; sep=""
for f in "${files[@]}"; do
  st=passed
  [[ "$f" == *red* && ! -e "$root/backend/src/main/feature.txt" ]] && st=failed
  printf '%s{"name":"%s/frontend/%s","assertionResults":[{"fullName":"does it","status":"%s"}]}' "$sep" "$root" "$f" "$st" >> "$out"; sep=","
done
printf ']}' >> "$out"
STUB
  chmod +x "$r/bin/pnpm"
  ( cd "$r" && git init -q && git config user.email t@t && git config user.name t \
    && echo base > README && git add -A -f && git commit -qm base )
}

run() { ( cd "$1" && PATH="$1/bin:$PATH" "$SCRIPT" "$1" "${@:2}" ) ; }

# 1. failing on old code -> RED, exit 0 (backend + frontend, file name with spaces)
R1="$TMP/r1"; make_repo "$R1"
echo 'class T {}' > "$R1/backend/src/test/java/x/FooRedTest.java"
echo 'x' > "$R1/frontend/src/red space.test.ts"
touch "$R1/backend/src/main/feature.txt"   # the "implementation", present only in the working tree
set +e; OUT="$(run "$R1" 2>&1)"; RC=$?; set -e
check "red tests exit 0" $([[ $RC -eq 0 ]]; echo $?)
check "backend RED reported" $([[ "$OUT" == *"RED "*"backend x.FooRedTest.works"* ]]; echo $?)
check "frontend RED with spaces in name" $([[ "$OUT" == *"RED "*"red space.test.ts"* ]]; echo $?)

# 2. passing on old code -> GREEN-ON-OLD, exit 1
R2="$TMP/r2"; make_repo "$R2"
echo 'class T {}' > "$R2/backend/src/test/java/x/BarGreenTest.java"
set +e; OUT="$(run "$R2" 2>&1)"; RC=$?; set -e
check "green-on-old exits 1" $([[ $RC -eq 1 ]]; echo $?)
check "GREEN-ON-OLD reported" $([[ "$OUT" == *"GREEN-ON-OLD"*"BarGreenTest"* ]]; echo $?)

# 3. old code does not compile -> RED-COMPILE, exit 0 (BREAK is committed in base)
R3="$TMP/r3"; make_repo "$R3"
touch "$R3/backend/src/main/BREAK"; ( cd "$R3" && git add -f -A && git commit -qm brk )
echo 'class T {}' > "$R3/backend/src/test/java/x/NewGreenTest.java"
set +e; OUT="$(run "$R3" 2>&1)"; RC=$?; set -e
check "red-compile exits 0" $([[ $RC -eq 0 ]]; echo $?)
check "RED-COMPILE reported" $([[ "$OUT" == *"RED-COMPILE"* ]]; echo $?)

# 4. no changed tests -> exit 0
R4="$TMP/r4"; make_repo "$R4"; echo change >> "$R4/README"
set +e; OUT="$(run "$R4" 2>&1)"; RC=$?; set -e
check "no tests changed exits 0" $([[ $RC -eq 0 && "$OUT" == *"no tests changed"* ]]; echo $?)

# 5. tool failure -> exit 2
R5="$TMP/r5"; make_repo "$R5"
touch "$R5/backend/src/main/FAIL_TOOL"; ( cd "$R5" && git add -f -A && git commit -qm tool )
echo 'class T {}' > "$R5/backend/src/test/java/x/AnyGreenTest.java"
set +e; OUT="$(run "$R5" 2>&1)"; RC=$?; set -e
check "tool failure exits 2" $([[ $RC -eq 2 ]]; echo $?)

# 6. worktree untouched and temp worktree removed
BEFORE="$(git -C "$R2" status --porcelain)"
set +e; run "$R2" >/dev/null 2>&1; set -e
check "git status unchanged" $([[ "$BEFORE" == "$(git -C "$R2" status --porcelain)" ]]; echo $?)
check "no leftover worktrees" $([[ "$(git -C "$R2" worktree list | wc -l | tr -d ' ')" == 1 ]]; echo $?)

# 7. frontend test that passes on old code -> GREEN-ON-OLD, exit 1 (stub passes anything not named *red*)
R7="$TMP/r7"; make_repo "$R7"
echo 'x' > "$R7/frontend/src/ok.test.ts"
set +e; OUT="$(run "$R7" 2>&1)"; RC=$?; set -e
check "frontend green-on-old exits 1" $([[ $RC -eq 1 && "$OUT" == *"GREEN-ON-OLD"*"frontend src/ok.test.ts"* ]]; echo $?)

# 8. changed files of an unsupported area are skipped with a clear message, not run and not a failure
R8="$TMP/r8"; make_repo "$R8"
echo 'def test_x(): pass' > "$R8/svc/test_x.py"
set +e; OUT="$(run "$R8" 2>&1)"; RC=$?; set -e
check "unsupported area: SKIP, exit 0" $([[ $RC -eq 0 && "$OUT" == *"SKIP svc: unsupported"* && "$OUT" == *"no tests changed"* ]]; echo $?)

# 9. a supported area alongside an unsupported one: tests run, SKIP is still reported
R9="$TMP/r9"; make_repo "$R9"
echo 'def test_x(): pass' > "$R9/svc/test_x.py"
echo 'class T {}' > "$R9/backend/src/test/java/x/BazGreenTest.java"
set +e; OUT="$(run "$R9" 2>&1)"; RC=$?; set -e
check "mixed areas: SKIP plus GREEN-ON-OLD" $([[ $RC -eq 1 && "$OUT" == *"SKIP svc"* && "$OUT" == *"GREEN-ON-OLD"*"BazGreenTest"* ]]; echo $?)

# 10. helper files (not tests) alone do not count as changed tests
R10="$TMP/r10"; make_repo "$R10"
echo 'class H {}' > "$R10/backend/src/test/java/x/Helper.java"
set +e; OUT="$(run "$R10" 2>&1)"; RC=$?; set -e
check "support file only: no tests changed" $([[ $RC -eq 0 && "$OUT" == *"no tests changed"* ]]; echo $?)

# 10b. noise in <system-out>/CDATA and entities in names: passing test stays GREEN-ON-OLD, name is decoded
R10B="$TMP/r10b"; make_repo "$R10B"
echo 'class T {}' > "$R10B/backend/src/test/java/x/QuietNoiseTest.java"
set +e; OUT="$(run "$R10B" 2>&1)"; RC=$?; set -e
check "system-out noise is not a failure" $([[ $RC -eq 1 && "$OUT" == *"GREEN-ON-OLD"*"it's é A"* && "$OUT" != *"RED "* ]]; echo $?)

# 12. --files: only the child's own paths count; another child's half-written test stays out
R12="$TMP/r12"; make_repo "$R12"
echo 'x' > "$R12/frontend/src/mine-red.test.ts"
echo 'x' > "$R12/frontend/src/theirs.test.ts"
set +e; OUT="$(run "$R12" --files frontend/src/mine-red.test.ts 2>&1)"; RC=$?; set -e
check "--files limits the check to the listed paths" $([[ $RC -eq 0 && "$OUT" == *"mine-red.test.ts"* && "$OUT" != *"theirs.test.ts"* ]]; echo $?)
set +e; OUT="$(run "$R12" --files "frontend/README, frontend/src" 2>&1)"; RC=$?; set -e
check "--files takes folders and trims spaces" $([[ $RC -eq 1 && "$OUT" == *"GREEN-ON-OLD"*"theirs.test.ts"* ]]; echo $?)
set +e; "$SCRIPT" --files >/dev/null 2>&1; RC=$?; set -e
check "--files without a list exits 2" $([[ $RC -eq 2 ]]; echo $?)

# 13. pytest area (found by pyproject.toml): RED, GREEN-ON-OLD, does-not-import, untouched tests only counted
R13="$TMP/r13"; make_repo "$R13"
printf 'def test_old_behaviour(): pass\n' > "$R13/py/tests/test_calc.py"; ( cd "$R13" && git add -A && git commit -qm py )
printf 'def test_old_behaviour(): pass\n\ndef test_new_red_case(): pass\n' > "$R13/py/tests/test_calc.py"
printf 'def test_also_green(): pass\n' > "$R13/py/tests/test_more.py"
printf 'def test_x(): pass\n' > "$R13/py/tests/test_broken.py"
touch "$R13/py/feature.txt"
set +e; OUT="$(run "$R13" 2>&1)"; RC=$?; set -e
check "pytest: RED for the new failing test" $([[ "$OUT" == *"RED "*"py tests/test_calc.py::test_new_red_case"* ]]; echo $?)
check "pytest: GREEN-ON-OLD for a new passing test, exit 1" $([[ $RC -eq 1 && "$OUT" == *"GREEN-ON-OLD"*"test_more.py::test_also_green"* ]]; echo $?)
check "pytest: a file that does not import on old code is RED-COMPILE" $([[ "$OUT" == *"RED-COMPILE"*"tests/test_broken.py"* ]]; echo $?)
check "pytest: an untouched test is only counted" $([[ "$OUT" == *"UNCHANGED     1 test(s)"* && "$OUT" != *"test_old_behaviour"* ]]; echo $?)
check "pytest: the venv is not reported as a changed file" $([[ "$OUT" != *".venv"* ]]; echo $?)

# 14. Playwright specs (found by playwright.config.ts): RED, GREEN-ON-OLD, and a SKIP when the app does not start
R14="$TMP/r14"; make_repo "$R14"
echo 'x' > "$R14/web/e2e/checkout-red.spec.ts"
touch "$R14/web/feature.txt"
set +e; OUT="$(run "$R14" 2>&1)"; RC=$?; set -e
check "playwright: RED spec exits 0" $([[ $RC -eq 0 && "$OUT" == *"RED "*"web e2e/checkout-red.spec.ts > journey [chromium]"* ]]; echo $?)
check "playwright: an area without unit-test discovery says its specs ran" $([[ "$OUT" == *"SKIP web: unsupported for its other tests (its Playwright specs ran"* ]]; echo $?)
echo 'x' > "$R14/web/e2e/nav.spec.ts"
set +e; OUT="$(run "$R14" 2>&1)"; RC=$?; set -e
check "playwright: GREEN-ON-OLD spec exits 1" $([[ $RC -eq 1 && "$OUT" == *"GREEN-ON-OLD"*"e2e/nav.spec.ts"* ]]; echo $?)
( cd "$R14" && git add web/e2e && git commit -qm specs )   # the specs land; web/feature.txt stays uncommitted
echo x > "$R14/web/e2e/new-red.spec.ts"
set +e; OUT="$(run "$R14" 2>&1)"; RC=$?; set -e
check "playwright: paths relative to testDir map back to the spec" $([[ "$OUT" == *"RED "*"web e2e/new-red.spec.ts > journey"* ]]; echo $?)
R14B="$TMP/r14b"; make_repo "$R14B"
echo 'x' > "$R14B/web/e2e/nostart.spec.ts"
set +e; OUT="$(run "$R14B" 2>&1)"; RC=$?; set -e
check "playwright: specs that cannot run on old code are a SKIP, not an error" $([[ $RC -eq 0 && "$OUT" == *"SKIP web e2e: the specs did not run on the old code"* ]]; echo $?)

# 11. argument errors exit 2
set +e; "$SCRIPT" >/dev/null 2>&1; RC1=$?; "$SCRIPT" "$R4" no-such-ref >/dev/null 2>&1; RC2=$?; "$SCRIPT" "$TMP/missing" >/dev/null 2>&1; RC3=$?; set -e
check "usage, unknown ref and missing worktree exit 2" $([[ $RC1 -eq 2 && $RC2 -eq 2 && $RC3 -eq 2 ]]; echo $?)

[[ $FAILS -eq 0 ]] && echo "all passed" || { echo "$FAILS failed"; exit 1; }
