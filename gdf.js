import fs from 'node:fs'
import url from 'node:url'
import path from 'node:path'
import * as readline from 'node:readline'
import { execSync } from 'node:child_process'

import * as ejs from 'ejs'
import chalk from 'chalk'
import semver from 'semver'
import * as Diff from 'diff'
import * as ShellQuote from 'shell-quote'

// defaults for all the flags that will be saved
export const defaults = {
  alpine: false,
  bun: false,
  build: '',
  cache: false,
  caddy: false,
  cmd: '',
  deferBuild: false,
  dev: false,
  entrypoint: '',
  distroless: false,
  ignoreScripts: false,
  legacyPeerDeps: false,
  link: false,
  litefs: false,
  litestream: false,
  nginxRoot: '',
  port: 0,
  swap: '',
  windows: false,

  packages: { base: [], build: [], deploy: [] },
  vars: { base: {}, build: {}, deploy: {} },
  args: { base: {}, build: {}, deploy: {} },
  instructions: { base: null, build: null, deploy: null },
  secrets: []
}

const ALPINE_MAPPINGS = {
  'build-essential': 'build-base',
  'chromium-sandbox': 'chromium-chromedriver',
  'node-gyp': 'gyp',
  'pkg-config': 'pkgconfig',
  python: 'python3',
  'python-is-python3': 'python3',
  sqlite3: 'sqlite'
}

const __dirname = url.fileURLToPath(new URL('.', import.meta.url))

// Generate Dockerfile class
const BUN_SCRIPT_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']

// bun flags that take a separate value, e.g. --preload ./instrument.ts
const BUN_VALUE_FLAGS = ['--preload', '-r', '--require', '--import', '--config', '-c', '--cwd',
  '--env-file', '--tsconfig-override', '--define', '-d', '--loader', '-l', '--conditions']

export class GDF {
  static templates = path.join(__dirname, 'templates')
  static runners = []

  // enable geneator to be extended via mixins
  static extend(mixin) {
    const descriptors = Object.getOwnPropertyDescriptors(mixin.prototype)

    for (const [method, descriptor] of Object.entries(descriptors)) {
      if (method === 'run') {
        this.runners.push(descriptor.value)
      } else if (method !== 'constructor') {
        Object.defineProperty(this.prototype, method, descriptor)
      }
    }
  }

  // Where the app is.  Used both for scanning and is updated with new files.
  _appdir = null

  // Parsed package.json file contents.
  #pj

  // which packager is used (npm, pnpm, yarn)
  #packager

  // previous answer to conflict prompt
  #answer = ''

  // exit code
  #exitCode = 0

  // dockerfile exists at the time of invocation
  #dockerfileExists = false

  // engine conflicts already reported during this run
  #nodeEngineWarning = false

  get variant() {
    return this.options.alpine ? 'alpine' : 'slim'
  }

  alpinize(packages) {
    packages = packages.map(name => ALPINE_MAPPINGS[name] || name)
    return [...new Set(packages)].sort()
  }

  get pkg_update() {
    return this.options.alpine ? 'apk update' : 'apt-get update -qq'
  }

  get pkg_install() {
    return this.options.alpine ? 'apk add' : 'apt-get install --no-install-recommends -y'
  }

  get pkg_cache() {
    let caches

    if (this.options.alpine) {
      caches = { cache: '/var/cache/apk' }
    } else {
      caches = {
        cache: '/var/cache/apt',
        lib: '/var/lib/apt'
      }
    }

    return Object.entries(caches).map(([name, path]) =>
      `--mount=type=cache,id=${name},target=${path} \\`
    ).join('\n    ')
  }

  get pkg_cleanup() {
    return this.options.alpine ? '/var/cache/apk/*' : '/var/lib/apt/lists /var/cache/apt/archives'
  }

  get astro() {
    return !!(this.#pj.dependencies?.astro || this.#pj.devDependencies?.astro)
  }

  // contents of astro.config.*, or an empty string
  get astroConfig() {
    if (!this.astro) return ''

    for (const ext of ['mjs', 'js', 'ts', 'mts', 'cjs', 'cts']) {
      const file = path.join(this._appdir, `astro.config.${ext}`)
      if (fs.existsSync(file)) return fs.readFileSync(file, 'utf-8')
    }

    return ''
  }

  // value of a top level string option in astro.config.*, eg. outDir or base
  astroOption(name) {
    const match = this.astroConfig.match(new RegExp(`\\b${name}\\s*:\\s*(["'\`])(.+?)\\1`))
    return match?.[2]
  }

  get astroAdapter() {
    return !!(this.#pj.dependencies?.['@astrojs/node'] || this.#pj.devDependencies?.['@astrojs/node'])
  }

  // middleware mode builds a handler for a custom server, which the start script runs
  get astroMiddleware() {
    return this.astroAdapter && /mode\s*:\s*(["'`])middleware\1/.test(this.astroConfig)
  }

  get astroSSR() {
    return this.astro && this.astroAdapter && !this.astroMiddleware
  }

  // the server imports astro, the adapter and their dependencies at runtime
  get astroSSRDevDependencies() {
    return this.astroSSR &&
      !!(this.#pj.devDependencies?.astro || this.#pj.devDependencies?.['@astrojs/node'])
  }

  get astroStatic() {
    return this.astro && !this.astroAdapter
  }

  get astroOutDir() {
    const outDir = this.astroOption('outDir')
    if (!outDir) return 'dist'
    return path.posix.normalize(outDir).replace(/\/$/, '')
  }

  // path prefix the site is served from, eg. /docs; empty for the root
  get astroBase() {
    if (!this.astroStatic) return ''
    const base = this.astroOption('base')
    if (!base) return ''
    return path.posix.join('/', base).replace(/\/$/, '')
  }

  // directory containing the built static site
  get staticDir() {
    return this.astroStatic ? this.astroOutDir : 'dist'
  }

  get svelte() {
    return !!(this.#pj.devDependencies?.['@sveltejs/kit'])
  }

  get vite() {
    return !!(this.#pj.scripts?.dev === 'vite') && !this.tanstackStart
  }

  // Does this application use remix.run?
  get remix() {
    return !!(this.#pj.dependencies?.remix ||
      this.#pj.dependencies?.['@remix-run/node'])
  }

  get hono() {
    return !!(this.#pj.dependencies?.hono ||
      this.#pj.dependencies?.['@hono/node-server'])
  }

  // Does this application use shopify?
  get shopify() {
    return fs.existsSync(path.join(this._appdir, 'shopify.app.toml'))
  }

  // Is this an EpicStack application?
  get epicStack() {
    return !!this.#pj['epic-stack']
  }

  // Does this application use prisma?
  get prisma() {
    return !!(this.#pj.dependencies?.['@prisma/client'] ||
      this.#pj.devDependencies?.prisma)
  }

  get prismaFile() {
    const schema = path.join(this._appdir, 'prisma/schema.prisma')
    if (!fs.existsSync(schema)) return null

    const schemaContent = fs.readFileSync(schema, 'utf-8')
    const urlMatch = schemaContent.match(/url\s*=\s*"(.*?)"/)
    if (!urlMatch) return null
    const dbUrl = urlMatch[1]
    if (dbUrl.startsWith('file:.')) return dbUrl.slice(5)
    if (dbUrl.startsWith('file:')) return new URL(dbUrl).pathname
  }

  get prismaEnv() {
    const schema = path.join(this._appdir, 'prisma/schema.prisma')
    if (!fs.existsSync(schema)) return null

    const schemaContent = fs.readFileSync(schema, 'utf-8')
    const urlMatch = schemaContent.match(/url\s*=\s*env\("(.*?)"\)/)
    if (urlMatch) return urlMatch[1]
  }

  get prismaSeed() {
    return this.prisma && this.#pj.prisma?.seed
  }

  get meteor() {
    return !!this.#pj.dependencies?.['meteor-node-stubs']
  }

  // Does this application use next.js?
  get nextjs() {
    return !!this.#pj.dependencies?.next
  }

  // Experimental nextjs generation?
  get nextjsGeneration() {
    if (!this.nextjs) return false
    // only `next build`, optionally with flags; anything more is a custom build
    if (!/^next build(\s+-[-\w=.]+)*$/.test(this.#pj.scripts?.build?.trim() ?? '')) return false
    // standalone images contain neither the next CLI nor the sources
    if (this.standaloneNextjs) return false
    const version = this.#pj.dependencies.next.match(/\d[.\d]*/)
    if (!version) return false
    const [major, minor = 0] = version[0].split('.').map(Number)
    if (major < 14 || (major === 14 && minor < 2)) return false
    return true
  }

  get standaloneNextjs() {
    if (!this.nextjs) return false

    for (const ext of ['mjs', 'js', 'cjs', 'ts', 'mts']) {
      const file = path.join(this._appdir, `next.config.${ext}`)
      if (!fs.existsSync(file)) continue
      const config = fs.readFileSync(file, 'utf-8')
      return /output\s*:\s*(["'`])standalone\1/.test(config)
    }

    return false
  }

  // Does this application use trpc?
  get trpc() {
    return !!this.#pj.dependencies?.['@trpc/server'] &&
      !!this.#pj.dependencies?.['@trpc/client']
  }

  // Does this application use nuxt.js?
  get nuxtjs() {
    return !!this.#pj.dependencies?.nuxt
  }

  // Does this application use TanStack Start?
  get tanstackStart() {
    return !!(this.#pj.dependencies?.['@tanstack/react-start'] ||
      this.#pj.dependencies?.['@tanstack/solid-start'])
  }

  // Does this application build with the nitro vite plugin?
  get nitro() {
    return !!(this.#pj.dependencies?.nitro || this.#pj.devDependencies?.nitro)
  }

  // Does this application use gatsby?
  get gatsby() {
    return !!this.#pj.dependencies?.gatsby
  }

  // Does this application use adonisjs?
  get adonisjs() {
    return !!this.#pj.dependencies?.['@adonisjs/core']
  }

  get adonisjsFileUpload() {
    if (!fs.existsSync(path.join(this._appdir, 'config/drive.ts'))) {
      return false
    }

    const driveConfig = fs.readFileSync(path.join(this._appdir, 'config/drive.ts'), 'utf8')
    return driveConfig.includes("Application.tmpPath('uploads')")
  }

  // Does this application use postgres?
  get postgres() {
    if (this.prisma) {
      try {
        const schema = fs.readFileSync(path.join(this._appdir, 'prisma/schema.prisma'), 'utf-8')
        if (/^\s*provider\s*=\s*"postgresql"/m.test(schema)) return true
      } catch {
      }
    }

    return this.adonisjs && !!this.#pj.dependencies?.pg
  }

  // Does this application use nest?
  get nestjs() {
    return !!this.#pj.dependencies?.['@nestjs/core']
  }

  // Does this application use sqlite3?
  get sqlite3() {
    if (this.prisma) {
      try {
        const schema = fs.readFileSync(path.join(this._appdir, 'prisma/schema.prisma'), 'utf-8')
        if (/^\s*provider\s*=\s*"sqlite"/m.test(schema)) return true
      } catch {
      }
    }

    return !!this.#pj.dependencies?.sqlite3 ||
      !!this.#pj.dependencies?.['better-sqlite3'] ||
      this.litefs
  }

  // Does this application use litefs?
  get litefs() {
    return this.options.litefs ||
      !!this.#pj.dependencies?.['litefs-js']
  }

  get litestream() {
    return this.options.litestream
  }

  // Does this application use puppeteer?
  get puppeteer() {
    return !!this.#pj.dependencies?.puppeteer ||
      !!this.#pj.dependencies?.['puppeteer-core']
  }

  // Packages needed for base stage
  get basePackages() {
    const packages = [...this.options.packages.base]

    if (this.options.alpine) {
      return this.alpinize(packages)
    } else {
      return packages.sort()
    }
  }

  // Packages needed for build stage
  get buildPackages() {
    const packages = ['pkg-config', 'build-essential', this.python]

    if (!this.bun) {
      packages.push('node-gyp')
    }

    if (this.meteor) {
      packages.push('python3-pip', 'g++', 'make', 'curl')
    }

    // https://docs.npmjs.com/cli/v10/configuring-npm/package-json#git-urls-as-dependencies
    if (Object.values(this.#pj.dependencies || {}).some(value => /^git(\+|:|hub:)|^\w+\//.test(value))) {
      packages.push('git')
    } else if (((this.build || this.dev || this.options.deferBuild) && Object.values(this.#pj.devDependencies || {}).some(value => /^git(\+|:|hub:)|^\w+\//.test(value)))) {
      packages.push('git')
    }

    if (this.prisma) packages.push('openssl')

    packages.push(...this.options.packages.build)

    if (this.options.alpine) {
      return this.alpinize(packages)
    } else {
      return packages.sort()
    }
  }

  // Does the build script require node?
  // This is just an approximation, but too many build scripts actually require node.
  get bunNode() {
    if (!this.bun) return false

    const build = this.#pj.scripts?.build

    if (build && fs.existsSync(path.join(this._appdir, `node_modules/.bin/${build.split(' ')[0]}`))) {
      const script = fs.readFileSync(path.join(this._appdir, `node_modules/.bin/${build.split(' ')[0]}`), 'utf-8')
      return /^#!.*node/.test(script)
    }

    return false
  }

  // packages needed for deploy stage
  get deployPackages() {
    const packages = [...this.options.packages.deploy]

    if (this.litefs) packages.push('ca-certificates', 'fuse3')
    if (this.litestream) packages.push('ca-certificates', 'wget')
    if (this.remix && this.sqlite3) packages.push('sqlite3')
    if (this.prisma) packages.push('openssl')
    if (this.options.nginxRoot) packages.push('nginx')
    if (this.#pj.dependencies?.['fluent-ffmpeg']) packages.push('ffmpeg')
    if (this.puppeteer) packages.push('chromium', 'chromium-sandbox')

    if (this.options.alpine) {
      return this.alpinize(packages)
    } else {
      return packages.sort()
    }
  }

  sortEnv(env) {
    if (Object.values(env).some(value => value.toString().includes('$'))) {
      return Object.entries(env)
        .map(([name, value]) => `${name}=${JSON.stringify(value)}`)
        .join('\nENV ')
    } else {
      return Object.entries(env).sort((a, b) => a[0].localeCompare(b[0]))
        .map(([name, value]) => `${name}=${JSON.stringify(value)}`)
        .join(' \\\n    ')
    }
  }

  get buildCache() {
    if (!this.options.cache) return ''

    let id = 'npm'
    let target = '/app/.npm'

    if (this.yarn) {
      id = 'yarn'
      if (this.yarnVersion.startsWith('1.')) {
        target = '/usr/local/share/.cache/yarn/'
      } else {
        target = '/app/.yarn/berry/cache'
      }
    } else if (this.pnpm) {
      id = 'pnpm'
      target = '/pnpm/store'
    } else if (this.bun) {
      id = 'bun'
      target = '/root/.bun'
    }

    return `--mount=type=cache,id=${id},target=${target} \\\n    `
  }

  get baseEnv() {
    const env = {
      NODE_ENV: 'production'
    }

    return { ...this.options.vars.base, ...env }
  }

  get buildEnv() {
    let env = {}

    if (this.options.cache && this.pnpm) {
      env = {
        PNPM_HOME: '/pnpm',
        PATH: '$PNPM_HOME:$PATH'
      }
    }

    return { ...this.options.vars.build, ...env }
  }

  get deployEnv() {
    const env = {}

    if (this.hono && !('PORT' in this.options.vars.deploy)) env.PORT = this.port

    if (this.sqlite3) {
      if (this.epicStack) {
        env.DATABASE_FILENAME = 'sqlite.db'
        env.LITEFS_DIR = '/litefs'
        env.DATABASE_PATH = '$LITEFS_DIR/$DATABASE_FILENAME'
        env.DATABASE_URL = 'file://$DATABASE_PATH'
        env.CACHE_DATABASE_FILENAME = 'cache.db'
        env.CACHE_DATABASE_PATH = '$LITEFS_DIR/$CACHE_DATABASE_FILENAME'
        env.PORT = this.port + 1
      } else if (!this.prismaFile) {
        env.DATABASE_URL = `file:///${this.litefs ? 'litefs' : 'data'}/sqlite.db`
        if (this.litefs) env.PORT = this.port + 1
      }
    }

    if (this.nuxtjs) {
      env.HOST = 0
    }

    if (this.adonisjs) {
      env.HOST = '0.0.0.0'
      env.PORT = '3000'
      env.CACHE_VIEWS = 'true'
      env.SESSION_DRIVER = 'cookie'
      env.DRIVE_DISK = 'local'
      if (this.postgres) env.DB_CONNECTION = 'pg'
    }

    if (this.puppeteer) env.PUPPETEER_EXECUTABLE_PATH = '/usr/bin/chromium'

    return { ...this.options.vars.deploy, ...env }
  }

  emitEnv(env) {
    if (Object.values(env).some(value => value.toString().includes('$'))) {
      return 'ENV ' + Object.entries(env)
        .map(([name, value]) => `${name}=${JSON.stringify(value)}`)
        .join('\nENV ')
    } else {
      return 'ENV ' + Object.entries(env).sort((a, b) => a[0].localeCompare(b[0]))
        .map(([name, value]) => `${name}=${JSON.stringify(value)}`)
        .join(' \\\n    ')
    }
  }

  emitArgs(args) {
    return 'ARG ' + Object.entries(args)
      .map(([name, value]) => `${name}=${JSON.stringify(value)}`)
      .join(' \\\n    ')
  }

  get mountSecrets() {
    if (this.options.secrets.length === 0) return ''

    const lines = []

    for (const secret of this.options.secrets) {
      lines.push(`--mount=type=secret,id=${secret}`)
    }

    for (const secret of this.options.secrets) {
      lines.push(`${secret}="$(cat /run/secrets/${secret})"`)
    }

    lines.push('')

    return lines.join(' \\\n    ')
  }

  // what node version should be used?
  get nodeVersion() {
    const running = process.version.match(/\d+\.\d+\.\d+/)?.[0]
    return this.nodeVersionFor(running)
  }

  nodeVersionFor(running, ranges = this.nodeEngineRanges.filter(range => semver.validRange(range)), allowRootFallback = true) {
    const minimumSupported = '22'
    const fallbackLts = '24'
    const satisfies = version => ranges.every(range => semver.satisfies(version, range))
    const warn = message => {
      if (this.#nodeEngineWarning) return
      this.#nodeEngineWarning = true
      console.warn(message)
    }
    const format = version => {
      if (version.minor === 0 && version.patch === 0 && satisfies(`${version.major}.999.999`)) {
        return version.major.toString()
      }
      return version.version
    }

    const supportedCandidates = [semver.coerce(fallbackLts)]
    const branchMinimums = []
    for (const range of ranges) {
      for (const comparators of new semver.Range(range).set) {
        const minimum = semver.minVersion(comparators.map(comparator => comparator.value).join(' '))
        if (minimum) branchMinimums.push(minimum)
        if (minimum && minimum.major <= parseInt(fallbackLts)) {
          supportedCandidates.push(semver.compare(minimum, semver.coerce(fallbackLts)) > 0
            ? minimum
            : semver.coerce(fallbackLts))
        }
      }
    }
    const supported = supportedCandidates.sort((a, b) => semver.compare(a, b)).find(satisfies)

    if (running && semver.gte(running, semver.coerce(minimumSupported)) && satisfies(running)) return running
    if (supported) return format(supported)
    if (satisfies(semver.coerce(minimumSupported))) return format(semver.coerce(minimumSupported))
    if (running && satisfies(running)) return running

    const compatible = branchMinimums.sort((a, b) => semver.rcompare(a, b))
      .find(version => version.major > 0 && satisfies(version))
    if (compatible) return format(compatible)

    const root = this.#pj.engines?.node
    if (allowRootFallback && ranges.length > 1 && ranges.includes(root)) {
      const dependencies = this.nodeDependencyEngineRanges.filter(range => semver.validRange(range))
      warn(`engines.node ${root} conflicts with dependency engines ${dependencies.join(', ')}; using the dependency engines or a supported fallback`)
      return this.nodeVersionFor(running, dependencies, false)
    }

    warn(`no Node version satisfies ${ranges.join(', ')}; using a supported fallback`)
    return running && semver.gte(running, semver.coerce(minimumSupported)) ? running : fallbackLts
  }

  get nodeEngineRanges() {
    const ranges = []
    if (this.#pj.engines?.node) ranges.push(this.#pj.engines.node)
    ranges.push(...this.nodeDependencyEngineRanges)
    return [...new Set(ranges)]
  }

  get nodeDependencyEngineRanges() {
    const ranges = []

    try {
      const lock = JSON.parse(fs.readFileSync(path.join(this._appdir, 'package-lock.json'), 'utf-8'))
      const direct = {
        ...this.#pj.dependencies,
        ...this.#pj.devDependencies
      }

      for (const name of Object.keys(direct)) {
        const range = lock.packages?.[`node_modules/${name}`]?.engines?.node
        if (range) ranges.push(range)
      }
    } catch {
    }

    return [...new Set(ranges)]
  }

  // what bun version should be used?
  get bunVersion() {
    if (this.#packager !== 'bun') return

    const pinned = this.#pj.packageManager?.match(/^bun@(\d+\.\d+\.\d+)(?:\+[^ ]+)?$/)?.[1]
    if (pinned) return pinned

    try {
      const version = execSync('bun --version', { encoding: 'utf8' })
        .match(/\d+\.\d+\.\d+/)?.[0]
      if (version) return version
    } catch {
    }

    return '1'
  }

  // classic version of yarn (installed by default)
  yarnClassic = '1.22.21'

  // What yarn version should be used?
  get yarnVersion() {
    const version = this.#pj.packageManager?.match(/(\d+\.\d+\.\d+)/)?.[0] // Should return something like "1.22.10"

    if (version !== undefined) {
      return version
    } else {
      try {
        return execSync('yarn --version', { encoding: 'utf8' })
          .match(/\d+\.\d+\.\d+/)?.[0] || this.yarnClassic
      } catch {
        return this.yarnClassic
      }
    }
  }

  // What pnpm version should be used?
  get pnpmVersion() {
    try {
      return execSync('pnpm --version', { encoding: 'utf8' })
        .match(/\d+\.\d+\.\d+/)?.[0] || 'latest'
    } catch {
      return 'latest'
    }
  }

  // Use gcr.io distroless base image?
  get distroless() {
    if (!this.options.distroless) return false

    if (this.entrypoint) return false

    const version = parseInt(this.nodeVersion)
    return (version >= 16)
  }

  // List of package files needed to install
  get packageFiles() {
    const result = ['package.json']

    const files = [
      'package-lock.json', '.npmrc',
      'pnpm-lock.yaml',
      'yarn.lock', '.yarnrc', '.yarnrc.yml',
      'bun.lockb', 'bun.lock'
    ]

    for (const file of files) {
      if (fs.existsSync(path.join(this._appdir, file))) {
        result.push(file)
      }
    }

    return result.sort()
  }

  // Which packager should be used?
  get packager() {
    if (this.#packager !== undefined) return this.#packager

    const packageFiles = this.packageFiles

    if (packageFiles.includes('bun.lockb') || packageFiles.includes('bun.lock')) {
      this.#packager = 'bun'
    } else if (packageFiles.includes('pnpm-lock.yaml')) {
      this.#packager = 'pnpm'
    } else if (packageFiles.includes('yarn.lock')) {
      this.#packager = 'yarn'
    } else if (typeof Bun !== 'undefined') {
      this.#packager = 'bun'
    } else if (packageFiles.includes('package-lock.json')) {
      this.#packager = 'npm'
    } else {
      this.#packager = 'npm'
    }

    return this.#packager
  }

  // install modules needed to run
  installModules() {
    const modules = []

    if (this.options.nginxRoot && !this.#pj.dependencies?.foreman) {
      modules.push('foreman')
    }

    if (this.svelte && !this.#pj.dependencies?.['@sveltejs/adapter-node']) {
      modules.push('@sveltejs/adapter-node')
    }

    if (this.litestream && !this.#pj.dependencies?.['@flydotio/litestream']) {
      modules.push('@flydotio/litestream')
    }

    if (modules.length === 0 || process.env.NODE_ENV === 'test') return
    const add = this.packager === 'npm' ? 'install' : 'add'
    for (const module of modules) {
      execSync(`${this.packager} ${add} ${module}`, { stdio: 'inherit' })
    }
  }

  // install all dependencies in package.json
  get packagerInstall() {
    let install = `${this.packager} install`

    const packageFiles = this.packageFiles

    // clean install
    if (this.packager === 'npm' && packageFiles.includes('package-lock.json')) {
      install = 'npm ci'
    } else if (packageFiles.includes('yarn.lock')) {
      if (this.yarnVersion.startsWith('1.')) {
        install += ' --frozen-lockfile'
      } else if (this.yarnVersion.startsWith('2.')) {
        install += ' --immutable --immutable-cache --check-cache'
      } else {
        // yarn 3+
        install += ' --immutable'
      }
    } else if (packageFiles.includes('pnpm-lock.yaml')) {
      install += ' --frozen-lockfile'
    }

    // optionally include dev dependencies if a build is defined
    if (this.build || this.dev || this.options.deferBuild) {
      if (this.devDependencies) {
        if (this.yarn) {
          install += ' --production=false'
        } else if (this.pnpm) {
          install += ' --prod=false'
        } else if (!this.bunVersion) {
          install += ' --include=dev'
        }
      }
    } else {
      if (this.bunVersion) {
        install += ' --ci'
      }
    }

    // optionally include legacy peer dependencies
    if (this.options.legacyPeerDeps) {
      if (this.npm) {
        install += ' --legacy-peer-deps'
      } else if (this.yarn && !this.yarnVersion.startsWith('1.')) {
        install += ' --legacy-peer-deps'
      }
    }

    // optionally include scripts
    if (this.options.ignoreScripts) {
      install += ' --ignore-scripts'
    }

    return install
  }

  // Prune development dependencies
  get packagerPrune() {
    let prune

    if (this.yarn) {
      prune = 'yarn install --production=true'

      if (this.options.legacyPeerDeps && !this.yarnVersion.startsWith('1.')) {
        prune += ' --legacy-peer-deps'
      }
    } else if (this.pnpm) {
      prune = 'pnpm prune --prod'
    } else if (this.bunVersion) {
      prune = 'rm -rf node_modules && \\\n    bun install --ci'
    } else {
      prune = 'npm prune --omit=dev'

      if (this.options.legacyPeerDeps) prune += ' --legacy-peer-deps'
    }

    return prune
  }

  // Is the packager yarn?
  get yarn() {
    return this.packager === 'yarn'
  }

  // Is the packager npm?
  get npm() {
    return this.packager === 'npm'
  }

  // Is the packager pnpm?
  get pnpm() {
    return this.packager === 'pnpm'
  }

  // Is the packager bun?
  get bun() {
    return this.options.bun || this.packager === 'bun'
  }

  // How to install python (switched from buster to bullseye)
  get python() {
    return parseInt(this.nodeVersion.split('.')[0]) > 16 ? 'python-is-python3' : 'python'
  }

  // Are there any development dependencies?
  get devDependencies() {
    return !!this.#pj.devDependencies
  }

  // Include devDependencies?
  get dev() {
    if (!this.devDependencies) return false

    // frameworks that include migration dependencies in devDependencies
    if (this.nestjs) return true
    if (this.adonisjs) return true

    return this.options.dev
  }

  // Is there a build script?
  get build() {
    if (this.options.build) return this.options.build
    if (this.#pj.scripts?.build) {
      if (this.nextjsGeneration) {
        return `${this.npx} next build --experimental-build-mode compile`
      } else if (this.packager === 'bun' && this.bunNode) {
        return 'bun --bun run build'
      } else {
        return `${this.packager} run build`
      }
    }
  }

  // Descriptive form of detected runtime
  get runtime() {
    let runtime = 'Node.js'

    if (this.astro) runtime = 'Astro'
    if (this.vite) runtime = 'Vite'
    if (this.bunVersion) runtime = 'Bun'
    if (this.remix) runtime = 'Remix'
    if (this.meteor) runtime = 'Meteor'
    if (this.nextjs) runtime = 'Next.js'
    if (this.nuxtjs) runtime = 'Nuxt'
    if (this.tanstackStart) runtime = 'TanStack'
    if (this.nestjs) runtime = 'NestJS'
    if (this.gatsby) runtime = 'Gatsby'
    if (this.svelte) runtime = 'SvelteKit'
    if (this.adonisjs) runtime = 'AdonisJS'

    if (this.prisma) runtime += '/Prisma'

    return runtime
  }

  get user() {
    return this.runtime.split('/')[0].replaceAll('.', '').toLowerCase()
  }

  get foreman() {
    if (this.options.nginxRoot) return true
  }

  get npx() {
    return this.bun ? 'bunx' : 'npx'
  }

  // Is filename an existing script file in the app directory?
  bunScript(filename) {
    if (!BUN_SCRIPT_EXTENSIONS.includes(path.posix.extname(filename))) return false
    return !!fs.statSync(path.join(this._appdir, filename), { throwIfNoEntry: false })?.isFile()
  }

  // The TypeScript source of a missing foo.js, if there is one
  bunSource(entry) {
    if (fs.existsSync(path.join(this._appdir, entry))) return entry
    const extension = path.posix.extname(entry)
    const base = extension ? entry.slice(0, -extension.length) : entry
    const sources = extension === '.cjs' ? ['.cts'] : ['.ts', '.tsx', '.mts']
    return sources.map(ext => base + ext).find(file => this.bunScript(file)) || entry
  }

  // Could a script produce a declared entry point that doesn't exist yet?
  get bunBuildsEntry() {
    const { build, prepare, postinstall } = this.#pj.scripts || {}
    return !!(build || prepare || postinstall)
  }

  // A declared foo.js may be missing because only foo.ts exists.  Bun 1.2+
  // runs foo.ts in that case, older versions fail, so point at the source,
  // unless foo.js could be build output.
  bunEntry(entry) {
    return this.bunBuildsEntry ? entry : this.bunSource(entry)
  }

  // The directory and file run by the last `bun` command in the dev script,
  // e.g. src/server.ts in "bun run codegen.ts && bun --watch src/server.ts",
  // or apps/api and src/index.ts in "cd apps/api && bun --watch src/index.ts"
  get bunDevEntry() {
    const devScript = this.#pj.scripts?.dev
    if (!devScript) return null

    let entry = null
    let command // the current command, null once its file is found
    let skip = false // the next token is a flag value or redirect target
    let dir = '.' // null when the directory can't be followed
    let listDir = dir // directory at the start of the current command list
    const dirs = [] // directories outside of (subshells)

    for (const token of ShellQuote.parse(devScript)) {
      if (typeof token !== 'string') {
        if (token.comment !== undefined) continue
        if (token.op === 'glob') {
          if (command === 'bun') command = null
          continue
        }
        if (/^\d*[<>]/.test(token.op)) {
          skip = true
          continue
        }

        // a bare cd changes to $HOME
        if (command === 'cd') dir = null

        if (token.op === '(') {
          dirs.push(dir)
        } else if (token.op === ')') {
          dir = dirs.length ? dirs.pop() : null
        } else if (token.op === '&' || token.op === '|') {
          // background lists and pipelines run in subshells
          dir = listDir
        }

        if (token.op === ';' || token.op === '&') listDir = dir
        command = undefined
        skip = false
      } else if (skip) {
        skip = false
      } else if (command === undefined) {
        if (!/^\w+=/.test(token)) command = token
      } else if (command === 'cd') {
        // only follow relative directories that stay within the app
        const target = dir === null || path.posix.isAbsolute(token) || /^[~-]/.test(token)
          ? null
          : path.posix.normalize(path.posix.join(dir, token)).replace(/\/+$/, '') || '.'
        dir = target === null || target === '..' || target.startsWith('../') ? null : target
        command = null
      } else if (command === 'bun') {
        if (token.startsWith('-')) {
          skip = BUN_VALUE_FLAGS.includes(token)
        } else if (token !== 'run') {
          // the first file is the entry; anything after it is its argv
          const file = dir === null ? null : this.bunSource(path.posix.join(dir, token))
          if (file && this.bunScript(file)) entry = { dir, file: path.posix.relative(dir, file) }
          command = null
        }
      }
    }

    return entry
  }

  // Bun apps without a start script, main, or module with type: module.
  // An existing index.ts is what has always been used here, so it wins;
  // otherwise look for the entry (e.g. src/index.ts in the Elysia template).
  get bunStartCommand() {
    if (this.bunScript('index.ts')) return ['bun', 'index.ts']

    // a declared module that doesn't exist yet is likely build output
    const module = this.#pj.module && this.bunEntry(this.#pj.module)
    if (module && (this.bunScript(module) || this.bunBuildsEntry)) return ['bun', module]

    // a dev script that changes directory names the app explicitly
    const dev = this.bunDevEntry
    if (dev && dev.dir !== '.') return ['bun', '--cwd', dev.dir, dev.file]
    if (this.bunScript('src/index.ts')) return ['bun', 'src/index.ts']

    return ['bun', dev?.file || module || 'index.ts']
  }

  // command to start the web server
  get startCommand() {
    if (this.options.cmd) return this.options.cmd

    if (this.foreman) {
      return [this.npx, 'foreman', 'start', '--procfile', 'Procfile.prod']
    } else if (this.standaloneNextjs) {
      return ['node', 'server.js']
    } else if (this.remix && this.#pj.scripts?.start === 'remix-serve build') {
      return [this.npx, 'remix-serve', './build/index.js']
    }

    if (this.options.distroless) {
      const start = this.#pj.scripts.start
      const parsed = ShellQuote.parse(start)
      return parsed
    }

    if (this.adonisjs) {
      return ['node', '/app/build/server.js']
    } else if (this.nuxtjs) {
      return ['node', '.output/server/index.mjs']
    } else if (this.tanstackStart && this.nitro) {
      return [this.bun ? 'bun' : 'node', '.output/server/index.mjs']
    } else if (this.tanstackStart) {
      // srvx is a dependency of TanStack Start itself
      return [this.npx, 'srvx', '--prod', '-s', '../client', 'dist/server/server.js']
    } else if (this.meteor) {
      return ['node', 'main.js']
    } else if (this.gatsby) {
      return [this.npx, 'gatsby', 'serve', '-H', '0.0.0.0']
    } else if ((this.vite || this.astroStatic) && this.options.caddy) {
      return ['caddy', 'run', '--config', '/etc/caddy/Caddyfile', '--adapter', 'caddyfile']
    } else if (this.vite || this.astroStatic) {
      return ['/usr/sbin/nginx', '-g', 'daemon off;']
    } else if (this.astroSSR) {
      return ['node', `./${this.astroOutDir}/server/entry.mjs`]
    } else if (this.runtime === 'Node.js' && this.#pj.scripts?.start?.includes('fastify')) {
      let start = this.#pj.scripts.start
      if (!start.includes('-a') && !start.includes('--address')) {
        start = start.replace('start', 'start --address 0.0.0.0')
      }

      start = start.split(' ')
      start.unshift(this.npx)
      return start
    } else if (this.#pj.scripts?.start) {
      return [this.packager, 'run', 'start']
    } else if (this.#pj.type === 'module' && this.#pj.module) {
      return this.packager === 'bun' ? ['bun', this.bunEntry(this.#pj.module)] : ['node', this.#pj.module]
    } else if (this.#pj.main) {
      return this.packager === 'bun' ? ['bun', this.bunEntry(this.#pj.main)] : ['node', this.#pj.main]
    } else if (this.svelte) {
      return [this.bun ? 'bun' : 'node', './build/index.js']
    } else if (this.packager === 'bun') {
      return this.bunStartCommand
    } else {
      return ['node', 'index.js']
    }
  }

  // Entrypoint script
  get entrypoint() {
    if (this.options.entrypoint) return JSON.stringify(this.options.entrypoint)

    if (!((this.prisma && this.sqlite3) ||
      (this.options.swap && !this.flySetup()) ||
      this.nextjsGeneration ||
      this.adonisjs)) return null

    const entrypoint = [`/app/${this.configDir}docker-entrypoint.js`]
    if (this.litefs) entrypoint.unshift('litefs', 'mount', '--')

    return JSON.stringify(entrypoint, null, 1).replace(/\n\s*/g, ' ')
  }

  // determine if the entrypoint needs to be adjusted to run on Linux
  // generally only needed when developing on windows
  get entrypointFixups() {
    const fixups = []

    const entrypoint = path.join(this._appdir, 'docker-entrypoint.js')

    const stat = fs.statSync(entrypoint, { throwIfNoEntry: false })
    if (!stat) return fixups

    if (this.options.windows || !(stat.mode & fs.constants.S_IXUSR)) {
      fixups.push('chmod +x ./docker-entrypoint.js')
    }

    if (this.options.windows || fs.readFileSync(entrypoint, 'utf-8').includes('\r')) {
      fixups.push('sed -i "s/\\r$//g" ./docker-entrypoint.js')
    }

    return fixups
  }

  // Tabs vs spaces
  get usingTabs() {
    // disable for now as remix isn't using this generator and it conflicts with eslint
    return false // this.remix
  }

  // ESM vs CJS
  get typeModule() {
    return this.#pj.type === 'module'
  }

  // Port to be used
  get port() {
    if (this.options.port) return this.options.port

    let port = 3000

    if (this.gatsby) port = 8080
    if (this.runtime === 'Vite' || this.astroStatic) port = 80
    if (this.astroSSR) port = 4321

    return port
  }

  get configDir() {
    if (this.remix && fs.existsSync('./other')) {
      return 'other/'
    } else {
      return ''
    }
  }

  // render each template and write to the destination dir
  async run(appdir, options = {}) {
    this.options = options
    this._appdir = appdir
    this.#pj = JSON.parse(fs.readFileSync(path.join(appdir, 'package.json'), 'utf-8'))
    this.#nodeEngineWarning = false
    this.#dockerfileExists = fs.existsSync(path.join(appdir, 'Dockerfile'))

    // backwards compatibility with previous definition of --build=defer
    if (options.build === 'defer') {
      options.deferBuild = true
      options.build = ''
    }

    // install modules needed to run
    this.installModules()

    if (options.force) this.#answer = 'a'

    // read instructions
    for (const stage of ['base', 'build', 'deploy']) {
      if (options.instructions?.[stage]) {
        try {
          options.instructions[stage] = fs.readFileSync(
            path.join(this._appdir, options.instructions[stage]),
            'utf-8'
          ).trimEnd()
        } catch (error) {
          console.error(error)
          options.instructions[stage] = ''
        }
      }
    }

    // select and render templates
    const templates = {
      'Dockerfile.ejs': 'Dockerfile'
    }

    if (this.entrypoint) {
      if (!this.#dockerfileExists || this.options.force) {
        templates['docker-entrypoint.ejs'] = `${this.configDir}docker-entrypoint.js`
      } else if (this.setupScriptType === 'dbsetup') {
        templates['docker-entrypoint.ejs'] = `${this.configDir}dbsetup.js`
      }
    }

    if (this.litefs) {
      templates['litefs.yml.ejs'] = `${this.configDir}litefs.yml`
    }

    if (this.litestream && this.prismaFile) {
      templates['litestream.yml.ejs'] = `${this.configDir}litestream.yml`
      this.path = path
    }

    if (this.options.nginxRoot) {
      this.options.nginxRoot = path.join('/app', this.options.nginxRoot)
    }

    for (const [template, filename] of Object.entries(templates)) {
      await this.#writeTemplateFile(template, filename)

      if (template === 'docker-entrypoint.ejs') fs.chmodSync(path.join(this._appdir, filename), 0o755)
    }

    // ensure that there is a dockerignore file
    if (!fs.existsSync(path.join(appdir, '.dockerignore'))) {
      const files = this.packageFiles

      try {
        const dockerignore = fs.readFileSync(path.join(appdir, '.gitignore'), 'utf-8').split('\n').map(line => {
          if (line.startsWith('#')) return line
          if (line.trim() === '') return line
          if (fs.globSync(line).some(file => files.includes(file))) return '# ' + line
          if (this.prisma && line.startsWith('prisma/migrations')) return '# ' + line
          return line
        }).join('\n')

        fs.writeFileSync(path.join(appdir, '.dockerignore'), dockerignore)

        if (this.prismaFile) {
          if (!dockerignore.includes(this.prismaFile)) {
            fs.appendFileSync('.dockerignore', `\n\n# sqlite3 database\n${path.join(this.prismaFile)}\n${path.join('prisma', this.prismaFile)}\n`)
          }
        }
      } catch {
        await this.#writeTemplateFile('.dockerignore.ejs', '.dockerignore')
      }
    }

    // ensure the correct svelte adapter is selected
    if (this.svelte && fs.existsSync(path.join(appdir, 'svelte.config.js'))) {
      let config = fs.readFileSync(path.join(appdir, 'svelte.config.js'), 'utf-8')
      if (config.includes('@sveltejs/adapter-') && !config.includes('@sveltejs/adapter-node')) {
        config = config.replace(/@sveltejs\/adapter-[-\w]+/, '@sveltejs/adapter-node')
        fs.writeFileSync(path.join(appdir, 'svelte.config.js'), config)
      }
    }

    // run mixin runners
    for (const runner of GDF.runners) {
      await runner.apply(this)
    }

    if (this.#exitCode) process.exit(this.#exitCode)
  }

  get setupScriptType() {
    return (this.options.skip && this.#dockerfileExists) ? 'dbsetup' : 'docker'
  }

  setExit(code) {
    this.#exitCode = code
  }

  // write template file, prompting when there is a conflict
  async #writeTemplateFile(template, name) {
    const proposed = await ejs.renderFile(path.join(GDF.templates, template), this)
    const dest = path.join(this._appdir, name)

    if (fs.existsSync(dest)) {
      const current = fs.readFileSync(dest, 'utf-8')

      if (current === proposed) {
        console.log(`${chalk.bold.blue('identical'.padStart(11))}  ${name}`)
        return dest
      } else if (this.options.skip) {
        console.log(`${chalk.bold.yellow('skip'.padStart(11))}  ${name}`)
        return current
      }

      let prompt
      let question

      try {
        if (this.#answer !== 'a') {
          console.log(`${chalk.bold.red('conflict'.padStart(11))}  ${name}`)

          if (typeof Bun === 'undefined') {
            prompt = readline.createInterface({
              input: process.stdin,
              output: process.stdout
            })

            // support node 16 which doesn't have a promisfied readline interface
            question = query => {
              return new Promise(resolve => {
                prompt.question(query, resolve)
              })
            }
          } else {
            question = query => global.prompt(query) || ''
          }
        }

        while (true) {
          if (question) {
            this.#answer = await question(`Overwrite ${dest}? (enter "h" for help) [Ynaqdh] `)
          }

          switch (this.#answer.toLocaleLowerCase()) {
            case '':
            case 'y':
            case 'a':
              console.log(`${chalk.bold.yellow('force'.padStart(11, ' '))}  ${name}`)
              fs.writeFileSync(dest, proposed)
              return dest

            case 'n':
              console.log(`${chalk.bold.yellow('skip'.padStart(11, ' '))}  ${name}`)
              return dest

            case 'q':
              process.exit(0)
              break

            case 'd':
              console.log(Diff.createPatch(name, current, proposed, 'current', 'proposed').trimEnd() + '\n')
              break

            default:
              console.log('        Y - yes, overwrite')
              console.log('        n - no, do not overwrite')
              console.log('        a - all, overwrite this and all others')
              console.log('        q - quit, abort')
              console.log('        d - diff, show the differences between the old and the new')
              console.log('        h - help, show this help')
          }
        }
      } finally {
        if (prompt && typeof Bun === 'undefined') prompt.close()
      }
    } else {
      console.log(`${chalk.bold.green('create'.padStart(11, ' '))}  ${name}`)
      fs.writeFileSync(dest, proposed)
    }

    return dest
  }
}
