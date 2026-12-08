import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

function workflow(name) {
  return readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8')
}

const release = workflow('release')

test('CI runs for pull requests and pushes to dev and main', () => {
  assert.match(workflow('ci'), /^on:\n {2}pull_request:\n {2}push:\n {4}branches: \[dev, main\]\n\n/m)
})

test('release runs for v tags only, excluding tag deletions', () => {
  assert.match(release, /^on:\n {2}push:\n {4}tags: \['v\*'\]\n\n/m)
  assert.match(release, /^ {2}publish:\n {4}if: \$\{\{ !github\.event\.deleted \}\}$/m)
})

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'tilr-release-test-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  // Git hooks export repository-specific variables. Keep them out of the fixture.
  const env = { ...process.env }
  const gitVariables = execFileSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8' })
  for (const name of gitVariables.trim().split('\n')) delete env[name]
  const git = (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim()
  git('init', '--quiet')
  git('config', 'user.name', 'Release test')
  git('config', 'user.email', 'release@example.test')
  const tree = git('mktree')
  const main = git('commit-tree', tree, '-m', 'Tagged commit')
  const mainTip = git('commit-tree', tree, '-p', main, '-m', 'Promoted commit')
  git('update-ref', 'refs/remotes/origin/main', mainTip)
  const offMain = git('commit-tree', tree, '-p', main, '-m', 'Unpromoted commit')
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: 'fixture', version: '0.1.0', tilrApi: '0.2.0' }))
  return { cwd, env, git, main, offMain }
}

function runRelease(t, tag, onMain) {
  const { cwd, env, git, main, offMain } = fixture(t)
  git('tag', tag, onMain ? main : offMain)
  git('checkout', '--quiet', '--detach', `refs/tags/${tag}`)

  const validate = release.match(
    /^ {6}- name: Validate release tag\n {8}shell: bash\n {8}run: \|\n((?: {10}[^\n]*\n)+)/m,
  )
  const version = release.match(/^ {6}- run: (npm version .+)$/m)
  const publish = release.match(/^ {6}- run: (npm publish .+)$/m)
  assert.ok(validate && version && publish, 'release workflow must validate, set version, and publish')

  // Execute the workflow's shell, replacing only the registry operation.
  const script = [
    'npm() {',
    '  case "$1" in',
    '    version) command npm "$@" ;;',
    '    publish) printf "%s\\n" "$@" ;;',
    '    *) return 1 ;;',
    '  esac',
    '}',
    validate[1].replace(/^ {10}/gm, ''),
    'source "$GITHUB_ENV"',
    version[1],
    publish[1],
  ].join('\n')
  const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', script], {
    cwd,
    encoding: 'utf8',
    env: { ...env, GITHUB_REF_NAME: tag, GITHUB_ENV: join(cwd, 'github-env') },
  })
  assert.ifError(result.error)
  return { ...result, manifest: JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')) }
}

for (const [tag, channel] of [
  ['v1.2.3', 'latest'],
  ['v1.2.3-rc.4', 'next'],
]) {
  test(`${tag} publishes the tag version to ${channel}`, t => {
    const { status, stderr, stdout, manifest } = runRelease(t, tag, true)
    assert.equal(status, 0, stderr)
    assert.equal(manifest.version, tag.slice(1))
    assert.equal(manifest.tilrApi, '0.2.0')
    assert.deepEqual(stdout.trim().split('\n').slice(1), [
      'publish',
      '--provenance',
      '--access',
      'public',
      '--tag',
      channel,
    ])
  })
}

test('a tag off main fails before changing the version or publishing', t => {
  const { status, stderr, stdout, manifest } = runRelease(t, 'v1.2.3', false)
  assert.equal(status, 1)
  assert.match(stderr, /commit on main/)
  assert.equal(stdout, '')
  assert.equal(manifest.version, '0.1.0')
})

test('an unsupported v tag fails before publishing', t => {
  const { status, stderr, stdout } = runRelease(t, 'v1.2.3-beta.1', true)
  assert.equal(status, 1)
  assert.match(stderr, /Invalid release tag/)
  assert.equal(stdout, '')
})
