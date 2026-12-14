import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BenchmarkInputError, runCorpusBenchmark } from './reverse-benchmark-corpus.ts'
import { compareEpisodes, readEpisodeJsonFile } from './reverse-benchmark-episodes.ts'

export interface BenchmarkCliArgs {
  readonly out: string
  readonly baseline?: string
  readonly candidate?: string
}

function argumentValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index + 1]
  if (value === undefined || value.length === 0 || value.startsWith('--')) {
    throw new BenchmarkInputError(flag + ' requires a path', 'INVALID_ARGUMENTS')
  }
  return value
}

export function parseBenchmarkCliArgs(argv: readonly string[]): BenchmarkCliArgs {
  let out: string | undefined
  let baseline: string | undefined
  let candidate: string | undefined
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]!
    if (flag === '--out') {
      if (out !== undefined) throw new BenchmarkInputError('--out may be supplied only once', 'INVALID_ARGUMENTS')
      out = argumentValue(argv, index, flag)
      index += 1
      continue
    }
    if (flag === '--baseline') {
      if (baseline !== undefined) throw new BenchmarkInputError('--baseline may be supplied only once', 'INVALID_ARGUMENTS')
      baseline = argumentValue(argv, index, flag)
      index += 1
      continue
    }
    if (flag === '--candidate') {
      if (candidate !== undefined) throw new BenchmarkInputError('--candidate may be supplied only once', 'INVALID_ARGUMENTS')
      candidate = argumentValue(argv, index, flag)
      index += 1
      continue
    }
    throw new BenchmarkInputError('unknown argument: ' + flag, 'INVALID_ARGUMENTS')
  }
  if (out === undefined) throw new BenchmarkInputError('--out <file.json> is required', 'INVALID_ARGUMENTS')
  if ((baseline === undefined) !== (candidate === undefined)) {
    throw new BenchmarkInputError('--baseline and --candidate must be supplied together', 'INVALID_ARGUMENTS')
  }
  return { out, ...(baseline === undefined ? {} : { baseline, candidate }) }
}

function pathIdentity(filePath: string): string {
  const absolute = resolve(filePath)
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute
}

function assertDistinctPaths(args: BenchmarkCliArgs): void {
  const out = pathIdentity(args.out)
  if (args.baseline !== undefined && out === pathIdentity(args.baseline)) {
    throw new BenchmarkInputError('--out must not overwrite --baseline', 'INVALID_ARGUMENTS')
  }
  if (args.candidate !== undefined && out === pathIdentity(args.candidate)) {
    throw new BenchmarkInputError('--out must not overwrite --candidate', 'INVALID_ARGUMENTS')
  }
}

export async function writeBenchmarkReport(outPath: string, report: unknown): Promise<string> {
  const target = resolve(outPath)
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, JSON.stringify(report, null, 2) + '\n', 'utf8')
  return target
}

export async function executeBenchmarkCli(argv: readonly string[]) {
  const args = parseBenchmarkCliArgs(argv)
  assertDistinctPaths(args)
  let report: unknown
  let mode: string
  if (args.baseline !== undefined && args.candidate !== undefined) {
    const baseline = await readEpisodeJsonFile(args.baseline)
    const candidate = await readEpisodeJsonFile(args.candidate)
    report = compareEpisodes(baseline, candidate)
    mode = 'external-episodes'
  } else {
    report = runCorpusBenchmark()
    mode = 'corpus'
  }
  const target = await writeBenchmarkReport(args.out, report)
  return { mode, target, report }
}

function isEntrypoint(): boolean {
  const invoked = process.argv[1]
  return invoked !== undefined && resolve(invoked) === fileURLToPath(import.meta.url)
}

async function main(): Promise<void> {
  const result = await executeBenchmarkCli(process.argv.slice(2))
  console.log('[reverse-benchmark] mode=' + result.mode + ' report=' + result.target)
}

if (isEntrypoint()) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    console.error('[reverse-benchmark] ' + message)
    process.exitCode = 1
  })
}
