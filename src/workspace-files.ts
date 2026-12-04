import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync, realpathSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// Node has no cross-platform directory-relative rename or Windows no-reparse open.
// Run isolated Python from outside the checkout. The embedded program ships in the worker bundle.
const fileProgram = String.raw`
import contextlib, hashlib, json, os, pathlib, secrets, stat, sys
from contextlib import ExitStack

root, rel, action, expected_hash = sys.argv[1:]
parts = [] if action == "list" and rel == "." else rel.split("/")
if not os.path.isabs(root) or any(not p or p in (".", "..") or
    p.lower() == ".git" or p.endswith((".", " ")) or
    any(ord(c) < 32 or c in '\\:"<>|?*' for c in p) or pathlib.PureWindowsPath(p).is_reserved()
    for p in parts):
    raise ValueError("Invalid workspace path")

windows = os.name == "nt"
if windows:
    import ctypes, msvcrt
    from ctypes import wintypes as W
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    create = kernel.CreateFileW
    create.argtypes = [W.LPCWSTR, W.DWORD, W.DWORD, W.LPVOID, W.DWORD, W.DWORD, W.HANDLE]
    create.restype = W.HANDLE
    close = kernel.CloseHandle
    close.argtypes = [W.HANDLE]
    class Tag(ctypes.Structure):
        _fields_ = [("attrs", W.DWORD), ("tag", W.DWORD)]
    query = kernel.GetFileInformationByHandleEx
    query.argtypes = [W.HANDLE, ctypes.c_int, W.LPVOID, W.DWORD]
    def open_checked(name, directory):
        # Deny delete/write sharing while the handle is held. Each parent stays
        # pinned while opening its child, including during the final rename.
        handle = create(name, 0x80 if directory else 0x80000000, 1, None, 3,
                        0x00200000 | (0x02000000 if directory else 0), None)
        if handle == W.HANDLE(-1).value:
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            info = Tag()
            if not query(handle, 9, ctypes.byref(info), ctypes.sizeof(info)):
                raise ctypes.WinError(ctypes.get_last_error())
            if info.attrs & 0x400 or bool(info.attrs & 0x10) != directory:
                raise ValueError("Linked or unexpected workspace entry")
            return handle
        except BaseException:
            close(handle)
            raise

with ExitStack() as stack:
    parent = root
    fd = None
    def pin_directory(name, prior):
        if windows:
            stack.callback(close, open_checked(name, True))
            return None
        new = os.open(name, os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY, dir_fd=prior)
        stack.callback(os.close, new)
        return new
    fd = pin_directory(root, None)
    for part in (parts if action == "list" else parts[:-1]):
        parent = os.path.join(parent, part)
        entry = parent if windows else part
        if action in ("write", "create", "createExclusive"):
            try:
                os.mkdir(entry, mode=0o700, dir_fd=fd)
            except FileExistsError:
                pass
        try:
            fd = pin_directory(entry, fd)
        except FileNotFoundError:
            if action == "remove":
                sys.exit(0)
            raise
    if action == "list":
        with os.scandir(parent if windows else fd) as entries:
            names = []
            for entry in entries:
                if entry.is_dir(follow_symlinks=False):
                    names.append(entry.name + "/")
                elif entry.is_file(follow_symlinks=False):
                    names.append(entry.name)
        print(json.dumps(sorted(names)))
        sys.exit(0)
    leaf = os.path.join(parent, parts[-1]) if windows else parts[-1]
    try:
        meta = os.stat(leaf, dir_fd=fd, follow_symlinks=False)
    except FileNotFoundError:
        meta = None
    if meta and (not stat.S_ISREG(meta.st_mode) or meta.st_nlink != 1 or
                 getattr(meta, "st_file_attributes", 0) & 0x400):
        raise ValueError("Refusing linked or nonregular workspace file")
    if action in ("read", "writeChecked"):
        if windows:
            opened = msvcrt.open_osfhandle(open_checked(leaf, False), os.O_RDONLY | os.O_BINARY)
        else:
            opened = os.open(leaf, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=fd)
        with os.fdopen(opened, "rb") as source:
            actual = os.fstat(source.fileno())
            if not meta or not os.path.samestat(meta, actual) or actual.st_nlink != 1:
                raise ValueError("Workspace entry changed during read")
            data = source.read(8 * 1024 * 1024 + 1)
            if len(data) > 8 * 1024 * 1024:
                raise ValueError("Contract exceeds 8 MiB")
            if action == "read":
                sys.stdout.buffer.write(data)
                sys.exit(0)
            if hashlib.sha256(data).hexdigest() != expected_hash:
                raise ValueError("Workspace file changed since it was read")
    if action == "remove":
        if meta:
            os.unlink(leaf, dir_fd=fd)
    elif action in ("create", "createExclusive", "write", "writeChecked"):
        if action == "createExclusive" and meta:
            raise FileExistsError("Workspace file already exists")
        if action == "create" and meta:
            sys.exit(0)
        name = ".relay-" + secrets.token_hex(24) + ".tmp"
        tmp = os.path.join(parent, name) if windows else name
        opened = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0),
                         0o600, dir_fd=fd)
        try:
            with os.fdopen(opened, "wb") as output:
                output.write(sys.stdin.buffer.read())
                if meta and not windows:
                    os.fchmod(output.fileno(), stat.S_IMODE(meta.st_mode) & 0o777)
            if action == "writeChecked":
                current = os.stat(leaf, dir_fd=fd, follow_symlinks=False)
                if (not os.path.samestat(meta, current) or meta.st_size != current.st_size or
                        meta.st_mtime_ns != current.st_mtime_ns):
                    raise ValueError("Workspace file changed during write")
            if action in ("write", "writeChecked"):
                os.replace(tmp, leaf, src_dir_fd=fd, dst_dir_fd=fd)
            elif windows:
                os.rename(tmp, leaf)
            else:
                os.link(tmp, leaf, src_dir_fd=fd, dst_dir_fd=fd, follow_symlinks=False)
        finally:
            with contextlib.suppress(FileNotFoundError):
                os.unlink(tmp, dir_fd=fd)
    else:
        raise ValueError("Unknown workspace operation")
`

function brokerInvocation(root: string, rel: string, action: string, expectedHash: string) {
  const python = process.env.AGENT_RELAY_PYTHON || (process.platform === 'win32'
    ? path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Python', 'Python313', 'python.exe')
    : '/usr/bin/python3')
  if (!path.isAbsolute(python) || !existsSync(python)) {
    throw new Error('Set AGENT_RELAY_PYTHON to an absolute, trusted Python 3 executable outside the workspace.')
  }
  const isInside = (candidate: string) => {
    const relative = path.relative(realpathSync.native(root), candidate)
    return !relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative)
  }
  const interpreter = realpathSync.native(python)
  if (isInside(python) || isInside(interpreter)) throw new Error('The file broker must be installed outside the workspace.')
  return {
    interpreter, args: ['-I', '-S', '-c', fileProgram, root, rel, action, expectedHash],
    options: {
      cwd: path.dirname(interpreter), encoding: 'utf8' as const, windowsHide: true,
      env: { SystemRoot: process.env.SystemRoot, PATH: path.dirname(interpreter) },
      timeout: 10_000, maxBuffer: 8 * 1024 * 1024
    }
  }
}

const execBroker = promisify(execFile)

export async function readWorkspaceFile(root: string, rel: string): Promise<string> {
  const { interpreter, args, options } = brokerInvocation(root, rel, 'read', '')
  return (await execBroker(interpreter, args, options)).stdout
}

export function workspaceFile(root: string, rel: string, action: 'read' | 'write' | 'create' | 'createExclusive' | 'writeChecked' | 'remove' | 'list', content = '', expectedHash = ''): string {
  const { interpreter, args, options } = brokerInvocation(root, rel, action, expectedHash)
  try {
    return execFileSync(interpreter, args, { ...options, input: content, stdio: ['pipe', 'pipe', 'pipe'] })
  } catch (error) {
    const detail = String((error as { stderr?: string }).stderr || "").trim().split("\n").pop()
    throw new Error("Workspace file operation failed: " + (detail || "could not start the file broker"))
  }
}
