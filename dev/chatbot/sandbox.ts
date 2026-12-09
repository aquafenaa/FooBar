import { spawn } from 'node:child_process';

// name of the docker container the model's commands run in (see docker-compose.yml). unset means no sandbox, e.g. when developing locally
const { SANDBOX_CONTAINER } = process.env;

const MAX_OUTPUT_LENGTH = 4000; // characters of stdout and stderr each, kept from the end, since errors and results are usually last. a call can ask for more with maxOutput
const MAX_NOTES_LENGTH = 4000; // characters of NOTES.md put in the prompt each reply
const DEFAULT_TIMEOUT = 30; // seconds
const MAX_TIMEOUT = 120;

type SandboxResult = { exit_code: number, stdout: string, stderr: string, timed_out: boolean, truncated: boolean };

function isSandboxEnabled(): boolean {
  return !!SANDBOX_CONTAINER;
}

/**
 * Runs a bash command in the sandbox's /workspace, optionally piping `stdin` into it, with `env` as variables.
 * One workspace, shared by every attached server, like the main memories.
 * Arguments go straight to docker, never through a host shell, so the command is only ever interpreted by bash inside the container
 */
function sandboxExec(command: string, options: { stdin?: string, env?: Record<string, string>, timeout?: number, maxOutput?: number } = {}): Promise<SandboxResult> {
  const timeout = Math.min(Math.max(options.timeout ?? DEFAULT_TIMEOUT, 1), MAX_TIMEOUT);
  const maxOutput = options.maxOutput ?? MAX_OUTPUT_LENGTH;

  return new Promise((resolve, reject) => {
    // timeout runs inside the container, since killing `docker exec` here wouldn't stop the command there. -k kills it if it ignores SIGTERM
    const child = spawn('docker', [
      'exec', '-i', ...Object.entries(options.env ?? {}).flatMap(([key, value]) => ['-e', `${key}=${value}`]), SANDBOX_CONTAINER!,
      'timeout', '-k', '5', String(timeout),
      'bash', '-c', command,
    ]);

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout = (stdout + chunk).slice(-maxOutput * 2); }); // keep memory bounded on huge output
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-maxOutput * 2); });

    // in case docker itself hangs. well past the in-container timeout, so that one normally fires first
    const killTimer = setTimeout(() => child.kill('SIGKILL'), (timeout + 15) * 1000);

    child.on('error', (error) => { clearTimeout(killTimer); reject(error); }); // e.g. docker isn't installed
    child.on('close', (code) => {
      clearTimeout(killTimer);
      const exitCode = code ?? 137;
      resolve({
        exit_code: exitCode,
        stdout: stdout.slice(-maxOutput),
        stderr: stderr.slice(-maxOutput),
        timed_out: exitCode === 124 || exitCode === 137, // what timeout exits with after SIGTERM and SIGKILL
        truncated: stdout.length > maxOutput || stderr.length > maxOutput,
      });
    });

    child.stdin.end(options.stdin ?? '');
  });
}

class FileTooLargeError extends Error {}

/**
 * A file in the sandbox, as raw bytes, for sending it somewhere. Read straight from docker's stdout as a Buffer,
 * rather than through sandboxExec, whose output is text. Throws FileTooLargeError past maxBytes, or an Error if it can't be read
 */
function sandboxReadFile(path: string, maxBytes: number, timeout = 60): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    // one byte over the limit is read, so a file that's too big can be told apart from one that's exactly the limit.
    // the path goes in as a variable, so it's never parsed as bash
    const child = spawn('docker', [
      'exec', '-e', `FILE=${path}`, '-e', `MAX=${maxBytes + 1}`, SANDBOX_CONTAINER!,
      'timeout', '-k', '5', String(timeout),
      'bash', '-c', 'if [ -d "$FILE" ]; then echo "$FILE is a folder" >&2; exit 1; fi; head -c "$MAX" -- "$FILE"',
    ]);

    const chunks: Buffer[] = [];
    let length = 0;
    let stderr = '';
    let tooLarge = false;
    child.stdout.on('data', (chunk: Buffer) => {
      length += chunk.length;
      if (length > maxBytes) {
        tooLarge = true;
        child.kill('SIGKILL');
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-1000); });

    const killTimer = setTimeout(() => child.kill('SIGKILL'), (timeout + 15) * 1000);
    child.on('error', (error) => { clearTimeout(killTimer); reject(error); });
    child.on('close', (code) => {
      clearTimeout(killTimer);
      if (tooLarge) reject(new FileTooLargeError(`${path} is too large`));
      else if (code !== 0) reject(new Error(stderr.trim().replace(/^head: /, '') || `reading ${path} failed with code ${code}`));
      else resolve(Buffer.concat(chunks));
    });
  });
}

// NOTES.md, which the model keeps so it can pick up where it left off. empty if there's no sandbox or no notes yet
async function readNotes(): Promise<string> {
  if (!isSandboxEnabled()) return '';

  try {
    const result = await sandboxExec('cat NOTES.md 2>/dev/null', { timeout: 5 });
    if (result.exit_code !== 0) return '';
    return result.stdout.length > MAX_NOTES_LENGTH ? `${result.stdout.substring(0, MAX_NOTES_LENGTH)}\n[cut off]` : result.stdout;
  } catch (error) {
    console.error(error);
    return '';
  }
}

export { FileTooLargeError, isSandboxEnabled, sandboxExec, sandboxReadFile, readNotes, MAX_TIMEOUT };
