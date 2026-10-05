import { dlopen, FFIType, ptr, suffix } from 'bun:ffi';
import { OrkError } from '@ork/core/types';

/**
 * The OS identity of a Unix-socket peer, asked of the kernel (specification
 * `01M44SZ5ZZ` §3: "private local IPC with checked OS peer identity").
 *
 * Linux: `getsockopt(fd, SOL_SOCKET, SO_PEERCRED)` — the peer's PID, UID and
 * GID as the kernel recorded them at `connect`. macOS: `getpeereid` for the
 * UID and GID, and `LOCAL_PEERPID` for the PID. Any failure is a refusal:
 * an administrator command never runs on an identity that was not read.
 */

export const ORK_PEER_UNVERIFIED = 'ORK_PEER_UNVERIFIED';

export interface PeerCredentials {
  pid: number;
  uid: number;
  gid: number;
}

/** Linux x86_64 and aarch64 (asm-generic). Other Linux ABIs number these differently and refuse. */
const SOL_SOCKET = 1;
const SO_PEERCRED = 17;
/** macOS `sys/un.h`. */
const SOL_LOCAL = 0;
const LOCAL_PEERPID = 2;

type GetSockOpt = (fd: number, level: number, name: number, value: unknown, length: unknown) => number;
type GetPeerEid = (fd: number, uid: unknown, gid: unknown) => number;

let bound: { getsockopt: GetSockOpt; getpeereid: GetPeerEid | null } | null = null;

function libc(): { getsockopt: GetSockOpt; getpeereid: GetPeerEid | null } {
  if (bound !== null) return bound;
  const name = process.platform === 'darwin' ? `libSystem.${suffix}` : `libc.${suffix}.6`;
  const lib =
    process.platform === 'darwin'
      ? dlopen(name, {
          getsockopt: { args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
          getpeereid: { args: [FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
        })
      : dlopen(name, {
          getsockopt: { args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
        });
  const symbols = lib.symbols as Record<string, unknown>;
  bound = {
    getsockopt: symbols.getsockopt as GetSockOpt,
    getpeereid: (symbols.getpeereid as GetPeerEid | undefined) ?? null,
  };
  return bound;
}

/** Read the peer credentials of a connected Unix socket descriptor. Throws `ORK_PEER_UNVERIFIED`. */
export function peerCredentials(fd: unknown): PeerCredentials {
  const fail = (why: string): never => {
    throw new OrkError(`the administrator connection's peer identity could not be verified: ${why}`, ORK_PEER_UNVERIFIED);
  };
  if (typeof fd !== 'number' || !Number.isInteger(fd) || fd < 0) return fail('no socket descriptor');
  if (process.platform === 'linux') {
    if (process.arch !== 'x64' && process.arch !== 'arm64') return fail(`unsupported Linux architecture ${process.arch}`);
    const value = new Uint8Array(12);
    const length = new Uint32Array([12]);
    const rc = libc().getsockopt(fd, SOL_SOCKET, SO_PEERCRED, ptr(value), ptr(length));
    if (rc !== 0 || length[0] !== 12) return fail('SO_PEERCRED failed');
    const view = new DataView(value.buffer);
    const creds = { pid: view.getInt32(0, true), uid: view.getUint32(4, true), gid: view.getUint32(8, true) };
    if (creds.pid <= 0) return fail('the kernel reported no peer process');
    return creds;
  }
  if (process.platform === 'darwin') {
    const { getsockopt, getpeereid } = libc();
    const uid = new Uint32Array(1);
    const gid = new Uint32Array(1);
    if (getpeereid === null || getpeereid(fd, ptr(uid), ptr(gid)) !== 0) return fail('getpeereid failed');
    const pid = new Int32Array(1);
    const length = new Uint32Array([4]);
    if (getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, ptr(pid), ptr(length)) !== 0 || pid[0]! <= 0) {
      return fail('LOCAL_PEERPID failed');
    }
    return { pid: pid[0]!, uid: uid[0]!, gid: gid[0]! };
  }
  return fail(`unsupported platform ${process.platform}`);
}
