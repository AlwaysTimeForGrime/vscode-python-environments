import * as path from 'path';

/**
 * Strips `//` line comments, `/* ... *\/` block comments, and trailing commas
 * before `}` or `]` from JSONC text while preserving string literals.
 */
export function stripJsonc(raw: string): string {
    const out: string[] = [];
    let i = 0;
    let inString = false;
    let escaped = false;

    while (i < raw.length) {
        const ch = raw[i];
        const next = raw[i + 1];

        if (inString) {
            out.push(ch);
            if (escaped) {
                escaped = false;
            } else if (ch === '\\') {
                escaped = true;
            } else if (ch === '"') {
                inString = false;
            }
            i += 1;
            continue;
        }

        if (ch === '"') {
            inString = true;
            out.push(ch);
            i += 1;
            continue;
        }

        if (ch === '/' && next === '/') {
            i += 2;
            while (i < raw.length && raw[i] !== '\n' && raw[i] !== '\r') {
                i += 1;
            }
            continue;
        }

        if (ch === '/' && next === '*') {
            i += 2;
            let closed = false;
            while (i < raw.length) {
                if (raw[i] === '*' && raw[i + 1] === '/') {
                    i += 2;
                    closed = true;
                    break;
                }
                i += 1;
            }
            if (!closed) {
                throw new SyntaxError('Unterminated block comment in workspace file');
            }
            continue;
        }

        out.push(ch);
        i += 1;
    }

    // Remove trailing commas outside string literals (e.g. `{"a": 1,}` or `[1,]`).
    const withoutComments = out.join('');
    const result: string[] = [];
    inString = false;
    escaped = false;

    for (let j = 0; j < withoutComments.length; j += 1) {
        const ch = withoutComments[j];
        if (inString) {
            result.push(ch);
            if (escaped) {
                escaped = false;
            } else if (ch === '\\') {
                escaped = true;
            } else if (ch === '"') {
                inString = false;
            }
            continue;
        }
        if (ch === '"') {
            inString = true;
            result.push(ch);
            continue;
        }
        if (ch === ',') {
            let k = j + 1;
            while (k < withoutComments.length && /\s/.test(withoutComments[k])) {
                k += 1;
            }
            if (withoutComments[k] === '}' || withoutComments[k] === ']') {
                continue;
            }
        }
        result.push(ch);
    }

    return result.join('');
}

export function normalizeFolderFsPath(fsPath: string, isWindows = process.platform === 'win32'): string {
    const pathOps = isWindows ? path.win32 : path.posix;
    let normalized = pathOps.normalize(fsPath);
    if (isWindows) {
        normalized = normalized.replace(/\//g, '\\');
        if (normalized.length > 3 && normalized.endsWith('\\')) {
            normalized = normalized.slice(0, -1);
        }
        normalized = normalized.toLowerCase();
    } else if (normalized.length > 1 && normalized.endsWith('/')) {
        normalized = normalized.slice(0, -1);
    }
    return normalized;
}

export interface ParseWorkspaceFlagsOptions {
    readonly isWindows?: boolean;
}

/**
 * Parses explicit boolean `folders[].isPython` declarations from a
 * `.code-workspace` JSONC document, keyed by normalized resolved folder path.
 *
 * Non-boolean or omitted `isPython` values are intentionally excluded from the
 * returned map. Throws on invalid JSONC so callers can retain their last valid
 * snapshot during mid-edit saves.
 */
export function parseWorkspaceFolderPythonFlags(
    rawText: string,
    workspaceDirPath: string,
    options: ParseWorkspaceFlagsOptions = {},
): Map<string, boolean> {
    const isWindows = options.isWindows ?? process.platform === 'win32';
    const pathOps = isWindows ? path.win32 : path.posix;
    const stripped = stripJsonc(rawText);
    const parsed: unknown = JSON.parse(stripped);
    const flags = new Map<string, boolean>();

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return flags;
    }
    const folders = (parsed as { folders?: unknown }).folders;
    if (!Array.isArray(folders)) {
        return flags;
    }

    for (const entry of folders) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
            continue;
        }
        const record = entry as { path?: unknown; isPython?: unknown };
        if (typeof record.isPython !== 'boolean') {
            continue;
        }
        if (typeof record.path !== 'string' || record.path.trim().length === 0) {
            continue;
        }
        const resolved = pathOps.resolve(workspaceDirPath, record.path);
        flags.set(normalizeFolderFsPath(resolved, isWindows), record.isPython);
    }

    return flags;
}
