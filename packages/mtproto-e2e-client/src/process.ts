import { execFile } from 'node:child_process'

export interface ProcessResult {
  code: number
  stdout: string
  stderr: string
}

export type ProcessExecutor = (
  command: string,
  args: readonly string[],
  options?: { input?: string, timeoutMs?: number },
) => Promise<ProcessResult>

export const executeProcess: ProcessExecutor = (command, args, options = {}) => new Promise((resolve, reject) => {
  const child = execFile(command, [...args], {
    windowsHide: true, encoding: 'utf8', timeout: options.timeoutMs,
  }, (error, stdout, stderr) => {
    if (!error) return resolve({ code: 0, stdout, stderr })
    if (error.killed && options.timeoutMs) return reject(new Error(`${command} timed out after ${options.timeoutMs}ms`))
    if (typeof error.code === 'number') return resolve({ code: error.code, stdout, stderr })
    reject(error)
  })
  child.stdin?.end(options.input)
})

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}
