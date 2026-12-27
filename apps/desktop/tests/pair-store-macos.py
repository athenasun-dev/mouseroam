# SPDX-License-Identifier: MPL-2.0
"""Compile, but never run, the production helper. Test a separate fake under /private/tmp."""
from base64 import b64decode, b64encode
import os
from pathlib import Path
import platform
import select
import shutil
import subprocess
import sys
import tempfile
import time

if sys.platform != "darwin":
    raise SystemExit("Requires macOS Swift, CryptoKit and the macOS SDK")

desktop = Path(__file__).resolve().parents[1]
sandbox = Path(tempfile.mkdtemp(prefix="mouseroam-review-pairstore-", dir="/private/tmp"))
env = dict(HOME=str(sandbox), TMPDIR=str(sandbox) + "/", PATH=os.environ["PATH"],
           SWIFT_MODULECACHE_PATH=str(sandbox / "ModuleCache"))
shutil.copyfile(desktop / "native/macos/PairStore.swift", sandbox / "main.swift")
shutil.copyfile(desktop / "tests/pair-store-macos.swift", sandbox / "fixture.swift")
compile_swift = ["xcrun", "swiftc", "-target", platform.machine() + "-apple-macosx13.5",
                 "-O", "-framework", "Security"]
real = sandbox / "compile-only"
fake = sandbox / "MouseRoam"
subprocess.run(compile_swift + ["main.swift", "-o", real], cwd=sandbox, env=env, check=True)
subprocess.run(compile_swift + ["-D", "PAIR_STORE_TESTS", "main.swift", "fixture.swift", "-o", fake],
               cwd=sandbox, env=env, check=True)
assert b"MOUSEROAM_TEST_PAIR" not in real.read_bytes()
assert b"MOUSEROAM_TEST_PAIR_CASE" in fake.read_bytes()
# Deliberately inspect the production binary without running it. A legacy
# label update can trigger another system prompt even in noninteractive mode.
imports = subprocess.check_output(["nm", "-u", real], cwd=sandbox, env=env)
assert b"_SecItemCopyMatching" in imports and b"_SecItemAdd" in imports
for symbol in [b"_SecItemUpdate", b"_SecItemDelete", b"_SecKeychainItemModify", b"_SecKeychainItemDelete"]:
    assert symbol not in imports, symbol
symbols = subprocess.check_output(["nm", "-u", fake], cwd=sandbox, env=env)
for symbol in [b"SecItemCopyMatching", b"SecItemUpdate", b"SecItemDelete", b"SecItemAdd", b"SecKeychain"]:
    assert symbol not in symbols
print("PASS production helper imports lookup and creation only, test helper isolated")


def case(mode, delay=0):
    return dict(env, MOUSEROAM_TEST_PAIR_CASE=mode, MOUSEROAM_TEST_PAIR_DELAY_MS=str(delay))


def request(mode, *lines):
    result = subprocess.run([fake, "--serve"], cwd=sandbox, env=case(mode),
                            input=b"".join(line + b"\n" for line in lines), capture_output=True,
                            timeout=10, check=True)
    assert not result.stderr
    return result.stdout.splitlines()


def ok(line):
    assert line.startswith(b"ok ")
    return b64decode(line[3:], validate=True)


# Produce a v1 combined record independently of the Swift helper.
example = b'{"peerName":"fixture"}'
legacy = subprocess.check_output(["node", "-e", """
    const crypto = require("node:crypto")
    const key = crypto.createHash("sha256").update(process.cwd()).digest()
    const nonce = crypto.randomBytes(12)
    const cipher = crypto.createCipheriv("aes-256-gcm",key,nonce)
    const payload = cipher.update(require("node:fs").readFileSync(0))
    process.stdout.write(Buffer.concat([nonce,payload,cipher.final(),cipher.getAuthTag()]))
"""], cwd=sandbox, input=example, env=env)
seal = b"seal " + b64encode(example)
opened = b"open " + b64encode(legacy)
quiet = b"quiet " + b64encode(legacy)
decoded = b"ok " + b64encode(example)

assert request("allow", quiet, opened) == [decoded, decoded]
assert request("prompt", quiet, quiet) == [b"locked", b"locked"]
reused = request("once", quiet, opened, quiet, opened, seal)
assert reused[:-1] == [b"locked", b"waiting", decoded, decoded, decoded]
assert request("allow", b"open " + reused[-1][3:]) == [decoded]
for mode in ["deny", "cancel", "locked"]:
    assert request(mode, quiet, opened, seal, opened) == [b"locked", b"waiting"] + [b"denied"] * 3
assert request("screen", opened, quiet, seal) == [b"locked"] * 3
assert request("failed", opened) == [b"failed"]
assert request("corrupt", seal, opened, quiet) == [b"invalid"] * 3
assert request("lock-during-lookup", opened, quiet) == [b"locked"] * 2
assert request("missing", opened, quiet, opened) == [b"pair-invalid"] * 3
assert not (sandbox / "created").exists()
first, second = request("fresh", seal, seal)
assert (sandbox / "created").is_file()
assert len(ok(first)) == len(example) + 28 and ok(first) != ok(second)
print("PASS v1 compatibility, single prompt, quiet startup, cancel/deny, missing key and fresh item label")

bad = b"open " + b64encode(legacy[:-1] + bytes([legacy[-1] ^ 1]))
assert request("allow", bad, opened) == [b"pair-invalid", decoded]
malformed = [b"", b"quiet", b"seal ", b"open AA==", b"bad e30=", b"seal #", b"seal \xff",
             b"seal " + b64encode(b"x" * 65536), b"open " + b"A" * 100000]
assert request("prompt", *malformed, quiet) == [b"invalid"] * len(malformed) + [b"locked"]
for size in [1, 4096, 65535]:
    payload = b"a" * size
    encrypted, = request("allow", b"seal " + b64encode(payload))
    restored, = request("allow", b"open " + encrypted[3:])
    assert len(ok(encrypted)) == size + 28 and ok(restored) == payload
assert subprocess.run([fake, "open"], input=b"", capture_output=True, cwd=sandbox, env=env).returncode != 0
print("PASS frame limits, invalid data rejection, mixed input and EOF")

def read_line(process, timeout=5):
    assert select.select([process.stdout], [], [], timeout)[0], "response timed out"
    return process.stdout.readline().rstrip(b"\n")


with subprocess.Popen([fake, "--serve"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                      cwd=sandbox, env=case("prompt", 900), bufsize=0) as proc:
    proc.stdin.write(opened + b"\n")
    assert read_line(proc) == b"waiting"
    assert not select.select([proc.stdout], [], [], 0.25)[0], "waiting response was buffered"
    assert read_line(proc) == decoded
    proc.stdin.close()
    assert proc.wait(timeout=3) == 0
print("PASS waiting signal emitted before blocking and helper terminates when input closes")

# A desktop host may exit while the OS dialog is pending. Inherit the outer
# stdout directly, so EOF proves that the helper (not just its host) exited.
with subprocess.Popen([sys.executable, "-B", "-c", """
import os, subprocess, sys
helper = subprocess.Popen(["./MouseRoam", "--serve"], stdin=subprocess.PIPE)
helper.stdin.write(sys.stdin.buffer.readline())
helper.stdin.flush()
sys.stdin.buffer.readline()
os._exit(0)
"""], stdin=subprocess.PIPE, stdout=subprocess.PIPE, cwd=sandbox,
                      env=case("prompt", 8000), bufsize=0) as host:
    host.stdin.write(opened + b"\n")
    assert read_line(host) == b"waiting"
    host.stdin.close()
    assert host.wait(timeout=3) == 0
    assert read_line(host, 3) == b""
print("PASS helper exits on host loss during an authorization request")

with subprocess.Popen([fake, "--serve"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                      cwd=sandbox, env=case("prompt"), bufsize=0) as proc:
    for which in ["keychain", "screen"]:
        proc.stdin.write(opened + b"\n")
        assert read_line(proc) == b"waiting" and read_line(proc) == decoded
        (sandbox / ("lock-" + which)).touch()
        if which == "keychain":
            proc.stdin.write(quiet + b"\n")
            assert read_line(proc) == b"locked"
        else:
            time.sleep(1.6)  # No new messages during the lock.
        (sandbox / ("unlock-" + which)).touch()
        proc.stdin.write(quiet + b"\n")
        assert read_line(proc) == b"locked", "credential survived lock"
    proc.stdin.close()
    assert proc.wait(timeout=3) == 0
print("PASS lock invalidation, including idle screen lock")
print("Retained isolated test binary:", fake)
