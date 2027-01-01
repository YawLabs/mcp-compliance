import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const releaseSh = readFileSync(fileURLToPath(new URL("../../release.sh", import.meta.url)), "utf8");

// The text of one top-level shell function in release.sh, from `name() {` to
// the `}` that closes it in column 0 -- so a test can run the real function in
// bash instead of pattern-matching its source.
function shellFunction(source: string, name: string): string {
  const match = source.match(new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}$`, "m"));
  if (!match) throw new Error(`release.sh no longer defines ${name}()`);
  return match[0];
}

// Run `script` in bash after the named release.sh functions, with `args` as
// "$@" and `env` added to the environment. Returns bash's exit status and
// trimmed stdout. A value whose exact bytes matter goes through `env`: on
// Windows the arguments reach bash through one command line, which Cygwin/MSYS
// bash re-splits, and a trailing CR does not survive that.
function runShell(
  source: string,
  names: string[],
  script: string,
  args: string[] = [],
  env: Record<string, string> = {},
) {
  const defs = names.map((name) => shellFunction(source, name)).join("\n");
  const result = spawnSync("bash", ["-c", `${defs}\n${script}`, "release-test", ...args], {
    encoding: "utf-8",
    env: { ...process.env, ...env },
  });
  if (result.error) throw result.error;
  return { status: result.status, stdout: (result.stdout ?? "").trim() };
}

describe("release.sh MCP Registry calls", () => {
  // mcp-publisher waits for the registry's answer with no limit of its own, so
  // release.sh runs each call to it -- every login and every publish attempt --
  // through mcp_bounded, its time limit. A call added or edited without it
  // would hang the release on a registry that never answers.
  it("runs every mcp-publisher login and publish through mcp_bounded", () => {
    const calls = releaseSh
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("#") && /"\$MP" (login|publish)\b/.test(line));
    expect(calls.filter((line) => line.includes('"$MP" login')).length).toBeGreaterThanOrEqual(2);
    expect(calls.filter((line) => line.includes('"$MP" publish')).length).toBeGreaterThanOrEqual(1);
    for (const line of calls) {
      expect(line, "release.sh runs mcp-publisher without its time limit").toMatch(
        /mcp_bounded "\$MP" (login|publish)\b/,
      );
    }
  });

  // A first login the limit stopped is the registry not answering, not a bad
  // token: mcp_login_fail says so, where a bare fail would blame the token.
  it("fails a first login through mcp_login_fail", () => {
    expect(releaseSh).toMatch(/^mcp_login_fail\(\) \{$/m);
    expect(releaseSh).toMatch(/mcp_login_fail "mcp-publisher login failed/);
    expect(releaseSh).not.toMatch(/\bfail "mcp-publisher login failed/);
    // The registry decides the namespace grant at login but refuses only at
    // publish, so a login failure that names a token scope blames something
    // that cannot cause it.
    expect(releaseSh).not.toMatch(/mcp_login_fail "[^"]*read:org/);
  });

  // A proxy's refusal is matched right after the quoted URL, so a reason
  // phrase with a colon counts and a server's bytes echoed inside Go's quotes
  // do not; and a publish refused with a 403 gets its note, from a flag taken
  // before the publish log is removed.
  it("matches a proxy's refusal after the URL, and notes a 403 on publish", () => {
    expect(releaseSh).toContain('error sending request: [A-Z][a-z]+ "[^"]*": (');
    expect(releaseSh).toMatch(/MCP_REFUSED_NAMESPACE=true; fi\n\s*rm -f "\$MCP_PUBLISH_LOG"/);
    expect(releaseSh).toContain("A 403 on publish is the registry refusing the io.github.YawLabs namespace");
  });

  // Releases run end-to-end from the workstation; there is no CI mode to hand
  // a publish off to, and none of its dead branches should come back.
  it("has no CI mode: no IS_CI, release.yml hand-off, GITHUB_REF_NAME version or --provenance publish", () => {
    expect(releaseSh).not.toMatch(
      /IS_CI|release\.yml|GITHUB_REF_NAME|NODE_AUTH_TOKEN|--provenance|gh run (list|watch)|github-oidc/,
    );
    expect(releaseSh).not.toMatch(/github actions|oidc/i);
    // The asset staging script wrote Actions step outputs for a workflow
    // that does not exist.
    const stage = readFileSync(
      fileURLToPath(new URL("../../scripts/stage-release-asset.mjs", import.meta.url)),
      "utf8",
    );
    expect(stage).not.toContain("GITHUB_OUTPUT");
  });

  // mcp-publisher does read MCP_GITHUB_TOKEN when -token is empty; a comment
  // saying otherwise steers the next edit wrong.
  it("does not claim mcp-publisher ignores MCP_GITHUB_TOKEN", () => {
    expect(releaseSh).not.toMatch(/(ignores?|does not read|doesn't read)[^\n]*MCP_GITHUB_TOKEN/i);
  });

  // The first mcp_bounded call sets the limit up; a flag inherited from the
  // environment must not stand in for that.
  it("sets the time limit up itself, whatever the environment carries", () => {
    expect(releaseSh).toMatch(/^MCP_TIMEOUT_READY=""$/m);
  });

  // aws-mcp v2.7.6: `gh auth token` gave a gho_ token, the registry answered
  // 401 "This type of token is not accepted" -- after npm and the GitHub
  // release. The interactive device-flow login cannot publish an org
  // namespace (403), so a classic PAT in MCP_REGISTRY_TOKEN is the one
  // supported route. Pre-flight checks it unconditionally: there is no CI
  // mode that could skip it.
  it("the MCP Registry token must be a classic PAT, checked in pre-flight and again at step 6", () => {
    const preflight = releaseSh.indexOf("\nif [ -f server.json ]; then\n  resolve_registry_auth\n");
    expect(preflight, "pre-flight no longer resolves the registry credential").toBeGreaterThanOrEqual(0);
    expect(releaseSh.indexOf("resolve_registry_auth() {"), "called before it is defined").toBeLessThan(preflight);
    expect(preflight, "resolved after step 1").toBeLessThan(releaseSh.indexOf('step 1 "Test and lint"'));
    expect(releaseSh).toMatch(/if ! registry_token_accepted "\$MCP_REGISTRY_LOGIN_TOKEN"; then/);
    expect(releaseSh).toMatch(/^ {2}\[\[ "\$1" =~ \^ghp_\[A-Za-z0-9\]\+\$ \]\]$/m);
    // Re-resolved at step 6 (house rule: re-read at each step boundary).
    const step6 = releaseSh.indexOf('step 6 "Publish to MCP Registry"');
    expect(releaseSh.indexOf("\n  resolve_registry_auth\n", step6), "step 6 does not re-resolve").toBeGreaterThan(
      step6,
    );
    // No gh-token fallback: it yields a refused credential.
    expect(releaseSh).not.toMatch(/=\$\(gh auth token/);
    expect(releaseSh).not.toMatch(/MCP_REGISTRY_TOKEN:=/);
    expect(releaseSh).not.toMatch(/^\s*MCP_REGISTRY_TOKEN=/m);
    // Every PAT login, first and on retry, uses the checked token -- through
    // the environment, never on argv.
    const logins = releaseSh
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("#") && /"\$MP" login\b/.test(line));
    expect(logins.length).toBe(2);
    for (const login of logins) {
      expect(login).toMatch(
        /^ +MCP_GITHUB_TOKEN="\$MCP_REGISTRY_LOGIN_TOKEN" mcp_bounded "\$MP" login github >\/dev\/null \\$/,
      );
    }
    expect(releaseSh).not.toMatch(/^[^#\n]*"\$MP" login[^\n]*-token/m);
    expect(releaseSh).not.toMatch(/^\s*export MCP_GITHUB_TOKEN/m);
  });

  // The login lines themselves, run in bash with a stand-in mcp-publisher
  // that reports what it was given: the token reaches it through
  // MCP_GITHUB_TOKEN, is absent from argv, and nothing prints it.
  it("each login hands mcp-publisher the token in MCP_GITHUB_TOKEN, not argv, and prints nothing of it", () => {
    const secret = `ghp_${"Z1y2X3w4V5".repeat(3)}qq`;
    const dir = mkdtempSync(join(tmpdir(), "mcp-compliance-login-"));
    try {
      const fake = join(dir, "fake-mcp-publisher").replace(/\\/g, "/");
      const report = join(dir, "report").replace(/\\/g, "/");
      const logins = releaseSh
        .split("\n")
        .filter((line) => !line.trimStart().startsWith("#") && /"\$MP" login\b/.test(line))
        .map((line) => line.replace(/ >\/dev\/null \\$/, "").trim());
      expect(logins.length).toBe(2);
      for (const login of logins) {
        const script = [
          'warn() { echo "$1"; }',
          shellFunction(releaseSh, "mcp_timeout_setup"),
          shellFunction(releaseSh, "mcp_bounded"),
          `printf '%s\\n' '#!/bin/bash' 'printf "argv=%s\\n" "$*" > "${report}"' 'printf "env=%s\\n" "\${MCP_GITHUB_TOKEN:-}" >> "${report}"' > "${fake}"`,
          `chmod +x "${fake}"`,
          `MP="${fake}"`,
          "MCP_TIMEOUT_READY=",
          `${login} >/dev/null`,
          '[ -n "$MCP_GITHUB_TOKEN" ] && echo after=set || echo after=unset',
        ].join("\n");
        const result = spawnSync("bash", ["-c", script], {
          encoding: "utf-8",
          env: { ...process.env, MCP_REGISTRY_LOGIN_TOKEN: secret, MCP_GITHUB_TOKEN: "" },
        });
        expect(result.status).toBe(0);
        const seen = readFileSync(report, "utf8");
        expect(seen).toContain("argv=login github\n");
        expect(seen).toContain(`env=${secret}\n`);
        expect(seen.split("\n")[0]).not.toContain(secret);
        expect(result.stdout).toBe("after=unset\n");
        expect(result.stderr).not.toContain(secret);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // The check is behavioural, run in bash: a `ghp_*` glob accepted a bare
  // "ghp_" and a token with a trailing CR (a CRLF line in ~/.bash_profile),
  // which passed pre-flight and then failed the login after npm and the
  // GitHub release had shipped.
  it.each([
    ["a real-shaped classic PAT", `ghp_${"A1b2C3d4E5".repeat(3)}xyzzy0`, 0],
    ["a bare ghp_", "ghp_", 1],
    ["a classic PAT with a trailing CR", `ghp_${"A1b2C3d4E5".repeat(3)}xyzzy0\r`, 1],
    ["a classic PAT with a trailing space", `ghp_${"A1b2C3d4E5".repeat(3)}xyzzy0 `, 1],
    ["a gho_ OAuth token", `gho_${"A1b2C3d4E5".repeat(3)}xyzzy0`, 1],
    ["a fine-grained github_pat_ token", "github_pat_11AAAAAAA0abcdefghijkl_mnopqrstuvwxyz", 1],
    ["an empty value", "", 1],
  ])("registry_token_accepted: %s", (_label, token, expected) => {
    const { status } = runShell(
      releaseSh,
      ["registry_token_accepted"],
      'registry_token_accepted "$RELEASE_TEST_TOKEN"',
      [],
      { RELEASE_TEST_TOKEN: token },
    );
    expect(status).toBe(expected);
  });

  // A token rejected for its shape is never printed: only the fixed text and,
  // for another kind, a short lowercase prefix.
  it("never prints the token when resolve_registry_auth refuses it", () => {
    const secret = `ghp_${"Q9w8E7r6T5".repeat(3)}zz`;
    for (const token of [`${secret}\r`, `${secret} `, `gho_${"Q9w8E7r6T5".repeat(3)}zz`]) {
      const result = spawnSync(
        "bash",
        [
          "-c",
          `fail() { echo "$1"; exit 1; }\n${shellFunction(releaseSh, "registry_token_accepted")}\n${shellFunction(releaseSh, "resolve_registry_auth")}\nresolve_registry_auth`,
        ],
        { encoding: "utf-8", env: { ...process.env, MCP_REGISTRY_TOKEN: token } },
      );
      expect(result.status).toBe(1);
      expect(result.stdout).not.toContain("Q9w8E7r6T5");
    }
  });

  it("pins mcp-publisher 1.8.23 and verifies its tarball against an embedded hash per platform", () => {
    expect(releaseSh).toMatch(/^ {2}MCP_PUBLISHER_VERSION=1\.8\.23$/m);
    expect(releaseSh).not.toContain("releases/latest");
    expect(releaseSh).toMatch(
      /"https:\/\/github\.com\/modelcontextprotocol\/registry\/releases\/download\/v\$\{MCP_PUBLISHER_VERSION\}\/mcp-publisher_\$\{OS\}_\$\{ARCH\}\.tar\.gz"/,
    );
    // The official v1.8.23 tarball hashes, all six platforms.
    const hashes = Object.fromEntries(
      [...releaseSh.matchAll(/^ {4}([a-z]+_[a-z0-9]+)\) +MP_SHA256=([0-9a-f]+) ;;$/gm)].map((m) => [m[1], m[2]]),
    );
    expect(hashes).toEqual({
      darwin_amd64: "6f322f40c026617fa52d12fc759a180cb39a1b5faa4f6952d214985cb5dbb734",
      darwin_arm64: "8de65360d7f6334132f71418459eed525932f57f664bfaf1b9923b9df35c3a00",
      linux_amd64: "d338561760933e87af6dfce4673b0b9e76d2bb7b954f8d090a9285a77a2d449c",
      linux_arm64: "e51a5525015dafba9ec38a5a2efc624b9a224c0a5f6263332656b6e7ed53edf8",
      windows_amd64: "69addf31645af2fb8f2ca488efb5176237441f4b18e36f4fd55f9520a8980bcc",
      windows_arm64: "fb9ca557dcdcf13936b50f1ad06049c728d26c0682d99ce1ffc186bdcb2bbdd6",
    });
    // An unknown platform fails closed unless MCP_PUBLISHER names a binary.
    expect(releaseSh).toMatch(/^ {4}\*\) MP_SHA256="" ;;$/m);
    expect(releaseSh).toMatch(
      /else\n {4}\[ -n "\$MP_SHA256" \] \|\| fail "No pinned mcp-publisher checksum for \$\{OS\}\/\$\{ARCH\} -- set MCP_PUBLISHER/,
    );
    // A mismatch refuses before anything is extracted.
    const check = releaseSh.indexOf('if [ "$MP_GOT_SHA" != "$MP_SHA256" ]; then');
    expect(check).toBeGreaterThan(0);
    expect(check).toBeLessThan(releaseSh.indexOf('tar xzf "$MP_TMP/mp.tar.gz"'));
    expect(releaseSh).toContain("refusing to install it");
    // Cached or fresh, the binary must report the pinned version.
    expect(releaseSh).toMatch(/\*"mcp-publisher \$\{MCP_PUBLISHER_VERSION\} "\*\) ;;/);
  });

  it("reuses a cached mcp-publisher only at an os/arch path with a sidecar naming the pinned hash", () => {
    expect(releaseSh).toMatch(
      /MP="\$HOME\/\.local\/bin\/mcp-publisher-v\$\{MCP_PUBLISHER_VERSION\}-\$\{OS\}_\$\{ARCH\}"/,
    );
    expect(releaseSh).toMatch(/MP_SIDECAR="\$\{MP\}\.sha256"/);
    expect(releaseSh).toMatch(/\[ "\$\(sed -n 's\/\^tarball=\/\/p' "\$MP_SIDECAR"\)" = "\$MP_SHA256" \]/);
    expect(releaseSh).toMatch(/\[ "\$\(sed -n 's\/\^binary=\/\/p' "\$MP_SIDECAR"\)" = "\$\(mp_sha256 "\$MP"\)" \]/);
    expect(releaseSh).toMatch(
      /printf 'tarball=%s\\nbinary=%s\\n' "\$MP_SHA256" "\$\(mp_sha256 "\$MP"\)" > "\$MP_SIDECAR"/,
    );
    // The sidecar is written only after the tarball hash check.
    expect(releaseSh.indexOf('if [ "$MP_GOT_SHA" != "$MP_SHA256" ]; then')).toBeLessThan(
      releaseSh.indexOf('> "$MP_SIDECAR"'),
    );
    // Windows arch comes from the environment: x64 Git Bash on ARM64 says x86_64.
    expect(releaseSh).not.toMatch(/^\s*ARCH=\$\(uname -m/m);
    expect(releaseSh).toMatch(/ARCH=\$\(mcp_publisher_arch "\$OS" "\$\(uname -m\)" "\$\{PROCESSOR_ARCHITEW6432:-\}"/);
  });

  // Args: os, uname -m, PROCESSOR_ARCHITEW6432, PROCESSOR_ARCHITECTURE,
  // PROCESSOR_IDENTIFIER.
  it.each([
    [
      "Git Bash under x64 emulation on ARM64",
      ["windows", "x86_64", "", "AMD64", "ARMv8 (64-bit) Family 8 Model 1"],
      "arm64",
    ],
    ["native ARM64 Windows", ["windows", "x86_64", "", "ARM64", "ARMv8 (64-bit)"], "arm64"],
    ["WOW64 on ARM64", ["windows", "i686", "ARM64", "x86", "ARMv8 (64-bit)"], "arm64"],
    ["x64 Windows", ["windows", "x86_64", "", "AMD64", "Intel64 Family 6 Model 154"], "amd64"],
    ["linux aarch64", ["linux", "aarch64", "", "", ""], "arm64"],
    ["linux x86_64", ["linux", "x86_64", "", "", ""], "amd64"],
    ["darwin arm64", ["darwin", "arm64", "", "", ""], "arm64"],
    ["darwin x86_64", ["darwin", "x86_64", "", "", ""], "amd64"],
  ])("mcp_publisher_arch: %s", (_label, args, expected) => {
    const { status, stdout } = runShell(releaseSh, ["mcp_publisher_arch"], 'mcp_publisher_arch "$@"', args);
    expect(status).toBe(0);
    expect(stdout).toBe(expected);
  });

  // A resume after the push: origin/main moving past the release commit made
  // HEAD fail to contain it, and pulling moved HEAD off the tag, so the
  // resume could not run at all. With v$VERSION on origin at HEAD, only
  // origin/main containing HEAD is required, and step 3 pushes nothing.
  it("a resume whose tag is already on origin at HEAD needs only origin/main to contain HEAD, and skips the push", () => {
    const body = shellFunction(releaseSh, "assert_up_to_date_with_origin");
    expect(body).toMatch(
      /if release_tag_pushed_at_head; then\n {4}if ! git merge-base --is-ancestor HEAD origin\/main; then/,
    );
    expect(body.indexOf("release_tag_pushed_at_head")).toBeLessThan(
      body.indexOf("git merge-base --is-ancestor origin/main HEAD"),
    );
    const tagCheck = shellFunction(releaseSh, "release_tag_pushed_at_head");
    expect(tagCheck).toMatch(/git ls-remote --tags origin "refs\/tags\/v\$\{VERSION\}"/);
    expect(tagCheck).toMatch(/\[ "\$\(git rev-parse "v\$\{VERSION\}\^\{commit\}"\)" = "\$\(git rev-parse HEAD\)" \]/);
    // Pre-flight runs the check, before step 1.
    const call = releaseSh.search(/^ *assert_up_to_date_with_origin$/m);
    expect(call).toBeGreaterThan(releaseSh.indexOf("assert_up_to_date_with_origin() {"));
    expect(call).toBeLessThan(releaseSh.indexOf('step 1 "Test and lint"'));
    // Step 3 re-reads both conditions and skips the push.
    const step3 = releaseSh.indexOf('step 3 "Commit, tag, and push"');
    expect(step3).toBeGreaterThan(0);
    const skip = releaseSh
      .slice(step3)
      .search(
        /if release_tag_pushed_at_head && git merge-base --is-ancestor HEAD origin\/main; then\n +info "[^"]*nothing to push"/,
      );
    expect(skip).toBeGreaterThan(0);
    expect(step3 + skip).toBeLessThan(releaseSh.indexOf("git push origin main --follow-tags", step3));
  });

  // The same check, run in bash against a scratch clone and its bare origin.
  it("release_tag_pushed_at_head is true only for a pushed tag, the same object on origin, naming HEAD", () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-compliance-resume-"));
    try {
      const script = [
        "set -e",
        'cd "$1"',
        "git init -q --bare origin.git",
        "git init -q -b main work && cd work",
        "git config user.email t@example.com && git config user.name t && git config commit.gpgsign false && git config tag.gpgsign false",
        "git remote add origin ../origin.git",
        "git commit -q --allow-empty -m one",
        "VERSION=1.0.0",
        "git tag -a v1.0.0 -m v1.0.0",
        "release_tag_pushed_at_head && echo pushed-before || echo unpushed",
        "git push -q origin main --follow-tags",
        "release_tag_pushed_at_head && echo pushed || echo unpushed-after",
        "git commit -q --allow-empty -m two",
        "release_tag_pushed_at_head && echo still-at-head || echo moved",
        "git checkout -q --detach v1.0.0",
        "git tag -d v1.0.0 >/dev/null && git tag -a v1.0.0 -m other",
        "release_tag_pushed_at_head && echo same-object || echo other-object",
        "VERSION=2.0.0",
        "release_tag_pushed_at_head && echo has-2 || echo no-2",
      ].join("\n");
      const { status, stdout } = runShell(releaseSh, ["release_tag_pushed_at_head"], script, [dir]);
      expect(status).toBe(0);
      expect(stdout.split(/\r?\n/)).toEqual(["unpushed", "pushed", "moved", "other-object", "no-2"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Under pipefail a failed ls-remote ended the run through the ERR trap with
  // no reason given; swallowing it instead would skip the tag-drift check.
  it("stops with a reason when the tag-drift ls-remote fails", () => {
    expect(releaseSh).toMatch(
      /^ORIGIN_TAG_SHA=\$\(git ls-remote [^\n]*\) \\\n {2}\|\| fail "git ls-remote origin failed/m,
    );
  });
});

describe("server.json against the MCP Registry's field limits", () => {
  // v0.18.0 of postgres-mcp hit this in production: the registry checks these
  // fields at publish, which runs AFTER npm publish, so a violation leaves the
  // version live on npm with no registry entry until a re-run. release.sh
  // checks the same fields before the version bump; this keeps `npm test`
  // honest about them too. Numbers from the 2025-12-11 schema server.json
  // declares; lengths are CODE POINTS, which is what JSON Schema maxLength
  // counts.
  const pkg = JSON.parse(readFileSync(fileURLToPath(new URL("../../package.json", import.meta.url)), "utf8"));
  const server = JSON.parse(readFileSync(fileURLToPath(new URL("../../server.json", import.meta.url)), "utf8"));

  it("has a 1-100 code point description", () => {
    const length = typeof server.description === "string" ? [...server.description].length : -1;
    expect(
      length >= 1 && length <= 100,
      `server.json description is ${length} code points; the registry allows 1-100`,
    ).toBe(true);
  });

  it("has a 1-100 code point title when it declares one", () => {
    if (server.title === undefined) return;
    const length = typeof server.title === "string" ? [...server.title].length : -1;
    expect(length >= 1 && length <= 100, `server.json title is ${length} code points; the registry allows 1-100`).toBe(
      true,
    );
  });

  it("has a registry name in the namespace pattern, 3-200 code points", () => {
    const name = String(server.name);
    const length = [...name].length;
    expect(name, "name must be namespace/server").toMatch(/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/);
    expect(length, `name is ${length} code points; the registry allows 3-200`).toBeGreaterThanOrEqual(3);
    expect(length, `name is ${length} code points; the registry allows 3-200`).toBeLessThanOrEqual(200);
    expect(server.name, "server.json name must equal package.json mcpName").toBe(pkg.mcpName);
  });

  it("declares the npm package by its package.json name, over stdio", () => {
    const packages = server.packages as Array<{
      identifier?: string;
      registryType?: string;
      transport?: { type?: string };
    }>;
    expect(packages[0]?.registryType).toBe("npm");
    expect(packages[0]?.identifier).toBe(pkg.name);
    expect(packages[0]?.transport?.type).toBe("stdio");
  });

  it("release.sh checks these limits before the version bump", () => {
    const guard = releaseSh.indexOf("REGISTRY_FIELD_ERRS=$(node -e");
    expect(guard, "release.sh: no MCP Registry field-limit guard found").toBeGreaterThan(0);
    const bumpAt = releaseSh.indexOf('npm version "$VERSION" --no-git-tag-version');
    expect(bumpAt, "release.sh: version bump not found").toBeGreaterThan(0);
    expect(guard, "the field-limit guard must run before the version bump").toBeLessThan(bumpAt);
    expect(releaseSh).toMatch(/dLen > 100/);
    expect(releaseSh).toMatch(/tLen > 100/);
    expect(releaseSh).toMatch(/registryType !== "npm"/);
    expect(releaseSh).toMatch(/server\.json violates the MCP Registry schema/);
  });
});
