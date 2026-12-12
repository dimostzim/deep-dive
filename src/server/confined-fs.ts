// Descriptor-anchored confined filesystem operations for macOS and Linux.
// Every operation opens the trusted root directory once as a file descriptor, walks child directories
// strictly via O_DIRECTORY | O_NOFOLLOW relative to the verified parent descriptor, checks that each
// opened descriptor remains inside the root (F_GETPATH on macOS, /proc/self/fd on Linux), and performs
// leaf reads, directory creation, atomic writes/renames, appends, copies, and listings on that descriptor.
// The worker runs on the system Python at a fixed path or on the app's own Python, in isolated mode with an
// empty environment; with neither, every operation fails instead of falling back to pathname-based I/O.

import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const CONFINED_FS_WORKER_SCRIPT = `
import base64, errno, fcntl, hashlib, json, os, stat, sys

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

def file_stamp(st):
    return f"{st.st_size} {st.st_mtime_ns} {st.st_ctime_ns} {st.st_ino}"

def handle_digest_file(req):
    real_root = req["root"]
    segments = req["segments"]
    parent_fd = -1
    leaf_fd = -1
    try:
        parent_fd = walk_dir(real_root, segments[:-1], create=False)
        assert_inside_root(parent_fd, real_root, allow_root=(len(segments) == 1))
        leaf_fd = os.open(segments[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent_fd)
        before = os.fstat(leaf_fd)
        if not stat.S_ISREG(before.st_mode):
            return {"status": "not_regular"}
        digest = hashlib.sha256()
        while True:
            buf = os.read(leaf_fd, CHUNK_SIZE)
            if not buf:
                break
            digest.update(buf)
        after = os.fstat(leaf_fd)
        if file_stamp(after) != file_stamp(before):
            return {"status": "changed"}
        assert_inside_root(parent_fd, real_root, allow_root=(len(segments) == 1))
        return {"status": "ok", "digest": digest.hexdigest(), "stamp": file_stamp(before)}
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

def clear_dir_fd(dfd, real_root, is_root):
    assert_inside_root(dfd, real_root, allow_root=is_root)
    try:
        names = os.listdir(dfd)
    except PermissionError:
        os.fchmod(dfd, 0o700)
        names = os.listdir(dfd)
    for name in names:
        try:
            st = os.lstat(name, dir_fd=dfd)
        except FileNotFoundError:
            continue
        if not stat.S_ISDIR(st.st_mode):
            try:
                os.unlink(name, dir_fd=dfd)
            except FileNotFoundError:
                pass
            continue
        sub_fd = -1
        try:
            try:
                sub_fd = os.open(name, DIR_FLAGS, dir_fd=dfd)
            except PermissionError:
                os.chmod(name, 0o700, dir_fd=dfd)
                sub_fd = os.open(name, DIR_FLAGS, dir_fd=dfd)
            clear_dir_fd(sub_fd, real_root, False)
        except FileNotFoundError:
            continue
        except OSError as exc:
            if exc.errno not in (errno.ELOOP, errno.ENOTDIR):
                raise
            # Swapped for a link or a file since lstat: the name itself is removed, never what it points to.
            try:
                os.unlink(name, dir_fd=dfd)
            except FileNotFoundError:
                pass
            continue
        finally:
            if sub_fd >= 0:
                os.close(sub_fd)
        try:
            os.rmdir(name, dir_fd=dfd)
        except FileNotFoundError:
            pass

def handle_remove_entry(req):
    real_root = req["root"]
    segments = req["segments"]
    clear_only = req["mode"] == "clear-contents"
    parent_fd = -1
    target_fd = -1
    try:
        if not segments:
            if not clear_only:
                return {"status": "not_dir", "message": "The root itself is never removed."}
            target_fd = open_root(real_root)
            clear_dir_fd(target_fd, real_root, True)
            return {"status": "ok"}
        parent_fd = walk_dir(real_root, segments[:-1], create=False)
        assert_inside_root(parent_fd, real_root, allow_root=(len(segments) == 1))
        leaf = segments[-1]
        try:
            st = os.lstat(leaf, dir_fd=parent_fd)
        except FileNotFoundError:
            return {"status": "ok"}
        if not stat.S_ISDIR(st.st_mode):
            if clear_only:
                return {"status": "not_dir", "message": f"{leaf} is not a folder."}
            os.unlink(leaf, dir_fd=parent_fd)
            return {"status": "ok"}
        try:
            target_fd = os.open(leaf, DIR_FLAGS, dir_fd=parent_fd)
        except PermissionError:
            os.chmod(leaf, 0o700, dir_fd=parent_fd)
            target_fd = os.open(leaf, DIR_FLAGS, dir_fd=parent_fd)
        clear_dir_fd(target_fd, real_root, False)
        if not clear_only:
            os.rmdir(leaf, dir_fd=parent_fd)
        return {"status": "ok"}
    except ConfinementError as exc:
        return {"status": "confinement", "message": str(exc)}
    except OSError as exc:
        if exc.errno == errno.ENOENT:
            return {"status": "ok"}
        if exc.errno in (errno.ELOOP, errno.ENOTDIR):
            return {"status": "confinement", "errno": exc.errno, "message": exc.strerror or str(exc)}
        return {"status": "error", "errno": exc.errno, "message": exc.strerror or str(exc)}
    finally:
        if target_fd >= 0:
            os.close(target_fd)
        if parent_fd >= 0:
            os.close(parent_fd)

HANDLERS = {
    "read_file": handle_read_file,
    "digest_file": handle_digest_file,
    "ensure_dir": handle_ensure_dir,
    "write_file": handle_write_file,
    "append_file": handle_append_file,
    "list_files": handle_list_files,
    "list_dir_entries": handle_list_dir_entries,
    "copy_to_confined": handle_copy_to_confined,
    "copy_from_confined": handle_copy_from_confined,
    "stat_confined": handle_stat_confined,
    "remove_entry": handle_remove_entry,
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
  /** The SHA-256 of the contents of the file that digest_file read, in hex. */
  digest?: string;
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

/** The Python that the filesystem worker uses when it is a real interpreter; no Python is looked up on the PATH. */
export const SYSTEM_PYTHON = "/usr/bin/python3";
/**
 * The flags of every Python that runs the app's descriptor scripts: isolated mode (no PYTHON* variables, no user
 * site folder, no current folder on the import path), no `site` module, and UTF-8 file names whatever the locale.
 */
export const WORKER_PYTHON_FLAGS: readonly string[] = ["-I", "-S", "-X", "utf8"];
/** The environment and working folder of every such Python: nothing of the app's environment reaches it. */
export const WORKER_PYTHON_SPAWN_OPTIONS: { env: NodeJS.ProcessEnv; cwd: string } = { env: {}, cwd: "/" };
/** What the user reads while the app installs its own Python, and when that failed; the technical reason goes to the log. */
export const INSTALLING_PYTHON_MESSAGE = "Deep Dive is installing Python, which it needs to open boards. This takes about a minute the first time.";
export const PYTHON_INSTALL_FAILED_MESSAGE =
  "Deep Dive could not install Python, which it needs to open boards. Check the internet connection and restart Deep Dive.";
export const NO_PYTHON_MESSAGE = "Deep Dive found no Python, which it needs to open boards.";
const PYTHON_CHECK_SCRIPT = "import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)";
const PYTHON_CHECK_TIMEOUT_MS = 10_000;
/** The operations that read or copy whole files or remove whole folders, which may take minutes, so they run in a worker of their own. */
const LONG_OPERATIONS = new Set(["copy_to_confined", "copy_from_confined", "remove_entry", "digest_file"]);

/** Where the filesystem worker's Python comes from. */
export interface WorkerPythonSource {
  /** Used when it is a real interpreter; on macOS only when the Command Line Tools or Xcode provide it. */
  systemPython: string;
  /** Installs the app's own Python unless it is there and returns the path of its program; absent when the app has none to offer. */
  installAppPython?: (signal: AbortSignal) => Promise<string>;
}

export interface FilesystemWorkerLimits {
  /** How long one operation may go unanswered before its worker counts as stalled and is stopped. */
  operationTimeoutMs: number;
  /** The same for an operation that copies a whole file or removes a whole folder. */
  longOperationTimeoutMs: number;
  /** How many operations may wait for one worker; more are refused. */
  maxQueuedOperations: number;
}

export const DEFAULT_FILESYSTEM_WORKER_LIMITS: FilesystemWorkerLimits = {
  operationTimeoutMs: 60_000,
  longOperationTimeoutMs: 10 * 60_000,
  maxQueuedOperations: 1024,
};

/** No Python can run the filesystem worker, so no board file is read or written. */
export class FilesystemWorkerUnavailable extends Error {}
/** The worker stopped or stalled during the operation, so whether the operation took effect is unknown. */
export class FilesystemOperationInterrupted extends Error {}
/** Too many operations wait for the worker, so this one was refused without being started. */
export class FilesystemWorkerBusy extends Error {}

export type FilesystemWorkerStatus =
  | { status: "checking" | "ready" }
  | { status: "installing" | "failed"; message: string };

interface WorkerPythonResolution {
  state: FilesystemWorkerStatus;
  /** Settles once the system Python is checked: the worker is then ready, failed, or waits for the app's own Python. */
  checked: Promise<void>;
  program: Promise<string>;
  abort: AbortController;
}

let pythonSource: WorkerPythonSource = { systemPython: SYSTEM_PYTHON };
let limits: FilesystemWorkerLimits = DEFAULT_FILESYSTEM_WORKER_LIMITS;
let resolution: WorkerPythonResolution | undefined;
let claimCount = 0;

/** Says whether `program` is the given system Python and a real interpreter, without ever starting the macOS Command Line Tools stub. */
async function isUsableSystemPython(program: string): Promise<boolean> {
  if (!existsSync(program)) return false;
  if (process.platform === "darwin" && program === SYSTEM_PYTHON) {
    // /usr/bin/python3 on macOS hands over to the developer folder; without the Command Line Tools it asks to install them.
    const developerFolder = await execFileAsync("/usr/bin/xcode-select", ["-p"], { ...WORKER_PYTHON_SPAWN_OPTIONS, timeout: PYTHON_CHECK_TIMEOUT_MS }).then(
      ({ stdout }) => stdout.trim(),
      () => "",
    );
    if (developerFolder === "" || !existsSync(path.join(developerFolder, "usr", "bin", "python3"))) return false;
  }
  return await canRunWorker(program);
}

async function canRunWorker(program: string): Promise<boolean> {
  return await execFileAsync(program, [...WORKER_PYTHON_FLAGS, "-c", PYTHON_CHECK_SCRIPT], {
    ...WORKER_PYTHON_SPAWN_OPTIONS,
    timeout: PYTHON_CHECK_TIMEOUT_MS,
  }).then(
    () => true,
    () => false,
  );
}

function resolveWorkerPython(source: WorkerPythonSource): WorkerPythonResolution {
  const abort = new AbortController();
  let markChecked!: () => void;
  const checked = new Promise<void>((resolve) => {
    markChecked = resolve;
  });
  const result: WorkerPythonResolution = { state: { status: "checking" }, checked, program: Promise.resolve(""), abort };
  result.program = (async () => {
    try {
      if (await isUsableSystemPython(source.systemPython)) {
        result.state = { status: "ready" };
        return source.systemPython;
      }
      if (source.installAppPython === undefined) {
        console.error(`The filesystem worker found no usable Python at ${source.systemPython}, and no Python of the app's own is offered.`);
        throw new FilesystemWorkerUnavailable(NO_PYTHON_MESSAGE);
      }
      console.error(`The filesystem worker found no usable Python at ${source.systemPython}; the app installs its own.`);
      result.state = { status: "installing", message: INSTALLING_PYTHON_MESSAGE };
      markChecked();
      let program: string;
      try {
        program = await source.installAppPython(abort.signal);
        if (!(await canRunWorker(program))) throw new Error(`"${program}" did not run`);
      } catch (error) {
        console.error("Installing the app's own Python for the filesystem worker failed:", error);
        throw new FilesystemWorkerUnavailable(PYTHON_INSTALL_FAILED_MESSAGE);
      }
      result.state = { status: "ready" };
      return program;
    } catch (error) {
      result.state = { status: "failed", message: (error as Error).message };
      throw error;
    } finally {
      markChecked();
    }
  })();
  result.program.catch(() => {});
  return result;
}

function currentResolution(): WorkerPythonResolution {
  resolution ??= resolveWorkerPython(pythonSource);
  return resolution;
}

/**
 * Points the filesystem worker at `source` and `workerLimits`, forgetting the Python chosen before; an operation
 * that is going on finishes on its worker, and the next one starts a worker with the newly chosen Python.
 */
export function configureFilesystemWorker(source: WorkerPythonSource, workerLimits: FilesystemWorkerLimits = DEFAULT_FILESYSTEM_WORKER_LIMITS): void {
  resolution?.abort.abort();
  pythonSource = source;
  limits = workerLimits;
  resolution = undefined;
}

/**
 * Configures the worker for one user of it, such as a server, and returns the function that ends that use;
 * when the last use ends, the workers are stopped.
 */
export function claimFilesystemWorker(source: WorkerPythonSource): () => Promise<void> {
  configureFilesystemWorker(source, limits);
  claimCount++;
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    claimCount--;
    if (claimCount === 0) await disposeFilesystemWorker();
  };
}

/** Checks the system Python, starting the installation of the app's own Python when it is unusable, and returns the status after the check. */
export async function checkFilesystemWorker(): Promise<FilesystemWorkerStatus> {
  const current = currentResolution();
  await current.checked;
  return current.state;
}

/** Resolves when the worker has a Python; rejects with FilesystemWorkerUnavailable when it has none. */
export async function whenFilesystemWorkerReady(): Promise<void> {
  await currentResolution().program;
}

export function readFilesystemWorkerStatus(): FilesystemWorkerStatus {
  return currentResolution().state;
}

/** Returns the Python that runs the app's descriptor scripts, waiting for its installation; throws FilesystemWorkerUnavailable when there is none. */
export async function requireWorkerPython(): Promise<string> {
  return await currentResolution().program;
}

interface QueuedOperation {
  payload: Record<string, unknown>;
  resolve: (response: WorkerResponse) => void;
  reject: (error: Error) => void;
}

/** One Python process running the worker script, answering one operation at a time. */
class ConfinedFsWorker {
  readonly program: string;
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly exited: Promise<void>;
  private nextId = 1;
  private inFlight: { id: number; resolve: (response: WorkerResponse) => void; reject: (error: Error) => void; timer: NodeJS.Timeout } | undefined;
  private buffer = "";
  private retired = false;
  private hasExited = false;

  constructor(program: string) {
    this.program = program;
    this.child = spawn(program, [...WORKER_PYTHON_FLAGS, "-u", "-c", CONFINED_FS_WORKER_SCRIPT], {
      ...WORKER_PYTHON_SPAWN_OPTIONS,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.exited = new Promise<void>((resolve) => {
      const markExited = () => {
        this.hasExited = true;
        resolve();
      };
      this.child.once("exit", markExited);
      this.child.once("error", () => {
        if (this.child.pid === undefined) markExited();
      });
    });
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => this.onData(chunk));
    this.child.stderr.resume();
    this.child.on("exit", (code, signal) => this.retire(`exited (code=${String(code)}, signal=${String(signal)})`));
    this.child.on("error", (error) => this.retire(`could not run: ${error.message}`));
    this.child.stdin.on("error", (error) => this.retire(`refused a request: ${error.message}`));
    this.child.stdout.on("error", (error) => this.retire(`failed to answer: ${error.message}`));
    this.setReferenced(false);
  }

  isUsable(): boolean {
    return !this.retired;
  }

  run(payload: Record<string, unknown>, timeoutMs: number): Promise<WorkerResponse> {
    if (this.retired) return Promise.reject(new FilesystemOperationInterrupted("The filesystem worker was stopped before the operation started."));
    const id = this.nextId++;
    return new Promise<WorkerResponse>((resolve, reject) => {
      const timer = setTimeout(() => this.retire(`did not answer within ${timeoutMs} ms`), timeoutMs);
      this.inFlight = { id, resolve, reject, timer };
      this.setReferenced(true);
      this.child.stdin.write(JSON.stringify({ ...payload, id }) + "\n");
    });
  }

  /** Stops the worker for good and waits until its process is gone. */
  async dispose(): Promise<void> {
    this.retire("was stopped");
    if (this.hasExited) return;
    // Reference the child while awaiting its exit so Node keeps the event loop alive until dispose() settles.
    this.child.ref();
    try {
      await this.exited;
    } finally {
      this.setReferenced(false);
    }
  }

  /**
   * Stops the process and fails the operation in flight, whose effect is unknown. A worker that stalled, ended
   * or answered out of order is never used again, since a later reply could not be matched to its request.
   */
  private retire(reason: string): void {
    if (this.retired) return;
    this.retired = true;
    this.child.kill("SIGKILL");
    this.setReferenced(false);
    const pending = this.inFlight;
    this.inFlight = undefined;
    if (pending !== undefined) {
      clearTimeout(pending.timer);
      pending.reject(new FilesystemOperationInterrupted(`The filesystem worker ${reason}, so whether the operation took effect is unknown.`));
    }
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let newlineIndex = this.buffer.indexOf("\n");
    while (newlineIndex !== -1 && !this.retired) {
      const line = this.buffer.slice(0, newlineIndex);
      this.buffer = this.buffer.slice(newlineIndex + 1);
      newlineIndex = this.buffer.indexOf("\n");
      const pending = this.inFlight;
      let parsed: WorkerResponse | undefined;
      try {
        parsed = JSON.parse(line) as WorkerResponse;
      } catch {
        parsed = undefined;
      }
      if (pending === undefined || typeof parsed !== "object" || parsed === null || parsed.id !== pending.id || typeof parsed.status !== "string") {
        this.retire("sent a reply that matches no request");
        return;
      }
      this.inFlight = undefined;
      clearTimeout(pending.timer);
      this.setReferenced(false);
      pending.resolve(parsed);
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

/** A bounded queue of operations served by one worker at a time; a stopped worker is replaced for the next operation. */
class WorkerLane {
  private readonly queue: QueuedOperation[] = [];
  private readonly retiring = new Set<Promise<void>>();
  private worker: ConfinedFsWorker | undefined;
  private isServing = false;
  private readonly timeoutMs: () => number;

  constructor(timeoutMs: () => number) {
    this.timeoutMs = timeoutMs;
  }

  request(payload: Record<string, unknown>): Promise<WorkerResponse> {
    if (this.queue.length >= limits.maxQueuedOperations) {
      return Promise.reject(new FilesystemWorkerBusy(`${this.queue.length} filesystem operations are waiting already, so "${String(payload.op)}" was not started.`));
    }
    return new Promise<WorkerResponse>((resolve, reject) => {
      this.queue.push({ payload, resolve, reject });
      void this.serve();
    });
  }

  /** Fails every waiting operation (none of them started) and the one in flight, and stops the worker. */
  async dispose(): Promise<void> {
    const waiting = this.queue.splice(0);
    for (const operation of waiting) operation.reject(new FilesystemWorkerBusy("The filesystem worker was stopped before the operation started."));
    const worker = this.worker;
    this.worker = undefined;
    await Promise.all([worker?.dispose(), ...this.retiring]);
  }

  private async serve(): Promise<void> {
    if (this.isServing) return;
    this.isServing = true;
    try {
      for (let operation = this.queue.shift(); operation !== undefined; operation = this.queue.shift()) {
        try {
          const program = await requireWorkerPython();
          if (this.worker === undefined || !this.worker.isUsable() || this.worker.program !== program) {
            const previous = this.worker;
            this.worker = new ConfinedFsWorker(program);
            if (previous !== undefined) {
              const closing = previous.dispose().finally(() => {
                this.retiring.delete(closing);
              });
              this.retiring.add(closing);
            }
          }
          operation.resolve(await this.worker.run(operation.payload, this.timeoutMs()));
        } catch (error) {
          operation.reject(error instanceof Error ? error : new Error(String(error)));
        }
      }
    } finally {
      this.isServing = false;
    }
  }
}

const lanes = {
  operations: new WorkerLane(() => limits.operationTimeoutMs),
  longOperations: new WorkerLane(() => limits.longOperationTimeoutMs),
};
process.once("exit", () => {
  void lanes.operations.dispose();
  void lanes.longOperations.dispose();
});

/** Stops the workers, failing the operations that wait or are going on; a later operation starts a new worker. */
export async function disposeFilesystemWorker(): Promise<void> {
  resolution?.abort.abort();
  await Promise.all([lanes.operations.dispose(), lanes.longOperations.dispose()]);
}

export async function runConfinedFsOp(payload: Record<string, unknown>): Promise<WorkerResponse> {
  return (LONG_OPERATIONS.has(String(payload.op)) ? lanes.longOperations : lanes.operations).request(payload);
}

/**
 * Runs `command` with the app's empty environment, at `/`, feeding it `input`; a process that has not ended by the
 * deadline is killed, and the operation fails with FilesystemOperationInterrupted, since its effect is unknown.
 */
export async function runIsolatedProcess(
  command: string,
  args: readonly string[],
  options: { input?: string; isLong: boolean },
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const timeoutMs = options.isLong ? limits.longOperationTimeoutMs : limits.operationTimeoutMs;
  const child = spawn(command, args, { ...WORKER_PYTHON_SPAWN_OPTIONS, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
  child.stdin.on("error", () => {});
  child.stdin.end(options.input ?? "");
  let isTimedOut = false;
  const timer = setTimeout(() => {
    isTimedOut = true;
    child.kill("SIGKILL");
  }, timeoutMs);
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (exitCode) => resolve(exitCode));
    });
    if (isTimedOut) {
      throw new FilesystemOperationInterrupted(`"${path.basename(command)}" did not end within ${timeoutMs} ms and was stopped, so whether the operation took effect is unknown.`);
    }
    return { code, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Runs one operation in a worker of its own, started by the command that `wrap` makes of the worker's Python and
 * arguments, such as the same Python inside an OS sandbox.
 */
export async function runWrappedConfinedFsOp(
  payload: Record<string, unknown>,
  wrap: (program: string, args: string[]) => { command: string; args: string[] },
): Promise<WorkerResponse> {
  const program = await requireWorkerPython();
  const command = wrap(program, [...WORKER_PYTHON_FLAGS, "-u", "-c", CONFINED_FS_WORKER_SCRIPT]);
  const result = await runIsolatedProcess(command.command, command.args, {
    input: JSON.stringify({ ...payload, id: 1 }) + "\n",
    isLong: LONG_OPERATIONS.has(String(payload.op)),
  });
  let reply: WorkerResponse | undefined;
  try {
    reply = JSON.parse(result.stdout.split("\n", 1)[0]!) as WorkerResponse;
  } catch {
    reply = undefined;
  }
  if (result.code !== 0 || typeof reply !== "object" || reply === null || reply.id !== 1 || typeof reply.status !== "string") {
    throw new FilesystemOperationInterrupted(
      `The filesystem operation "${String(payload.op)}" ended without an answer (exit code ${String(result.code)}: ${result.stderr.trim() || "no message"}), so whether it took effect is unknown.`,
    );
  }
  return reply;
}
