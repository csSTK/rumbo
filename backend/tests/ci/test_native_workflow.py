"""Static checks of .github/workflows/native.yml (debug APK and IPA builds, Capacitor shell)."""

import re
from pathlib import Path
from typing import Any

import pytest
import yaml

WORKFLOWS = Path(__file__).resolve().parents[3] / ".github" / "workflows"
SECRET_RE = re.compile(r"\$\{\{\s*secrets\.")
SHA_PIN_RE = re.compile(r"^[\w.-]+/[\w./-]+@[0-9a-f]{40}$")


def _load(name: str) -> dict[str, Any]:
    data = yaml.safe_load((WORKFLOWS / name).read_text())
    # YAML 1.1 reads the key `on` as True.
    if True in data:
        data["on"] = data.pop(True)
    return data


@pytest.fixture(scope="module")
def native() -> dict[str, Any]:
    return _load("native.yml")


@pytest.fixture(scope="module")
def native_text() -> str:
    return (WORKFLOWS / "native.yml").read_text()


def _steps(wf: dict[str, Any]) -> list[dict[str, Any]]:
    return [s for job in wf["jobs"].values() for s in job["steps"]]


def test_only_called_from_release_never_on_pull_request_or_dev(native: dict[str, Any]) -> None:
    assert set(native["on"]) == {"workflow_call"}


def test_release_calls_native_after_tests_with_read_only_token() -> None:
    release = _load("release.yml")
    job = release["jobs"]["native"]
    assert job["uses"] == "./.github/workflows/native.yml"
    assert job["needs"] == "tests"
    assert job["permissions"] == {"contents": "read"}
    assert release["on"] == {"push": {"branches": ["prd"]}}


def test_release_existing_jobs_unchanged() -> None:
    release = _load("release.yml")
    assert set(release["jobs"]) == {"tests", "symlinks", "publish", "native"}
    assert release["jobs"]["tests"]["with"] == {"backend": True, "frontend": True, "e2e": True}
    assert release["jobs"]["publish"]["permissions"] == {"contents": "read", "packages": "write"}
    assert "native" not in release["jobs"]["publish"].get("needs", "")


def test_permissions_are_contents_read_only(native: dict[str, Any]) -> None:
    assert native["permissions"] == {"contents": "read"}
    for job in native["jobs"].values():
        assert job.get("permissions", {"contents": "read"}) == {"contents": "read"}


EXPR_RE = re.compile(r"\$\{\{\s*(secrets|vars)\.")
SECRETS = [
    "ANDROID_KEYSTORE_BASE64",
    "ANDROID_KEYSTORE_PASSWORD",
    "ANDROID_KEY_ALIAS",
    "ANDROID_KEY_PASSWORD",
    "IOS_CERTIFICATE_P12_BASE64",
    "IOS_CERTIFICATE_PASSWORD",
    "IOS_PROVISIONING_PROFILE_BASE64",
    "IOS_TEAM_ID",
    "GOOGLE_SERVICES_JSON_BASE64",
]


def secret_leaks(wf: dict[str, Any]) -> list[str]:
    """Everything in a workflow that could expose a secret.

    Secrets outside env blocks, expressions in run scripts, printing of secret-bound env vars,
    env dumps, cat of decoded key files and shell tracing.
    """
    found: list[str] = []
    for name, job in wf["jobs"].items():
        for key, value in job.items():
            if key not in ("steps", "env") and SECRET_RE.search(str(value)):
                found.append(f"{name}: secret in job key {key}")
        bound = {k for k, v in job.get("env", {}).items() if SECRET_RE.search(str(v))}
        for step in job["steps"]:
            for key, value in step.items():
                if key not in ("env", "run") and SECRET_RE.search(str(value)):
                    found.append(f"{name}: secret outside env: {key}")
            bound_here = bound | {
                k for k, v in step.get("env", {}).items() if SECRET_RE.search(str(v))
            }
            script = step.get("run", "")
            if EXPR_RE.search(script):
                found.append(f"{name}: expression in run script")
            if re.search(r"set\s+-\w*x|set\s+-o\s+xtrace|bash\s+-\w*x|sh\s+-\w*x", script):
                found.append(f"{name}: shell tracing")
            if re.search(r"(^|[\s;&|(])(printenv|env)(\s*$|\s*[;&|)>])", script, re.M):
                found.append(f"{name}: environment dump")
            for line in script.splitlines():
                # Feeding a secret into `base64 --decode > file` is the one allowed use.
                line = re.sub(
                    r"\b(echo|printf)\b[^|;&]*\|\s*base64 --decode\s*>\s*(?!/dev/|/proc/)\S+",
                    "",
                    line,
                )
                m = re.search(r"\b(echo|printf)\b(.*)", line)
                if m:
                    for var in bound_here:
                        if re.search(rf"\${{?{var}\b", m.group(2)):
                            found.append(f"{name}: prints {var}")
                if re.search(
                    r"\bcat\s+(?!>)[^|;&]*(\$keystore|\$\{?(CERT_PATH|PROFILE_PATH))", line
                ):
                    found.append(f"{name}: cat of a decoded key file")
    return found


def test_native_workflow_leaks_no_secrets(native: dict[str, Any]) -> None:
    assert secret_leaks(native) == []


def test_secrets_are_declared_explicitly_and_not_inherited(native: dict[str, Any]) -> None:
    assert set(native["on"]["workflow_call"]["secrets"]) == set(SECRETS)
    assert all(v == {"required": False} for v in native["on"]["workflow_call"]["secrets"].values())
    call = _load("release.yml")["jobs"]["native"]
    assert call["secrets"] != "inherit"
    assert call["secrets"] == {n: f"${{{{ secrets.{n} }}}}" for n in SECRETS}


def _wf(run: str, env: dict[str, str] | None = None) -> dict[str, Any]:
    step: dict[str, Any] = {"run": run}
    if env:
        step["env"] = env
    return {"jobs": {"j": {"steps": [step]}}}


LEAKY = [
    ('echo "${{ secrets.X }}"', None),
    ('echo "${{ vars.X }}"', None),
    ('if [ -n "$K" ]; then echo "$K"; fi', {"K": "${{ secrets.X }}"}),
    ("test -n x && echo $K", {"K": "${{ secrets.X }}"}),
    ('printf "%s" "${K}"', {"K": "${{ secrets.X }}"}),
    ("printenv", None),
    ("env", None),
    ("env | sort", None),
    ('keystore="$RUNNER_TEMP/k"\ncat $keystore', None),
    ('cat "$CERT_PATH"', None),
    ('printf %s "$K" | base64 --decode > /dev/stdout', {"K": "${{ secrets.X }}"}),
    ('printf %s "$K" | base64 --decode > /dev/stderr', {"K": "${{ secrets.X }}"}),
    ('printf %s "$K" | base64 --decode > /proc/self/fd/1', {"K": "${{ secrets.X }}"}),
    ("set -eux", None),
    ("bash -x build.sh", None),
    ("set -o xtrace", None),
]


@pytest.mark.parametrize(("run", "env"), LEAKY)
def test_guard_flags_leaky_snippets(run: str, env: dict[str, str] | None) -> None:
    assert secret_leaks(_wf(run, env))


def test_guard_flags_secret_in_job_key_and_with() -> None:
    wf = _wf("true")
    wf["jobs"]["j"]["steps"][0]["with"] = {"token": "${{ secrets.X }}"}
    assert secret_leaks(wf)


def test_guard_accepts_clean_snippets() -> None:
    assert not secret_leaks(
        _wf('printf %s "$K" | base64 --decode > "$f"', {"K": "${{ secrets.X }}"})
    )
    assert not secret_leaks(_wf('echo "signed=true" >> "$GITHUB_OUTPUT"\nenv_name=1'))


def test_build_inputs_come_from_variables_not_secrets(native: dict[str, Any]) -> None:
    env = {k: v for job in native["jobs"].values() for k, v in job.get("env", {}).items()}
    for key in (
        "RUMBO_APP_ID",
        "RUMBO_APP_LINK_HOST",
        "RUMBO_IOS_SERVER_DOMAINS",
        "RUMBO_IOS_APPLINK_DOMAINS",
    ):
        assert f"vars.{key}" in env[key]


def test_artifacts_uploaded_for_both_platforms(native: dict[str, Any]) -> None:
    for job_name, artifact in (("android", "rumbo-android-debug-apk"), ("ios", "rumbo-ios-build")):
        steps = native["jobs"][job_name]["steps"]
        uploads = [s for s in steps if s.get("uses", "").startswith("actions/upload-artifact@")]
        assert [u["with"]["name"] for u in uploads] == [artifact]
        assert uploads[0]["with"]["if-no-files-found"] == "error"


def test_cleanup_steps_run_always(native: dict[str, Any]) -> None:
    for job_name in ("android", "ios"):
        last = native["jobs"][job_name]["steps"][-1]
        assert last["name"] == "Remove signing material"
        assert last["if"] == "always()"
    ios_cleanup = native["jobs"]["ios"]["steps"][-1]["run"]
    assert "security delete-keychain" in ios_cleanup


def test_android_commands_match_the_shell_project(native: dict[str, Any]) -> None:
    steps = native["jobs"]["android"]["steps"]
    runs = [s["run"] for s in steps if "run" in s]
    order = [
        runs.index("pnpm build"),
        runs.index("pnpm exec cap sync android"),
        runs.index("./gradlew assembleDebug"),
    ]
    assert order == sorted(order)
    gradle = next(s for s in steps if s.get("run") == "./gradlew assembleDebug")
    assert gradle["working-directory"] == "frontend/android"
    java = next(s for s in steps if s.get("uses", "").startswith("actions/setup-java@"))
    assert java["with"]["java-version"] == "21"
    assert (WORKFLOWS.parents[1] / "frontend" / "android" / "gradlew").is_file()


def test_ios_builds_the_spm_project_after_cap_sync(native: dict[str, Any]) -> None:
    steps = native["jobs"]["ios"]["steps"]
    runs = [s.get("run", "") for s in steps]
    assert runs.index("pnpm exec cap sync ios") > runs.index("pnpm build")
    xcode = "\n".join(r for r in runs if "xcodebuild" in r)
    assert "-project ios/App/App.xcodeproj" in xcode
    assert "-scheme App" in xcode
    assert "CODE_SIGNING_ALLOWED=NO" in xcode
    assert "-exportArchive" in xcode
    assert "RUMBO_IOS_SERVER_DOMAINS=" in xcode
    assert "RUMBO_IOS_APPLINK_DOMAINS=" in xcode
    assert "pod " not in xcode
    assert native["jobs"]["ios"]["runs-on"].startswith("macos")


def test_ios_signing_reaches_only_the_app_target(native: dict[str, Any]) -> None:
    steps = native["jobs"]["ios"]["steps"]
    runs = "\n".join(s.get("run", "") for s in steps)
    for setting in (
        "PRODUCT_BUNDLE_IDENTIFIER=",
        "PROVISIONING_PROFILE_SPECIFIER=",
        "DEVELOPMENT_TEAM=",
        "CODE_SIGN_STYLE=",
        "CODE_SIGN_IDENTITY=",
    ):
        assert not re.search(rf"(^|\s){setting}", runs, re.M)
    archive = next(s for s in steps if s.get("name") == "Archive signed")
    assert "CODE_SIGNING_ALLOWED=NO" not in archive["run"]
    for setting in (
        "RUMBO_APP_ID=",
        "RUMBO_IOS_CODE_SIGN_STYLE=Manual",
        "RUMBO_IOS_TEAM_ID=",
        "RUMBO_IOS_PROFILE_SPECIFIER=",
    ):
        assert setting in archive["run"]
    names = [s.get("name") for s in steps]
    assert names.index("Import signing certificate and profile") < names.index("Archive signed")
    assert names.index("Archive signed") < names.index("Export development-signed IPA")
    simulator = next(s for s in steps if s.get("name") == "Build unsigned simulator app")
    assert "CODE_SIGNING_ALLOWED=NO" in simulator["run"]
    assert "<key>signingCertificate</key>" in runs


def test_empty_app_id_variable_falls_back_to_the_default(native: dict[str, Any]) -> None:
    for job in native["jobs"].values():
        assert "vars.RUMBO_APP_ID || 'app.rumbo.trips'" in job["env"]["RUMBO_APP_ID"]


def test_keychain_hardening(native_text: str) -> None:
    assert "-T /usr/bin/codesign" in native_text
    assert " -A " not in native_text
    assert "-lut 3600" in native_text
    assert "rumbo-release" not in native_text


def test_node_version_satisfies_the_capacitor_cli(native: dict[str, Any]) -> None:
    for job in native["jobs"].values():
        node = next(s for s in job["steps"] if s.get("uses", "").startswith("actions/setup-node@"))
        assert int(node["with"]["node-version"]) >= 24


def test_actions_are_pinned_to_commit_shas(native: dict[str, Any]) -> None:
    for step in _steps(native):
        if "uses" in step:
            assert SHA_PIN_RE.match(step["uses"]), step["uses"]


RUNNER_CTX_RE = re.compile(r"\$\{\{[^}]*\brunner\.")


def test_no_runner_context_in_workflow_or_job_level_env() -> None:
    # The runner context is not allowed in workflow-level or job-level env.
    for path in sorted(WORKFLOWS.glob("*.yml")):
        wf = _load(path.name)
        assert not RUNNER_CTX_RE.search(str(wf.get("env", {}))), path.name
        for name, job in wf["jobs"].items():
            assert not RUNNER_CTX_RE.search(str(job.get("env", {}))), f"{path.name}: {name}"


def test_ios_signing_paths_are_set_first_from_runner_temp(native: dict[str, Any]) -> None:
    job = native["jobs"]["ios"]
    for var in ("KEYCHAIN_PATH", "PROFILE_PATH", "CERT_PATH"):
        assert var not in job["env"]
    first = job["steps"][0]
    assert "uses" not in first
    # Runs before checkout: the job default working directory (frontend) does not exist yet.
    assert first["working-directory"] == "${{ github.workspace }}"
    for var, name in (
        ("KEYCHAIN_PATH", "rumbo-build.keychain-db"),
        ("PROFILE_PATH", "rumbo.mobileprovision"),
        ("CERT_PATH", "rumbo-cert.p12"),
    ):
        assert f'echo "{var}=$RUNNER_TEMP/{name}" >> "$GITHUB_ENV"' in first["run"]


def test_google_services_json_is_written_only_when_the_secret_is_set(
    native: dict[str, Any],
) -> None:
    steps = [
        s for s in native["jobs"]["android"]["steps"] if "google-services.json" in s.get("run", "")
    ]
    assert len(steps) == 1
    step = steps[0]
    assert step["env"] == {
        "GOOGLE_SERVICES_JSON_BASE64": "${{ secrets.GOOGLE_SERVICES_JSON_BASE64 }}"
    }
    script = step["run"]
    assert re.search(r'if \[ -n "\$GOOGLE_SERVICES_JSON_BASE64" \]', script)
    assert script.index("if [") < script.index("base64 --decode")
    assert "android/app/google-services.json" in script
    names = [s.get("name") for s in native["jobs"]["android"]["steps"]]
    sync = next(
        i
        for i, s in enumerate(native["jobs"]["android"]["steps"])
        if s.get("run") == "pnpm exec cap sync android"
    )
    build = next(
        i
        for i, s in enumerate(native["jobs"]["android"]["steps"])
        if s.get("name") == "Build debug APK"
    )
    assert sync < names.index(step["name"]) < build


def test_ios_builds_select_the_push_entitlements_only_when_the_variable_is_set(
    native: dict[str, Any],
) -> None:
    job = native["jobs"]["ios"]
    assert job["env"]["RUMBO_IOS_APS_ENVIRONMENT"] == "${{ vars.RUMBO_IOS_APS_ENVIRONMENT }}"
    builds = [
        s
        for s in job["steps"]
        if "xcodebuild archive" in s.get("run", "") or "xcodebuild build" in s.get("run", "")
    ]
    assert len(builds) == 2
    for step in builds:
        run = step["run"]
        assert (
            "${RUMBO_IOS_APS_ENVIRONMENT:+CODE_SIGN_ENTITLEMENTS=App/AppPush.entitlements}" in run
        )
        assert 'RUMBO_IOS_APS_ENVIRONMENT="${RUMBO_IOS_APS_ENVIRONMENT:-}"' in run
        # The push entitlements are never selected unconditionally.
        assert run.count("AppPush.entitlements") == 1
