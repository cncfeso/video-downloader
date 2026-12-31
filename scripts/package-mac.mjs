import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'

process.chdir(path.resolve(import.meta.dirname, '..'))
const { arch, platform } = process
if (platform !== 'darwin' || !['arm64', 'x64'].includes(arch)) {
  throw new Error('Use a native Apple Silicon or Intel macOS host to build the matching DMG.')
}
const run = (name, ...args) => execFileSync(name, args, { stdio: 'inherit' })
const python = '.venv/bin/python'
const machine = arch === 'arm64' ? 'arm64' : 'x86_64'
if (execFileSync('uname', ['-m'], { encoding: 'utf8' }).trim() !== machine) throw new Error('Node must run natively.')
run('python3', '-c', "import platform,sys; assert sys.version_info[:2] == (3,12) and platform.machine() == '" + machine + "'")
if (!process.argv.includes('--prepared-media')) run('python3', 'scripts/build-mac-ffmpeg.py')
run('pnpm', 'run', 'engine:build')
for (const tool of ['media-engine', 'site-extractor', 'ffmpeg', 'ffprobe']) {
  const binary = path.resolve('resources/engine', tool)
  run('lipo', binary, '-verify_arch', machine)
  run('codesign', '--force', '--sign', '-', '--timestamp=none', binary)
}
run('pnpm', 'run', 'build')
run(python, 'scripts/prepare-distribution.py')
run('pnpm', 'exec', 'electron-builder', '--mac', 'dmg', '--' + arch, '--publish', 'never')
const { version } = JSON.parse(readFileSync('package.json', 'utf8'))
run(python, 'scripts/verify-package.py', 'release/' + version + '/VideoDownloader-' + version + '-mac-' + arch + '.dmg')
