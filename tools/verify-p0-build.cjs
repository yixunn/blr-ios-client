'use strict';
// No arguments: offline JS gates, with an ephemeral P0 test workspace only.
// --prepare and --package are Codemagic-only; neither replaces checkout sources.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const source = 'BLRiOSClient/GameWebView.swift';
const project = 'BLRiOSClient.xcodeproj/project.pbxproj';
const stage = 'build/p0-project';
const auto = 'tools/test-autoreturn.cjs';
const diag = 'tools/test-diagnostics.cjs';
const independent = 'tools/test-p0-diagnostics.cjs';
const pins = {
  [source]: 'd934ef50aed802d291cbfffdc54b7a35df2d00be40cd0debb3a14d83a8139b74',
  [project]: '808854c94fdbaf4b1e6723b21599872458da4363cf53e38b2227a5ba4a2864e3',
  [auto]: '1c872b4784ff80cadd271b02e803bcc581635088c5e2ad3d32db3801222b3de2',
  [diag]: '0b8823edd57dc203dcc1a74a20f32578bfaccd10780091c99656c0ef9d163a0a',
  'tools/test-recovery.py': 'bd92e780ab66209a175e26b20ac943c61a1cc72634490e42f9b693ca138e4928',
  [independent]: 'daabaaaa09d295a1e07f7db4e010526c81f8324d45aa81a6db05443c1a697fd2',
  'tools/patch-p0-diagnostics.cjs': '9de6301504956884263dc69ce2dd45df8314d54d385ab4a4e393bf76a32ddcd3',
  'tools/p0-resource-flow.cjs': 'cb93220c93d561d4a00c078caec3fd761b5094823dbe300571584ef4a431b75b'
};
const baselineRef = '4d69f54e47917acc14c1e2a8eb2b4621a06dcc06';
const negativeSHA = '75c862056199e23789dc0bfe8044c7404cb014253f723244b2c04df6af779a42';
const candidateSHA256 = 'f6428b41160742c51fb33e9ebb7fc408cc45f0aff1054d7e6c5fae2bad741172';
const mappedSHA = 'c28d19a607589438661075d8b66a701ae5d0ca6c070b3e4df0bf210678767159';
const buildID = 'p0-733a973f194536d3';
const version = 'diag7-p0';
const packageBinaryEntry = 'Payload/BLRiOSClient.app/BLRiOSClient';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const file = name => path.join(root, name);
const read = name => fs.readFileSync(file(name), 'utf8');
const json = name => JSON.parse(read(name));
function verify(name, expected, base = root) {
  const full = path.join(base, name);
  assert.ok(fs.lstatSync(full).isFile(), name);
  assert.equal(sha(fs.readFileSync(full)), expected, name);
}
function checkInputs() {
  for (const [name, digest] of Object.entries(pins)) verify(name, digest);
}
function once(text, token) {
  assert.equal(text.split(token).length, 2, `expected one occurrence: ${token}`);
}
function candidateSource() {
  const { applyPatch, BUILD_PLACEHOLDER } = require('./patch-p0-diagnostics.cjs');
  const swift = applyPatch(read(source));
  assert.equal(sha(swift), candidateSHA256);
  once(swift, `static let diagnosticVersion = "${version}"`);
  once(swift, 'blr-diag7-');
  once(swift, `static let buildID = "${buildID}"`);
  assert.doesNotMatch(swift, /autoreturn6|blr-diag6-/);
  assert.equal('p0-' + sha(swift.replace(buildID, BUILD_PLACEHOLDER)).slice(0, 16), buildID);
  return swift;
}
function mappedAutoReturn() {
  const original = read(auto);
  const lines = original.split('\n');
  for (const [line, before, after] of [
    [742, 'static let diagnosticVersion = "autoreturn6"', `static let diagnosticVersion = "${version}"`],
    [748, 'blr-diag6-', 'blr-diag7-']
  ]) {
    const expected = `    assert.ok(source.includes('${before}'));`;
    once(original, expected);
    assert.equal(lines[line - 1], expected);
    lines[line - 1] = expected.replace(before, after);
  }
  const mapped = lines.join('\n');
  assert.doesNotMatch(mapped, /autoreturn6|blr-diag6-/);
  assert.equal(sha(mapped), mappedSHA);
  return mapped;
}
function node(cwd, ...args) {
  const env = { ...process.env };
  delete env.SOURCE_FILE;
  const out = execFileSync(process.execPath, args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  process.stdout.write(out);
  return out.replace(/\r\n/g, '\n');
}
function counts(behavior, diagnostics) {
  assert.equal((behavior.match(/^PASS /gm) || []).length, 57);
  assert.deepEqual(behavior.match(/^ALL_PASS .*$/gm), ['ALL_PASS 57']);
  for (const [label, value] of Object.entries({ tests: 31, pass: 31, fail: 0, cancelled: 0, skipped: 0, todo: 0 })) {
    assert.deepEqual(diagnostics.match(new RegExp(`^# ${label} .*$`, 'gm')), [`# ${label} ${value}`]);
  }
  return { autoReturn: 57, diagnostics: 31 };
}
function suites(dir) {
  return counts(node(dir, auto), node(dir, '--test', '--test-reporter=tap', diag));
}
const expectedProbe = {
  passed: ['nativeWiring', 'nativePrivacy', 'statsTests', 'caches', 'flowTests', 'clockTests', 'bridge'],
  buildID, candidateSHA256
};
function jsGates(swift, mapped, cloud) {
  const v6 = cloud ? counts(read('build/v6-auto.log'), read('build/v6-diag.log')) : suites(root);
  const output = node(root, independent);
  const prefix = 'P0 candidate PASS: ';
  const lines = output.split('\n').filter(line => line.startsWith(prefix));
  assert.equal(lines.length, 1);
  const probe = JSON.parse(lines[0].slice(prefix.length));
  assert.deepEqual(probe, expectedProbe);
  const parent = fs.realpathSync(os.tmpdir());
  const temp = fs.mkdtempSync(path.join(parent, 'blr-p0-js-'));
  assert.equal(path.dirname(temp), parent);
  assert.match(path.basename(temp), /^blr-p0-js-[a-zA-Z0-9]{6}$/);
  const owned = new Map();
  const remember = name => owned.set(name, fs.lstatSync(name, { bigint: true }));
  function checkOwned(name, directory) {
    const before = owned.get(name);
    const now = fs.lstatSync(name, { bigint: true });
    assert.ok(before && before.dev === now.dev && before.ino === now.ino);
    assert.ok(directory ? now.isDirectory() : now.isFile());
    assert.equal(fs.realpathSync(name), name);
  }
  remember(temp);
  try {
    for (const dir of ['tools', 'BLRiOSClient']) {
      const name = path.join(temp, dir);
      fs.mkdirSync(name);
      remember(name);
    }
    for (const [name, data] of [[source, swift], [auto, mapped], [diag, fs.readFileSync(file(diag))]]) {
      const target = path.join(temp, name);
      fs.writeFileSync(target, data, { flag: 'wx' });
      remember(target);
    }
    verify(source, candidateSHA256, temp);
    verify(auto, mappedSHA, temp);
    verify(diag, pins[diag], temp);
    const p0 = suites(temp);
    checkInputs();
    return { v6, p0, probe, mappedAutoReturnSHA256: mappedSHA };
  } finally {
    // Only our exclusive writes, then empty directories. A changed path or
    // unexpected occupant stops cleanup; do not traverse or force removal.
    checkOwned(temp, true);
    for (const name of [source, auto, diag]) {
      const target = path.join(temp, name);
      if (!owned.has(target)) continue;
      checkOwned(path.dirname(target), true);
      checkOwned(target, false);
      fs.unlinkSync(target);
    }
    for (const dir of [path.join(temp, 'tools'), path.join(temp, 'BLRiOSClient'), temp]) {
      if (!owned.has(dir)) continue;
      checkOwned(dir, true);
      fs.rmdirSync(dir);
    }
  }
}
// Only these literal forms occur in the two pinned Swift files. Swift removes
// the closing delimiter's indentation, not arbitrary whitespace inside a line.
function embeddedScripts(swift) {
  function literal(pattern, indent) {
    const [match] = swift.matchAll(pattern);
    assert.ok(match && match[1], `missing Swift literal: ${pattern}`);
    const text = match[1].replace(new RegExp(`^ {${indent}}`, 'gm'), '');
    assert.ok(!text.includes('\0'));
    return text;
  }
  return {
    diagnosticScript: literal(/enum GameDiagnosticProbe \{\s*static let script = #"""\n([\s\S]*?)\n    """#/g, 4),
    autoReturnScript: literal(/enum GameAutoReturn \{\s*static let script = #"""\n([\s\S]*?)\n    """#/g, 4),
    renderOptimization: literal(/case \.game:\s*let script = """\n([\s\S]*?)\n {16}"""/g, 16),
    dprScript: literal(/let dprScript = WKUserScript\(\s*source: "([^"\n]+)",/g, 0),
    spyScript: literal(/let spyScript = WKUserScript\(\s*source: """\n([\s\S]*?)\n {12}"""/g, 12)
  };
}
function packageContract(swift) {
  const scripts = embeddedScripts(swift);
  const original = embeddedScripts(read(source));
  assert.equal(sha(original.diagnosticScript), 'bb0b0eaa8f9f6637de4ca3565b7b14eac07b3359dabc5179ee418e3331310767');
  assert.equal(sha(scripts.diagnosticScript), 'ea5aa210e8fcfdacae53f9ea2cf434c0c01ed3141f86695275d3e65d14b1d12e');
  assert.deepEqual(scripts, { ...original, diagnosticScript: scripts.diagnosticScript });
  return { entry: packageBinaryEntry, version, buildID, scripts, legacyProbe: original.diagnosticScript };
}

// Use the same Python standard library on the build host and offline. The
// first line is a trusted JSON contract; the rest is the exact ZIP being hashed.
// No member is extracted to disk or executed. Only the main image is inspected.
const archiveChecks = String.raw`
import hashlib, io, json, plistlib, stat, struct, sys, zipfile

def require(condition, message):
    if not condition:
        raise SystemExit(message)

def digest(data):
    return hashlib.sha256(data).hexdigest()

def read_app(data, entry):
    prefix, executable = entry.rsplit('/', 1)
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        items = archive.infolist()
        require(2 <= len(items) <= 256 and sum(i.file_size for i in items) <= 64*1024*1024, 'ZIP limits')
        seen = set()
        for item in items:
            name = item.filename
            parts = name.rstrip('/').split('/')
            require(name == item.orig_filename and '\\' not in name and not {'', '.', '..'}.intersection(parts), 'invalid ZIP path')
            require(name == 'Payload/' or name.startswith(prefix + '/'), 'unexpected app or payload')
            key = name.rstrip('/').casefold()
            require(key not in seen, 'duplicate ZIP entry')
            seen.add(key)
            require(not (item.flag_bits & 1) and stat.S_IFMT(item.external_attr >> 16) in (0, stat.S_IFDIR if item.is_dir() else stat.S_IFREG), 'invalid ZIP member')
            require('_codesignature' not in key and not key.endswith('.mobileprovision'), 'signed archive')
        image = archive.getinfo(entry)
        mode = image.external_attr >> 16
        require(stat.S_ISREG(mode) and mode & stat.S_IXUSR, 'main ZIP member is not executable')
        require(archive.testzip() is None, 'ZIP CRC failure')
        info = archive.read(prefix + '/Info.plist')
        app = archive.read(image)
    plist = plistlib.loads(info)
    require(isinstance(plist, dict), 'invalid Info.plist root')
    expected = {'CFBundleIdentifier': 'com.blr.iosclient', 'CFBundleExecutable': executable,
                'CFBundlePackageType': 'APPL', 'CFBundleSupportedPlatforms': ['iPhoneOS'],
                'DTPlatformName': 'iphoneos', 'CFBundleShortVersionString': '1.0', 'CFBundleVersion': '1'}
    for key, value in expected.items():
        require(plist.get(key) == value, 'Info.plist mismatch: ' + key)
    return app, {'entryCount': len(items), 'bundleID': expected['CFBundleIdentifier'],
                 'plistSHA256': digest(info), 'executableSHA256': digest(app)}

def string_section(app):
    magic, cpu, _, kind, count, size = struct.unpack_from('<6I', app)
    require((magic, cpu, kind) == (0xfeedfacf, 0x0100000c, 2), 'expected arm64 Mach-O executable')
    pos, limit = 32, 32 + size
    require(0 < count <= size // 8 and limit <= len(app), 'invalid Mach-O header')
    platforms, entries = [], []
    text_sections = None
    for _ in range(count):
        require(pos + 8 <= limit, 'short load command')
        cmd, n = struct.unpack_from('<II', app, pos)
        require(n >= 8 and n % 8 == 0 and pos + n <= limit, 'invalid load command')
        require(cmd != 0x1d, 'LC_CODE_SIGNATURE present')
        if cmd == 0x32:  # LC_BUILD_VERSION, PLATFORM_IOS (not iOS Simulator)
            require(n >= 24, 'short build version')
            platforms.append(struct.unpack_from('<I', app, pos + 8)[0])
        if cmd == 0x80000028:  # LC_MAIN: entryoff is relative to __TEXT
            require(n == 24, 'invalid LC_MAIN size')
            entries.append(struct.unpack_from('<Q', app, pos + 8)[0])
        if cmd == 0x19:  # LC_SEGMENT_64
            require(n >= 72, 'short segment')
            seg, vm, span, offset, length, maxprot, initprot, sections = struct.unpack_from('<16s4Q3I', app, pos + 8)
            require(n == 72 + 80 * sections and offset + length <= len(app), 'invalid segment')
            if seg.rstrip(b'\0') == b'__TEXT':
                require(text_sections is None and offset == 0 and length <= span, 'invalid __TEXT segment')
                require(maxprot & initprot & 4, 'non-executable __TEXT segment')
                text_sections = {}
                for at in range(pos + 72, pos + n, 80):
                    name, owner, addr, amount, start, flags = struct.unpack_from('<16s16sQQI12xI', app, at)
                    name = name.rstrip(b'\0')
                    if name not in (b'__text', b'__cstring'):
                        continue
                    require(owner == seg and name not in text_sections, 'invalid or duplicate __TEXT section')
                    require(limit <= start < start + amount <= length and addr == vm + start, 'invalid __TEXT range')
                    if name == b'__text':
                        require(flags & 0xff == 0 and flags & 0x80000400, 'expected instruction section')
                    else:
                        require(flags & 0xff == 2, 'expected C string literals')
                    text_sections[name] = (start, start + amount)
        pos += n
    require(pos == limit and platforms == [2], 'not an iPhoneOS executable')
    require(text_sections and b'__text' in text_sections, 'missing __TEXT,__text')
    require(b'__cstring' in text_sections, 'missing __TEXT,__cstring')
    code, code_end = text_sections[b'__text']
    start, end = text_sections[b'__cstring']
    require(code_end <= start or end <= code, 'overlapping code and string sections')
    require(len(entries) == 1, 'expected one LC_MAIN')
    require(entries[0] % 4 == 0 and code <= entries[0] <= code_end - 4, 'invalid arm64 entry point')
    return start, app[start:end]

def check(contract, data):
    app, result = read_app(data, contract['entry'])
    start, text = string_section(app)
    # Match whole NUL-delimited literals. Swift may fold the version into SESSION.
    pool = b'\0' + text
    def find(value):
        return pool.find(b'\0' + value.encode('utf-8') + b'\0')
    errors, scripts = [], {}
    if b'autoreturn6' in text or find(contract['legacyProbe']) >= 0:
        errors.append('legacy v6')
    if find(contract['buildID']) < 0:
        errors.append('buildID')
    if find(contract['version']) < 0 and find('SESSION ' + contract['version']) < 0:
        errors.append('diagnosticVersion')
    for name, value in contract['scripts'].items():
        raw, offset = value.encode('utf-8'), find(value)
        if offset < 0:
            errors.append(name)
        scripts[name] = {'binaryOffset': start + offset, 'utf8Bytes': len(raw), 'sha256': digest(raw)}
    require(not errors, 'P0 identity mismatch: ' + ', '.join(errors))
    return dict(result, sdk='iphoneos', arch='arm64', unsigned=True, embeddedScripts=scripts)
`;
// Exercise the same layout parser in preflight. Inert data, no app identity,
// native instructions or files; these tests cannot produce build evidence.
function testArchiveLayout() {
  const tests = String.raw`
def sample(code=True, entries=(0,), prot=5, code_size=8):
    sections = 1 + int(code)
    segment_size = 72 + sections * 80
    start = 32 + segment_size + 24 + len(entries) * 24
    strings = start + (8 if code else 0)
    size = strings + 2
    header = struct.pack('<8I', 0xfeedfacf, 0x0100000c, 0, 2, 2 + len(entries), start - 32, 0, 0)
    segment = struct.pack('<II16s4Q4I', 25, segment_size, b'__TEXT', 0, size, 0, size, 5, prot, sections, 0)
    def section(name, offset, length, flags):
        return struct.pack('<16s16s2Q8I', name, b'__TEXT', offset, length, offset, 0, 0, 0, flags, 0, 0, 0)
    if code:
        segment += section(b'__text', start, code_size, 0x80000400)
    segment += section(b'__cstring', strings, 2, 2)
    commands = struct.pack('<6I', 50, 24, 2, 0, 0, 0)
    for delta in entries:
        commands += struct.pack('<IIQQ', 0x80000028, 24, start + delta, 0)
    return header + segment + commands + (b'fixture!' if code else b'') + b'x\0'

for delta in (0, 4):
    image = sample(entries=(delta,))
    require(string_section(image) == (len(image) - 2, b'x\0'), 'wrong literal range')
invalid = [
    (sample(code=False, entries=()), 'missing __TEXT,__text'),
    (sample(entries=()), 'expected one LC_MAIN'),
    (sample(entries=(0, 4)), 'expected one LC_MAIN'),
    (sample(entries=(2,)), 'invalid arm64 entry point'),
    (sample(entries=(8,)), 'invalid arm64 entry point'),
    (sample(code_size=9), 'overlapping code and string sections'),
    (sample(prot=1), 'non-executable __TEXT segment')
]
for image, reason in invalid:
    try:
        string_section(image)
    except SystemExit as error:
        require(str(error) == reason, 'wrong layout rejection: ' + str(error))
    else:
        raise SystemExit('accepted invalid layout: ' + reason)
print(len(invalid))
`;
  const count = execFileSync('python3', ['-I', '-B', '-c', archiveChecks + tests], { encoding: 'utf8', timeout: 30000 });
  assert.equal(count.trim(), '7');
}
const inspectArchive = archiveChecks + String.raw`
contract = json.loads(sys.stdin.buffer.readline())
try:
    print(json.dumps(check(contract, sys.stdin.buffer.read())))
except (KeyError, ValueError, struct.error, zipfile.BadZipFile, plistlib.InvalidFileException):
    raise SystemExit('malformed or incomplete ZIP, plist or Mach-O')
`;
function verifyIPA(ipa, contract) {
  assert.ok(ipa.length > 0 && ipa.length <= 32 * 1024 * 1024, 'invalid IPA size');
  const input = Buffer.concat([Buffer.from(JSON.stringify(contract) + '\n'), ipa]);
  const result = spawnSync('python3', ['-I', '-B', '-c', inspectArchive], { input, encoding: 'utf8', timeout: 30000 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`IPA rejected: ${result.stderr.trim() || 'inspection failed'}`);
  const details = JSON.parse(result.stdout);
  for (const [name, value] of Object.entries(contract.scripts)) {
    assert.equal(details.embeddedScripts[name].sha256, sha(value), name);
  }
  return { ...details, ipaSHA256: sha(ipa), bytes: ipa.length };
}
function readArchive(filename) {
  const stat = fs.lstatSync(filename);
  assert.ok(stat.isFile() && stat.size > 0 && stat.size <= 32 * 1024 * 1024, 'invalid IPA file');
  return fs.readFileSync(filename);
}
function recovery(name, digest) {
  const report = json(name);
  assert.equal(report.sourceSha256, digest);
  assert.equal(report.allPass, true);
  assert.equal(report.passed, 20);
  assert.equal(report.failed, 0);
  const b = report.baseline;
  assert.equal(b.commit, baselineRef);
  assert.equal(b.sourceSha256, negativeSHA);
  assert.ok(Number.isInteger(b.failed) && b.failed >= 1 && Number.isInteger(b.passed) && b.passed >= 0 && b.failed + b.passed === 20);
  return report;
}
function cloudIdentity() {
  assert.equal(process.platform, 'darwin');
  const { CM_BUILD_ID, BUILD_NUMBER } = process.env;
  assert.ok(CM_BUILD_ID && /^\d+$/.test(BUILD_NUMBER || ''), 'missing Codemagic build identity');
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  assert.match(commit, /^[0-9a-f]{40}$/);
  return { cmBuildID: CM_BUILD_ID, buildNumber: BUILD_NUMBER, commit };
}
// Stage only the 12 tracked, regular files from the two build #22 trees. A
// local workspace or leftover app beside them is never a compilation input.
function projectManifest() {
  const dirs = ['BLRiOSClient', 'BLRiOSClient.xcodeproj'];
  const git = (...args) => execFileSync('git', args, { cwd: root });
  const trees = git('rev-parse', ...dirs.map(dir => `HEAD:${dir}`)).toString().trim().split(/\r?\n/);
  assert.deepEqual(trees, ['82f75e4aea700223f68117e1d25d6bd309811485', 'cdd45ae10172609c99e68f9367f3f69192da5e2a']);
  const entries = git('ls-tree', '-rz', 'HEAD', '--', ...dirs).toString().split('\0').filter(Boolean);
  assert.equal(entries.length, 12);
  const manifest = {};
  for (const entry of entries) {
    const [, blob, name] = /^100644 blob ([a-f0-9]{40})\t(.+)$/.exec(entry) || [];
    assert.ok(blob && name, 'unexpected project entry');
    const digest = sha(git('cat-file', 'blob', blob));
    verify(name, digest);
    manifest[name] = name === source ? candidateSHA256 : digest;
  }
  assert.equal(manifest[source], candidateSHA256);
  assert.equal(manifest[project], pins[project]);
  return manifest;
}
function stagedInputs(manifest) {
  for (const [name, digest] of Object.entries(manifest)) verify(`${stage}/${name}`, digest);
}
function main() {
  const mode = process.argv[2] || '--js';
  const offline = mode === '--verify-ipa';
  if (offline) assert.ok(process.argv.length === 4 && process.argv[3], 'usage: --verify-ipa <path or ->');
  else assert.ok(process.argv.length <= 3 && ['--js', '--preflight', '--prepare', '--package'].includes(mode));
  checkInputs();
  const swift = candidateSource();
  const contract = packageContract(swift);
  const identity = { version, buildID, candidateSHA256, baselineSHA256: pins[source] };
  if (offline) {
    const ipa = process.argv[3] === '-' ? fs.readFileSync(0) : readArchive(process.argv[3]);
    return { ...identity, archiveInspection: verifyIPA(ipa, contract) };
  }
  const mapped = mappedAutoReturn();
  if (mode === '--js') return { ...identity, js: jsGates(swift, mapped, false) };
  const manifest = projectManifest();
  if (mode === '--preflight') {
    testArchiveLayout();
    return { ...identity, projectFiles: Object.keys(manifest).length };
  }
  const cloud = cloudIdentity();
  const reports = {
    v6: recovery('build/recovery-tests.json', pins[source]),
    p0: recovery('build/p0-recovery-tests.json', candidateSHA256)
  };
  assert.deepEqual(reports.v6.baseline, reports.p0.baseline);
  verify('tools/GameWebView.p0.swift', candidateSHA256);
  const checks = 'build/p0-checks.json';
  const output = 'build/BLRiOSClient.ipa';
  const inputs = { ...identity, cloud, pins, reports, manifest };
  assert.ok(!fs.existsSync(file(output)), 'refusing to replace an existing IPA');
  if (mode === '--prepare') {
    const js = jsGates(swift, mapped, true);
    fs.mkdirSync(file(stage));
    for (const name of Object.keys(manifest)) {
      const target = file(`${stage}/${name}`);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const from = name === source ? 'tools/GameWebView.p0.swift' : name;
      fs.copyFileSync(file(from), target, fs.constants.COPYFILE_EXCL);
    }
    stagedInputs(manifest);
    fs.writeFileSync(file(checks), JSON.stringify({ ...inputs, js }, null, 2) + '\n', { flag: 'wx' });
    return json(checks);
  }
  const evidence = json(checks);
  const totals = { autoReturn: 57, diagnostics: 31 };
  assert.deepEqual(evidence, { ...inputs, js: { v6: totals, p0: totals, probe: expectedProbe, mappedAutoReturnSHA256: mappedSHA } });
  stagedInputs(manifest);
  const archive = 'build/p0-unverified/archive.zip';
  const ipa = readArchive(file(archive));
  evidence.unsignedRelease = verifyIPA(ipa, contract);
  const app = 'build/p0-derived/Build/Products/Release-iphoneos/BLRiOSClient.app';
  verify(`${app}/BLRiOSClient`, evidence.unsignedRelease.executableSHA256);
  verify(`${app}/Info.plist`, evidence.unsignedRelease.plistSHA256);
  // Commit evidence first. Create the artifact name atomically, without
  // overwriting an existing file, only after the actual build output matches.
  fs.writeFileSync(file(checks), JSON.stringify(evidence, null, 2) + '\n');
  assert.deepEqual(json(checks), evidence);
  verify(archive, evidence.unsignedRelease.ipaSHA256);
  fs.linkSync(file(archive), file(output));
  return evidence;
}
console.log(JSON.stringify(main()));
