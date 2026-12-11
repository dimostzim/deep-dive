// Descriptor-anchored confined filesystem operations for macOS and Linux.
// Every operation opens the trusted root directory once as a file descriptor, walks child directories
// strictly via O_DIRECTORY | O_NOFOLLOW relative to the verified parent descriptor, checks that each
// opened descriptor remains inside the root (F_GETPATH on macOS, /proc/self/fd on Linux), and performs
// leaf reads, directory creation, atomic writes/renames, appends, copies, and listings on that descriptor.

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

const CONFINED_FS_WORKER_SCRIPT = `
import base64, errno, fcntl, json, os, stat, sys

DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
CHUNK_SIZE = 64 * 1024

class ConfinementError(Exception):
    pass

def fd_real_path(fd):
    if sys.platform == "darwin":
        return fcntl.fcntl(fd, 50, bytes(1024)).split(b"\\0", 1)[0].decode("utf-8", "surrogateescape")
    return os.readlink(f"/proc/self/fd/{fd}")

def assert_inside_root(fd, real_root, allow_root=False):
    st = os.fstat(fd)
    if st.st_nlink == 0:
        raise ConfinementError("Directory was unlinked.")
    p = fd_real_path(fd)
    if p == real_root:
        if allow_root:
            return p
        raise ConfinementError("Descriptor resolved to root unexpectedly.")
    if not p.startswith(real_root + os.sep):
        raise ConfinementError("Descriptor escaped root.")
    return p

def open_root(real_root):
    root_fd = os.open(real_root, DIR_FLAGS)
    try:
        actual = assert_inside_root(root_fd, real_root, allow_root=True)
        if actual != real_root:
            raise ConfinementError("Root path changed.")
        return root_fd
    except Exception:
        os.close(root_fd)
        raise

def walk_dir(real_root, segments, create=False):
    cur_fd = open_root(real_root)
    try:
        for seg in segments:
            if create:
                try:
                    os.mkdir(seg, 0o755, dir_fd=cur_fd)
                except FileExistsError:
                    pass
            next_fd = os.open(seg, DIR_FLAGS, dir_fd=cur_fd)
            os.close(cur_fd)
            cur_fd = next_fd
            assert_inside_root(cur_fd, real_root, allow_root=False)
        return cur_fd
    except Exception:
        os.close(cur_fd)
        raise

def write_all(fd, data):
    view = memoryview(data)
    while view:
        written = os.write(fd, view)
        if written <= 0:
            raise OSError(errno.EIO, "Short write")
        view = view[written:]

def handle_read_file(req):
    real_root = req["root"]
    segments = req["segments"]
    max_bytes = req["maxBytes"]
    parent_fd = -1
    leaf_fd = -1
    try:
        parent_fd = walk_dir(real_root, segments[:-1], create=False)
        assert_inside_root(parent_fd, real_root, allow_root=(len(segments) == 1))
        leaf_fd = os.open(segments[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent_fd)
        st = os.fstat(leaf_fd)
        if not stat.S_ISREG(st.st_mode):
            return {"status": "not_regular"}
        if st.st_nlink != 1:
            return {"status": "hardlink"}
        if st.st_size > max_bytes:
            return {"status": "too_large"}
        chunks = []
        total = 0
        while True:
            buf = os.read(leaf_fd, min(CHUNK_SIZE, max_bytes - total + 1))
            if not buf:
                break
            total += len(buf)
            if total > max_bytes:
                return {"status": "too_large"}
            chunks.append(buf)
        assert_inside_root(parent_fd, real_root, allow_root=(len(segments) == 1))
        return {"status": "ok", "dataBase64": base64.b64encode(b"".join(chunks)).decode("ascii")}
    except ConfinementError as exc:
        return {"status": "confinement", "message": str(exc)}
    except OSError as exc:
        if exc.errno == errno.ENOENT:
            return {"status": "missing"}
        if exc.errno in (errno.ELOOP, errno.ENOTDIR, errno.EISDIR, errno.ENXIO, errno.EAGAIN, errno.EACCES, errno.EPERM):
            return {"status": "not_regular", "errno": exc.errno, "message": exc.strerror or str(exc)}
        return {"status": "error", "errno": exc.errno, "message": exc.strerror or str(exc)}
    finally:
        if leaf_fd >= 0:
            os.close(leaf_fd)
        if parent_fd >= 0:
            os.close(parent_fd)

def handle_ensure_dir(req):
    real_root = req["root"]
    segments = req["segments"]
    dfd = -1
    try:
        dfd = walk_dir(real_root, segments, create=True)
        resolved = assert_inside_root(dfd, real_root, allow_root=(len(segments) == 0))
        return {"status": "ok", "path": resolved}
    except ConfinementError as exc:
        return {"status": "confinement", "message": str(exc)}
    except OSError as exc:
        if exc.errno in (errno.ELOOP, errno.ENOTDIR, errno.EEXIST, errno.ENOENT):
            return {"status": "not_dir", "errno": exc.errno, "message": exc.strerror or str(exc)}
        return {"status": "error", "errno": exc.errno, "message": exc.strerror or str(exc)}
    finally:
        if dfd >= 0:
            os.close(dfd)

def handle_write_file(req):
    real_root = req["root"]
    folder_segments = req["folderSegments"]
    file_name = req["fileName"]
    tmp_name = req["tmpName"]
    data = base64.b64decode(req["dataBase64"])
    mode = req["mode"]
    dfd = -1
    tmp_fd = -1
    tmp_created = False
    try:
        dfd = walk_dir(real_root, folder_segments, create=True)
        allow_root = len(folder_segments) == 0
        assert_inside_root(dfd, real_root, allow_root=allow_root)
        tmp_fd = os.open(tmp_name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode, dir_fd=dfd)
        tmp_created = True
        write_all(tmp_fd, data)
        os.close(tmp_fd)
        tmp_fd = -1
        try:
            existing = os.lstat(file_name, dir_fd=dfd)
            if stat.S_ISDIR(existing.st_mode):
                return {"status": "not_dir", "message": f"{file_name} is a directory."}
        except FileNotFoundError:
            pass
        resolved_dir = assert_inside_root(dfd, real_root, allow_root=allow_root)
        os.rename(tmp_name, file_name, src_dir_fd=dfd, dst_dir_fd=dfd)
        tmp_created = False
        return {"status": "ok", "path": os.path.join(resolved_dir, file_name)}
    except ConfinementError as exc:
        return {"status": "confinement", "message": str(exc)}
    except OSError as exc:
        if exc.errno in (errno.ELOOP, errno.ENOTDIR, errno.EISDIR):
            return {"status": "not_dir", "errno": exc.errno, "message": exc.strerror or str(exc)}
        return {"status": "error", "errno": exc.errno, "message": exc.strerror or str(exc)}
    finally:
        if tmp_fd >= 0:
            os.close(tmp_fd)
        if tmp_created and dfd >= 0:
            try:
                os.unlink(tmp_name, dir_fd=dfd)
            except OSError:
                pass
        if dfd >= 0:
            os.close(dfd)

def handle_append_file(req):
    real_root = req["root"]
    folder_segments = req["folderSegments"]
    file_name = req["fileName"]
    data = base64.b64decode(req["dataBase64"])
    mode = req["mode"]
    ensure_leading_newline = bool(req.get("ensureLeadingNewline", False))
    dfd = -1
    fd = -1
    try:
        dfd = walk_dir(real_root, folder_segments, create=False)
        allow_root = len(folder_segments) == 0
        assert_inside_root(dfd, real_root, allow_root=allow_root)
        open_flags = (os.O_RDWR if ensure_leading_newline else os.O_WRONLY) | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK
        fd = os.open(file_name, open_flags, mode, dir_fd=dfd)
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1:
            return {"status": "not_regular", "message": f"{file_name} is not a single-link regular file."}
        assert_inside_root(dfd, real_root, allow_root=allow_root)
        payload = data
        if ensure_leading_newline and st.st_size > 0:
            last_byte = os.pread(fd, 1, st.st_size - 1)
            if last_byte and last_byte != b"\\n":
                payload = b"\\n" + data
        write_all(fd, payload)
        end_offset = os.fstat(fd).st_size
        return {"status": "ok", "endOffset": end_offset}
    except ConfinementError as exc:
        return {"status": "confinement", "message": str(exc)}
    except OSError as exc:
        if exc.errno in (errno.ELOOP, errno.ENOTDIR, errno.EISDIR):
            return {"status": "not_regular", "errno": exc.errno, "message": exc.strerror or str(exc)}
        return {"status": "error", "errno": exc.errno, "message": exc.strerror or str(exc)}
    finally:
        if fd >= 0:
            os.close(fd)
        if dfd >= 0:
            os.close(dfd)

def handle_list_files(req):
    real_root = req["root"]
    folder_segments = req["folderSegments"]
    exclude_root = set(req.get("excludeRootNames", []))
    ensure_dir = bool(req.get("ensureDir", True))
    dfd = -1
    files = []
    try:
        dfd = walk_dir(real_root, folder_segments, create=ensure_dir)
        allow_root = len(folder_segments) == 0
        assert_inside_root(dfd, real_root, allow_root=allow_root)

        def walk_fd(cur_fd, rel_prefix, is_root):
            assert_inside_root(cur_fd, real_root, allow_root=(is_root and allow_root))
            for name in os.listdir(cur_fd):
                if is_root and name in exclude_root:
                    continue
                try:
                    st = os.lstat(name, dir_fd=cur_fd)
                except FileNotFoundError:
                    continue
                if stat.S_ISLNK(st.st_mode):
                    continue
                rel = f"{rel_prefix}/{name}" if rel_prefix else name
                if stat.S_ISDIR(st.st_mode):
                    sub_fd = -1
                    try:
                        sub_fd = os.open(name, DIR_FLAGS, dir_fd=cur_fd)
                        walk_fd(sub_fd, rel, False)
                    except (FileNotFoundError, OSError):
                        continue
                    finally:
                        if sub_fd >= 0:
                            os.close(sub_fd)
                elif stat.S_ISREG(st.st_mode):
                    files.append(rel)

        prefix = "/".join(folder_segments)
        walk_fd(dfd, prefix, True)
        files.sort()
        return {"status": "ok", "files": files}
    except ConfinementError as exc:
        return {"status": "confinement", "message": str(exc)}
    except OSError as exc:
        if exc.errno in (errno.ELOOP, errno.ENOTDIR, errno.ENOENT):
            return {"status": "not_dir", "errno": exc.errno, "message": exc.strerror or str(exc)}
        return {"status": "error", "errno": exc.errno, "message": exc.strerror or str(exc)}
    finally:
        if dfd >= 0:
            os.close(dfd)

def handle_list_dir_entries(req):
    real_root = req["root"]
    folder_segments = req["folderSegments"]
    dfd = -1
    try:
        dfd = walk_dir(real_root, folder_segments, create=False)
        allow_root = len(folder_segments) == 0
        assert_inside_root(dfd, real_root, allow_root=allow_root)
        entries = []
        for name in os.listdir(dfd):
            try:
                st = os.lstat(name, dir_fd=dfd)
            except FileNotFoundError:
                continue
            if stat.S_ISLNK(st.st_mode):
                kind = "symlink"
                stamp = None
            elif stat.S_ISDIR(st.st_mode):
                kind = "dir"
                stamp = None
            elif stat.S_ISREG(st.st_mode):
                kind = "file"
                stamp = f"{st.st_size} {st.st_mtime_ns} {st.st_ctime_ns} {st.st_ino}"
            else:
                kind = "other"
                stamp = None
            entries.append({"name": name, "kind": kind, "stamp": stamp})
        return {"status": "ok", "entries": entries}
    except ConfinementError as exc:
        return {"status": "confinement", "message": str(exc)}
    except OSError as exc:
        if exc.errno in (errno.ENOENT, errno.ELOOP, errno.ENOTDIR, errno.EACCES, errno.EPERM):
            return {"status": "missing"}
        return {"status": "error", "errno": exc.errno, "message": exc.strerror or str(exc)}
    finally:
        if dfd >= 0:
            os.close(dfd)

def handle_copy_to_confined(req):
    src_path = req["srcPath"]
    dest_root = req["destRoot"]
    dest_segments = req["destSegments"]
    file_name = req["fileName"]
    tmp_name = req["tmpName"]
    mode = req["mode"]
    src_fd = -1
    dfd = -1
    tmp_fd = -1
    tmp_created = False
    try:
        src_fd = os.open(src_path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        src_st = os.fstat(src_fd)
        if not stat.S_ISREG(src_st.st_mode) or src_st.st_nlink != 1:
            return {"status": "not_regular", "message": f"{src_path} is not a regular single-link file."}
        dfd = walk_dir(dest_root, dest_segments, create=True)
        allow_root = len(dest_segments) == 0
        assert_inside_root(dfd, dest_root, allow_root=allow_root)
        tmp_fd = os.open(tmp_name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode, dir_fd=dfd)
        tmp_created = True
        while True:
            buf = os.read(src_fd, CHUNK_SIZE)
            if not buf:
                break
            write_all(tmp_fd, buf)
        os.close(tmp_fd)
        tmp_fd = -1
        os.close(src_fd)
        src_fd = -1
        try:
            existing = os.lstat(file_name, dir_fd=dfd)
            if stat.S_ISDIR(existing.st_mode):
                return {"status": "not_dir", "message": f"{file_name} is a directory."}
        except FileNotFoundError:
            pass
        assert_inside_root(dfd, dest_root, allow_root=allow_root)
        os.rename(tmp_name, file_name, src_dir_fd=dfd, dst_dir_fd=dfd)
        tmp_created = False
        return {"status": "ok"}
    except ConfinementError as exc:
        return {"status": "confinement", "message": str(exc)}
    except OSError as exc:
        if exc.errno in (errno.ELOOP, errno.ENOTDIR, errno.EISDIR):
            return {"status": "not_dir", "errno": exc.errno, "message": exc.strerror or str(exc)}
        return {"status": "error", "errno": exc.errno, "message": exc.strerror or str(exc)}
    finally:
        if src_fd >= 0:
            os.close(src_fd)
        if tmp_fd >= 0:
            os.close(tmp_fd)
        if tmp_created and dfd >= 0:
            try:
                os.unlink(tmp_name, dir_fd=dfd)
            except OSError:
                pass
        if dfd >= 0:
            os.close(dfd)

def handle_copy_from_confined(req):
    src_root = req["srcRoot"]
    src_segments = req["srcSegments"]
    dst_path = req["dstPath"]
    max_bytes = req["maxBytes"]
    mode = req["mode"]
    parent_fd = -1
    src_fd = -1
    dst_fd = -1
    dst_created = False
    try:
        parent_fd = walk_dir(src_root, src_segments[:-1], create=False)
        assert_inside_root(parent_fd, src_root, allow_root=(len(src_segments) == 1))
        src_fd = os.open(src_segments[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent_fd)
        st = os.fstat(src_fd)
        if not stat.S_ISREG(st.st_mode):
            return {"status": "not_regular"}
        if st.st_nlink != 1:
            return {"status": "hardlink"}
        if st.st_size > max_bytes:
            return {"status": "too_large"}
        dst_fd = os.open(dst_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode)
        dst_created = True
        total = 0
        while True:
            buf = os.read(src_fd, min(CHUNK_SIZE, max_bytes - total + 1))
            if not buf:
                break
            total += len(buf)
            if total > max_bytes:
                return {"status": "too_large"}
            write_all(dst_fd, buf)
        assert_inside_root(parent_fd, src_root, allow_root=(len(src_segments) == 1))
        os.close(dst_fd)
        dst_fd = -1
        dst_created = False
        return {"status": "ok"}
    except ConfinementError as exc:
        return {"status": "confinement", "message": str(exc)}
    except OSError as exc:
        if exc.errno == errno.ENOENT:
            return {"status": "missing"}
        if exc.errno in (errno.ELOOP, errno.ENOTDIR, errno.EISDIR, errno.ENXIO, errno.EAGAIN, errno.EACCES, errno.EPERM):
            return {"status": "not_regular", "errno": exc.errno, "message": exc.strerror or str(exc)}
        return {"status": "error", "errno": exc.errno, "message": exc.strerror or str(exc)}
    finally:
        if src_fd >= 0:
            os.close(src_fd)
        if parent_fd >= 0:
            os.close(parent_fd)
        if dst_fd >= 0:
            os.close(dst_fd)
        if dst_created:
            try:
                os.unlink(dst_path)
            except OSError:
                pass

def handle_stat_confined(req):
    real_root = req["root"]
    segments = req["segments"]
    parent_fd = -1
    try:
        parent_fd = walk_dir(real_root, segments[:-1], create=False)
        parent_path = assert_inside_root(parent_fd, real_root, allow_root=(len(segments) == 1))
        leaf = segments[-1]
        st = os.lstat(leaf, dir_fd=parent_fd)
        if stat.S_ISLNK(st.st_mode):
            return {"status": "symlink"}
        kind = "dir" if stat.S_ISDIR(st.st_mode) else ("file" if stat.S_ISREG(st.st_mode) else "other")
        stamp = f"{st.st_size} {st.st_mtime_ns} {st.st_ctime_ns} {st.st_ino}" if kind == "file" else None
        return {"status": "ok", "kind": kind, "size": st.st_size, "nlink": st.st_nlink, "stamp": stamp, "path": os.path.join(parent_path, leaf), "dev": str(st.st_dev), "ino": str(st.st_ino)}
    except ConfinementError as exc:
        return {"status": "confinement", "message": str(exc)}
    except OSError as exc:
        if exc.errno == errno.ENOENT:
            return {"status": "missing"}
        if exc.errno in (errno.ELOOP, errno.ENOTDIR, errno.EACCES, errno.EPERM):
            return {"status": "not_regular"}
        return {"status": "error", "errno": exc.errno, "message": exc.strerror or str(exc)}
    finally:
        if parent_fd >= 0:
            os.close(parent_fd)

HANDLERS = {
    "read_file": handle_read_file,
    "ensure_dir": handle_ensure_dir,
    "write_file": handle_write_file,
    "append_file": handle_append_file,
    "list_files": handle_list_files,
    "list_dir_entries": handle_list_dir_entries,
    "copy_to_confined": handle_copy_to_confined,
    "copy_from_confined": handle_copy_from_confined,
    "stat_confined": handle_stat_confined,
}

for raw in sys.stdin:
    if not raw.strip():
        continue
    req = json.loads(raw)
    req_id = req.get("id")
    try:
        res = HANDLERS[req["op"]](req)
    except Exception as exc:
        res = {"status": "error", "message": str(exc)}
    res["id"] = req_id
    sys.stdout.write(json.dumps(res) + "\\n")
    sys.stdout.flush()
`;

interface WorkerResponse {
  id: number;
  status: string;
  message?: string;
  errno?: number;
  dataBase64?: string;
  path?: string;
  endOffset?: number;
  files?: string[];
  entries?: ConfinedDirectoryEntry[];
  kind?: "file" | "dir" | "other";
  size?: number;
  nlink?: number;
  stamp?: string | null;
  /** Device and inode numbers, in decimal, of what stat_confined found. */
  dev?: string;
  ino?: string;
}

export interface ConfinedDirectoryEntry {
  name: string;
  kind: "file" | "dir" | "symlink" | "other";
  stamp: string | null;
}

export type ConfinedReadResult =
  | { status: "ok"; data: Buffer }
  | { status: "missing" | "not_regular" | "hardlink" | "too_large" | "confinement" };

interface PendingRequest {
  id: number;
  resolve: (response: WorkerResponse) => void;
  reject: (error: Error) => void;
}

class ConfinedFsWorker {
  readonly pythonBin: string;
  private readonly child: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private readonly queue: PendingRequest[] = [];
  private buffer = "";
  private closed = false;

  constructor(pythonBin: string) {
    this.pythonBin = pythonBin;
    this.child = spawn(pythonBin, ["-u", "-c", CONFINED_FS_WORKER_SCRIPT], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => this.onData(chunk));
    this.child.stderr.resume();
    this.child.on("exit", (code, signal) => {
      this.closed = true;
      const err = new Error(`Confined filesystem worker exited unexpectedly (code=${String(code)}, signal=${String(signal)}).`);
      while (this.queue.length > 0) this.queue.shift()!.reject(err);
    });
    this.child.on("error", (error) => {
      this.closed = true;
      while (this.queue.length > 0) this.queue.shift()!.reject(error);
    });
    this.setReferenced(false);
  }

  isAlive(): boolean {
    return !this.closed && this.child.exitCode === null && !this.child.killed;
  }

  request(payload: Record<string, unknown>): Promise<WorkerResponse> {
    if (!this.isAlive()) {
      return Promise.reject(new Error("Confined filesystem worker is closed."));
    }
    const id = this.nextId++;
    return new Promise<WorkerResponse>((resolve, reject) => {
      this.queue.push({ id, resolve, reject });
      if (this.queue.length === 1) this.setReferenced(true);
      this.child.stdin.write(JSON.stringify({ ...payload, id }) + "\n");
    });
  }

  dispose(): void {
    this.closed = true;
    try {
      this.child.stdin.end();
    } catch {
      // Ignore already-closed stdin.
    }
    try {
      this.child.kill();
    } catch {
      // Ignore already-exited worker.
    }
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let newlineIndex = this.buffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = this.buffer.slice(0, newlineIndex);
      this.buffer = this.buffer.slice(newlineIndex + 1);
      newlineIndex = this.buffer.indexOf("\n");
      if (line.trim() === "") continue;
      const pending = this.queue.shift();
      if (this.queue.length === 0) this.setReferenced(false);
      if (pending === undefined) continue;
      try {
        const parsed = JSON.parse(line) as WorkerResponse;
        if (parsed.id !== pending.id) {
          pending.reject(new Error(`Confined filesystem worker response id mismatch: expected ${pending.id}, got ${parsed.id}.`));
        } else {
          pending.resolve(parsed);
        }
      } catch (error) {
        pending.reject(error instanceof Error ? error : new Error(String(error)));
      }
    }
  }

  private setReferenced(referenced: boolean): void {
    const toggle = (target: unknown) => {
      const candidate = target as { ref?: () => void; unref?: () => void; _handle?: { ref?: () => void; unref?: () => void } } | null | undefined;
      if (candidate === null || candidate === undefined) return;
      if (referenced) {
        candidate.ref?.();
        candidate._handle?.ref?.();
      } else {
        candidate.unref?.();
        candidate._handle?.unref?.();
      }
    };
    toggle(this.child);
    toggle(this.child.stdin);
    toggle(this.child.stdout);
    toggle(this.child.stderr);
  }
}

let activeWorker: ConfinedFsWorker | undefined;
let exitHookRegistered = false;

function getWorker(pythonBin: string): ConfinedFsWorker {
  if (activeWorker !== undefined && activeWorker.pythonBin === pythonBin && activeWorker.isAlive()) {
    return activeWorker;
  }
  activeWorker?.dispose();
  activeWorker = new ConfinedFsWorker(pythonBin);
  if (!exitHookRegistered) {
    exitHookRegistered = true;
    process.once("exit", () => {
      activeWorker?.dispose();
      activeWorker = undefined;
    });
  }
  return activeWorker;
}

export function disposeConfinedFsWorker(): void {
  activeWorker?.dispose();
  activeWorker = undefined;
}

export async function runConfinedFsOp(
  pythonBin: string,
  payload: Record<string, unknown>,
): Promise<WorkerResponse> {
  return getWorker(pythonBin).request(payload);
}
