import { spawn } from 'node:child_process';
import fs, { type FileHandle } from 'node:fs/promises';
import { Stats, type BigIntStats } from 'node:fs';

/** Node/libuv's Windows identity domain: volume DWORD + unsigned file-index QWORD. */
export interface StorageIdentity { dev: number; ino: number; win32?: readonly [string, string] }
export type StorageStat = Stats & StorageIdentity;
export function windowsStat(exact: BigIntStats): StorageStat {
  // Keep ordinary metadata usable by existing consumers, while retaining both
  // identity integers before any number conversion. One native stat supplies all.
  const stat = Object.assign(Object.create(Stats.prototype), Object.fromEntries(Object.entries(exact).map(([key, value]) => [key, typeof value === 'bigint' ? Number(value) : value]))) as StorageStat;
  for (const prefix of ['atime', 'mtime', 'ctime', 'birthtime'] as const) {
    const ns = exact[`${prefix}Ns`];
    stat[`${prefix}Ms`] = Number(ns / 1_000_000_000n) * 1000 + Number(ns % 1_000_000_000n) / 1_000_000;
  }
  stat.win32 = [String(exact.dev), String(exact.ino)]; return stat;
}
export async function storageLstat(file: string): Promise<StorageStat> {
  return process.platform === 'win32' ? windowsStat(await fs.lstat(file, { bigint: true })) : fs.lstat(file);
}
export async function storageFstat(file: FileHandle): Promise<StorageStat> {
  return process.platform === 'win32' ? windowsStat(await file.stat({ bigint: true })) : file.stat();
}
export function storageIdentity(stat: StorageIdentity): StorageIdentity { return { dev: stat.dev, ino: stat.ino, ...(stat.win32 ? { win32: stat.win32 } : {}) }; }
export function storageIdentityPair(stat: StorageIdentity): readonly [number, number] | readonly [string, string] {
  if (stat.win32) return stat.win32;
  if (process.platform === 'win32') throw new Error('Windows 文件身份缺少精确记录，请重新选择知识库并预览');
  return [stat.dev, stat.ino];
}
export function sameStorageIdentity(a: StorageIdentity, b: StorageIdentity): boolean {
  if (a.win32 || b.win32 || process.platform === 'win32') return !!a.win32 && !!b.win32 && a.win32[0] === b.win32[0] && a.win32[1] === b.win32[1];
  return a.dev === b.dev && a.ino === b.ino;
}
export function validStorageIdentity(value: unknown): value is StorageIdentity {
  const v = value as StorageIdentity | null;
  if (!v || typeof v !== 'object') return false;
  if (v.win32 !== undefined) return Array.isArray(v.win32) && v.win32.length === 2 && v.win32.every(n => typeof n === 'string' && /^(0|[1-9][0-9]*)$/.test(n)) && BigInt(v.win32[0]) <= 0xffffffffn && BigInt(v.win32[1]) <= 0xffffffffffffffffn && Number.isInteger(v.dev) && Number.isInteger(v.ino);
  // Legacy Windows entries may be displayed/reselected, but sameStorageIdentity
  // never authorizes them; their rounded numbers are not converted back to IDs.
  return process.platform === 'win32' ? Number.isInteger(v.dev) && Number.isInteger(v.ino) : Number.isSafeInteger(v.dev) && Number.isSafeInteger(v.ino);
}
/** Old Windows number-only records are displayable, never usable as bindings. */
export function currentStorageIdentity(value: unknown): value is StorageIdentity { return validStorageIdentity(value) && (process.platform !== 'win32' || !!value.win32); }

/** Windows child processes need SystemRoot to load the bundled interpreter's DLLs. */
export const safeIOEnvironment = () => ({ PYTHONDONTWRITEBYTECODE: '1', ...(process.platform === 'win32' && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) });

// Kept in the server bundle: no mutable external helper path or inherited Unix FD.
// Directory handles deny delete sharing for their entire lifetime, including all
// ancestors. File rename uses the verified source HANDLE, never a source pathname.
export const WINDOWS_SAFE_IO = String.raw`
import os,sys,json,ctypes,hashlib,base64,uuid
if os.name!='nt': raise RuntimeError('windows_required')
import msvcrt
from ctypes import wintypes as W
k=ctypes.WinDLL('kernel32',use_last_error=True)
k.CreateFileW.argtypes=[W.LPCWSTR,W.DWORD,W.DWORD,ctypes.c_void_p,W.DWORD,W.DWORD,W.HANDLE]; k.CreateFileW.restype=W.HANDLE
k.CloseHandle.argtypes=[W.HANDLE]; k.CloseHandle.restype=W.BOOL
class INFO(ctypes.Structure):
 _fields_=[('attributes',W.DWORD),('created',W.FILETIME),('accessed',W.FILETIME),('written',W.FILETIME),('volume',W.DWORD),('sizeHigh',W.DWORD),('sizeLow',W.DWORD),('links',W.DWORD),('indexHigh',W.DWORD),('indexLow',W.DWORD)]
k.GetFileInformationByHandle.argtypes=[W.HANDLE,ctypes.POINTER(INFO)]; k.GetFileInformationByHandle.restype=W.BOOL
k.SetFileInformationByHandle.argtypes=[W.HANDLE,ctypes.c_int,ctypes.c_void_p,W.DWORD]; k.SetFileInformationByHandle.restype=W.BOOL
k.FlushFileBuffers.argtypes=[W.HANDLE]; k.FlushFileBuffers.restype=W.BOOL
k.GetVolumePathNameW.argtypes=[W.LPCWSTR,W.LPWSTR,W.DWORD]; k.GetVolumePathNameW.restype=W.BOOL
k.GetVolumeInformationW.argtypes=[W.LPCWSTR,W.LPWSTR,W.DWORD,ctypes.POINTER(W.DWORD),ctypes.POINTER(W.DWORD),ctypes.POINTER(W.DWORD),W.LPWSTR,W.DWORD]; k.GetVolumeInformationW.restype=W.BOOL
k.GetDriveTypeW.argtypes=[W.LPCWSTR]; k.GetDriveTypeW.restype=W.UINT
k.GetFinalPathNameByHandleW.argtypes=[W.HANDLE,W.LPWSTR,W.DWORD,W.DWORD]; k.GetFinalPathNameByHandleW.restype=W.DWORD
class RENAME(ctypes.Structure):
 _fields_=[('replace',W.BOOL),('root',W.HANDLE),('length',W.DWORD),('name',W.WCHAR*1)]
def error(): raise ctypes.WinError(ctypes.get_last_error())
def info(h):
 i=INFO()
 if not k.GetFileInformationByHandle(h,ctypes.byref(i)): error()
 if i.attributes & 0x400: raise ValueError('reparse_point')
 return i
def canonical(p):
 if not isinstance(p,str) or not os.path.isabs(p) or p.startswith(('\\\\','\\?\\')): raise ValueError('absolute_local_path_required')
 p=os.path.normpath(p)
 for part in p.split('\\')[1:] if os.path.dirname(p)!=p else []:
  if not part or part in ('.','..') or ':' in part or part.endswith((' ','.')): raise ValueError('unsafe_path_component')
 return p
def name(n):
 if not isinstance(n,str) or not n or any(c in n for c in '/\\:\x00') or n in ('.','..') or n.endswith((' ','.')): raise ValueError('invalid_name')
 if n.split('.')[0].upper() in ['CON','PRN','AUX','NUL']+['COM'+str(i) for i in range(1,10)]+['LPT'+str(i) for i in range(1,10)]: raise ValueError('reserved_name')
 return n
def identity(fd, expected):
 s=os.fstat(fd)
 if expected is not None and native_identity(msvcrt.get_osfhandle(fd))!=expected: raise ValueError('identity_changed')
 return s
def native_identity(h):
 i=info(h); return [str(i.volume),str(i.indexHigh<<32|i.indexLow)]
class Pins:
 def __init__(self): self.handles=[]; self.paths={}
 def directory(self,p,expected=None):
  p=canonical(p)
  if p not in self.paths:
   parent=os.path.dirname(p)
   if parent!=p: self.directory(parent)
   h=k.CreateFileW(p,0x80,3,None,3,0x02200000,None)
   if h==W.HANDLE(-1).value: error()
   self.handles.append(h); i=info(h)
   if not i.attributes & 0x10: raise ValueError('not_directory')
   # Check the selected pathname against the handle identity while ancestors are pinned.
   st=os.stat(p,follow_symlinks=False)
   if st.st_ino != (i.indexHigh<<32 | i.indexLow): raise ValueError('directory_changed')
   self.paths[p]=h
  if expected is not None:
   if native_identity(self.paths[p])!=expected: raise ValueError('parent_changed')
  return p
 def close(self):
  for h in reversed(self.handles): k.CloseHandle(h)
def file(p,expected=None,delete=False,replaceable=False,create=False):
 access=0x80000000 | (0x40000000 if create else 0) | (0x10000 if delete else 0)
 h=k.CreateFileW(p,access,5 if replaceable else 1,None,1 if create else 3,0x00200000,None)
 if h==W.HANDLE(-1).value: error()
 try:
  i=info(h)
  if i.attributes & 0x10 or i.links!=1: raise ValueError('not_independent_file')
  fd=msvcrt.open_osfhandle(h,os.O_BINARY | (os.O_RDWR if create else os.O_RDONLY)); h=None
  try: identity(fd,expected)
  except: os.close(fd); raise
  return fd
 finally:
  if h is not None: k.CloseHandle(h)
def read(fd,limit):
 os.lseek(fd,0,0); b=b''
 while len(b)<=limit:
  c=os.read(fd,min(65536,limit+1-len(b)))
  if not c: break
  b+=c
 if len(b)>limit: raise ValueError('too_large')
 return b
def locked(fd):
 os.lseek(fd,0,0); msvcrt.locking(fd,msvcrt.LK_NBLCK,1)
def rename(fd,target):
 target=canonical(target); raw=target.encode('utf-16-le')
 # Win32's DOS-path conversion consumes a NUL-terminated WCHAR string even
 # though FileNameLength excludes its terminator. Keep both contracts valid.
 buf=ctypes.create_string_buffer(max(ctypes.sizeof(RENAME),RENAME.name.offset+len(raw)+2)); r=RENAME.from_buffer(buf)
 r.replace=False; r.root=None; r.length=len(raw)
 ctypes.memmove(ctypes.addressof(buf)+RENAME.name.offset,raw,len(raw))
 if not k.SetFileInformationByHandle(msvcrt.get_osfhandle(fd),3,buf,len(buf)): error()
 actual=ctypes.create_unicode_buffer(32768)
 size=k.GetFinalPathNameByHandleW(msvcrt.get_osfhandle(fd),actual,len(actual),0)
 if not size or size>=len(actual): error()
 final=actual.value
 if final.startswith('\\\\?\\'): final=final[4:]
 if os.path.normcase(os.path.normpath(final))!=os.path.normcase(target): raise ValueError('rename_destination_unverified')
def digest(b): return hashlib.sha256(b).hexdigest()
def checked(fd,p,expected,before,limit):
 identity(fd,expected); b=read(fd,limit)
 current=os.stat(p,follow_symlinks=False); opened=os.fstat(fd)
 if (current.st_dev,current.st_ino)!=(opened.st_dev,opened.st_ino) or digest(b)!=before: raise ValueError('source_changed')
 return b
def output(v): print(json.dumps(v,ensure_ascii=False),flush=True)
def transaction_write(target,data,p,limit,disposition=3,expected_digest=False):
 # TxF is deliberately limited to local transaction-capable NTFS. There is no
 # pathname-replace fallback: it cannot compare-and-swap an existing file ID.
 volume=ctypes.create_unicode_buffer(32768)
 if not k.GetVolumePathNameW(os.path.dirname(target),volume,len(volume)): error()
 flags=W.DWORD(); fsname=ctypes.create_unicode_buffer(64)
 if not k.GetVolumeInformationW(volume.value,None,0,None,None,ctypes.byref(flags),fsname,len(fsname)): error()
 if k.GetDriveTypeW(volume.value) not in (2,3) or fsname.value.upper()!='NTFS' or not flags.value & 0x00200000:
  raise RuntimeError('Windows安全写入仅支持启用文件事务的本地NTFS目录，不支持此卷；原文件未写入')
 try:
  tm=ctypes.WinDLL('ktmw32',use_last_error=True)
  create=k.CreateFileTransactedW
  tm.CreateTransaction.argtypes=[ctypes.c_void_p,ctypes.c_void_p,W.DWORD,W.DWORD,W.DWORD,W.DWORD,W.LPWSTR]; tm.CreateTransaction.restype=W.HANDLE
  tm.CommitTransaction.argtypes=[W.HANDLE]; tm.CommitTransaction.restype=W.BOOL
  tm.RollbackTransaction.argtypes=[W.HANDLE]; tm.RollbackTransaction.restype=W.BOOL
  create.argtypes=[W.LPCWSTR,W.DWORD,W.DWORD,ctypes.c_void_p,W.DWORD,W.DWORD,W.HANDLE,W.HANDLE,ctypes.c_void_p,ctypes.c_void_p]; create.restype=W.HANDLE
 except (AttributeError,OSError) as e: raise RuntimeError('当前Windows缺少安全文件事务支持；原文件未写入') from e
 tx=tm.CreateTransaction(None,None,0,0,0,12000,'Workbench safe file commit')
 if tx==W.HANDLE(-1).value: error()
 fd=None; committed=False
 try:
  # Deny write/delete sharing while validating and modifying this exact object.
  h=create(target,0xC0000000,1,None,disposition,0x00200000,None,tx,None,None)
  if h==W.HANDLE(-1).value: error()
  try:
   i=info(h)
   if i.attributes & 0x10 or i.links!=1: raise ValueError('not_independent_file')
   if i.attributes & 0x4000: raise RuntimeError('Windows安全文件事务不支持EFS加密文件；原文件未写入')
   fd=msvcrt.open_osfhandle(h,os.O_BINARY|os.O_RDWR); h=None
  finally:
   if h is not None: k.CloseHandle(h)
  identity(fd,p.get('identity')); locked(fd)
  if expected_digest:
   before=read(fd,limit)
   if digest(before)!=p.get('before'): raise ValueError('source_changed')
  if len(data)>limit: raise ValueError('too_large')
  os.lseek(fd,0,0); offset=0
  while offset<len(data):
   count=os.write(fd,data[offset:offset+65536])
   if count<=0: raise OSError('transaction_write_incomplete')
   offset+=count
  os.ftruncate(fd,len(data))
  if not k.FlushFileBuffers(msvcrt.get_osfhandle(fd)): error()
  # Closing the file releases the sharing/byte locks. The transaction's own
  # write dependency must now reject all outside swaps until commit/rollback.
  committed_identity=native_identity(msvcrt.get_osfhandle(fd))
  os.close(fd); fd=None
  if p.get('pauseBeforeCommit'):
   output({'validated':True})
   if sys.stdin.readline().strip()!='commit': raise ValueError('commit_aborted')
  output({'committing':True})
  if not tm.CommitTransaction(tx): error()
  committed=True
  return {'ok':True,'sha256':digest(data),'identity':committed_identity,'durability':'ntfs_transaction_commit'}
 finally:
  if fd is not None: os.close(fd)
  rollback_error=None
  if not committed and not tm.RollbackTransaction(tx): rollback_error=ctypes.WinError(ctypes.get_last_error())
  k.CloseHandle(tx)
  if rollback_error is not None: raise RuntimeError('文件事务回滚结果未确认，请核对原文件，勿重复提交：'+str(rollback_error))
def execute(p):
 pins=Pins(); fds=[]
 try:
  op=p['operation']; limit=p.get('limit',1048576)
  if op=='identity_diagnostic':
   parent=pins.directory(p['parent']); st=os.stat(parent,follow_symlinks=False); h=pins.paths[parent]; i=info(h)
   class IDINFO(ctypes.Structure):
    _fields_=[('volume',ctypes.c_ulonglong),('fileId',ctypes.c_ubyte*16)]
   getid=k.GetFileInformationByHandleEx; getid.argtypes=[W.HANDLE,ctypes.c_int,ctypes.c_void_p,W.DWORD]; getid.restype=W.BOOL
   fi=IDINFO()
   if not getid(h,18,ctypes.byref(fi),ctypes.sizeof(fi)): error()
   return {'pythonStat':[str(st.st_dev),str(st.st_ino)],'win32Info':[str(i.volume),str(i.indexHigh<<32|i.indexLow)],'win32FileIdInfo':[str(fi.volume),str(int.from_bytes(bytes(fi.fileId),'little'))]}
  if op=='feedback':
   parent=pins.directory(p['parent']); directory=os.path.join(parent,'operations-feedback')
   if p['action']=='write':
    try: os.mkdir(directory)
    except FileExistsError: pass
   if not os.path.lexists(directory): return {'found':False}
   pins.directory(directory); target=os.path.join(directory,'state.json')
   if p['action']=='write':
    lockpath=os.path.join(directory,'.write.lock')
    try: lock=file(lockpath,create=True)
    except FileExistsError: lock=file(lockpath)
    fds.append(lock); locked(lock)
   source=None
   try: source=file(target,replaceable=p['action']=='write'); fds.append(source)
   except FileNotFoundError: pass
   content=read(source,os.fstat(source).st_size) if source is not None else None
   before=digest(content) if content is not None else None
   if p['action']=='read': return {'found':content is not None,'content':content.decode('utf-8') if content is not None else None,'digest':before}
   if before!=p.get('expected'): raise ValueError('记录已被另一处更新')
   data=p['content'].encode('utf-8')
   limit=max(len(data),len(content) if content is not None else 0)
   if source is not None: os.close(source); fds.remove(source)
   # Revalidate expected content inside the transaction, not a stale outer read.
   transaction_write(target,data,{**p,'before':before},limit,3 if content is not None else 1,content is not None)
   return {'written':True}
  parent=pins.directory(p['parent'],p.get('parentIdentity')); target=os.path.join(parent,name(p['name']))
  if 'root' in p:
   root=pins.directory(p['root'],p.get('rootIdentity'))
   if os.path.commonpath([root,parent])!=root: raise ValueError('outside_root')
  if op=='inspect': return {'ok':True}
  if op=='durable_record':
   data=base64.b64decode(p['content'],validate=True)
   return transaction_write(target,data,p,limit,1 if p.get('first') else 4)
  if op=='replace':
   data=base64.b64decode(p['content'],validate=True)
   return transaction_write(target,data,p,limit,3,True)
  if op=='read':
   fd=file(target,p.get('identity'),replaceable=True); fds.append(fd); locked(fd)
   before=os.fstat(fd); data=read(fd,limit); after=os.fstat(fd)
   current=os.stat(target,follow_symlinks=False)
   if (current.st_dev,current.st_ino)!=(after.st_dev,after.st_ino) or (before.st_size,before.st_mtime_ns,before.st_ctime_ns)!=(after.st_size,after.st_mtime_ns,after.st_ctime_ns): raise ValueError('source_changed')
   return {'ok':True,'content':base64.b64encode(data).decode('ascii'),'identity':native_identity(msvcrt.get_osfhandle(fd))}
  if op=='copy':
   sp=pins.directory(p['sourceParent'],p.get('sourceParentIdentity')); source=os.path.join(sp,name(p['sourceName']))
   sr=pins.directory(p['sourceRoot'],p.get('sourceRootIdentity'))
   if os.path.commonpath([sr,sp])!=sr: raise ValueError('outside_source_root')
   fd=file(source,p['identity']); fds.append(fd); locked(fd); data=checked(fd,source,p['identity'],p['before'],limit)
   temporary=os.path.join(parent,'.attachment-'+str(uuid.uuid4())+'.tmp'); out=file(temporary,delete=True,create=True); fds.append(out)
   with os.fdopen(os.dup(out),'wb') as w: w.write(data); w.flush(); os.fsync(w.fileno())
   rename(out,target); return {'ok':True,'sha256':digest(data)}
  fd=file(target,p.get('identity'),delete=op=='move'); fds.append(fd)
  if op!='move': locked(fd)
  checked(fd,target,p.get('identity'),p['before'],limit)
  if op=='move':
   dest=pins.directory(p['destinationParent'],p['destinationParentIdentity'])
   if os.path.commonpath([root,dest])!=root: raise ValueError('outside_root')
   if os.fstat(fd).st_dev!=os.stat(dest).st_dev: raise ValueError('cross_volume')
   output({'validated':True})
   if sys.stdin.readline().strip()!='commit': raise ValueError('commit_required')
   locked(fd)
   checked(fd,target,p.get('identity'),p['before'],limit)
   output({'committing':True}); rename(fd,os.path.join(dest,name(p['destinationName'])))
   return {'ok':True}
  raise ValueError('unknown_operation')
 finally:
  for fd in reversed(fds): os.close(fd)
  pins.close()
if __name__=='__main__':
 try: output(execute(json.loads(sys.stdin.readline())))
 except Exception as e:
  output({'ok':False,'reason':str(e),'result':'unverified'}); sys.exit(2)
`;

export async function windowsSafeIO(python: string, input: object, options: { validated?: () => Promise<void>; started?: () => void; maxOutput?: number } = {}): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const child = spawn(python, ['-I', '-B', '-X', 'utf8', '-c', WINDOWS_SAFE_IO], { stdio: ['pipe', 'pipe', 'pipe'], env: safeIOEnvironment(), timeout: 15000 });
    child.stdout!.setEncoding('utf8');
    let output = '', failure = '', pending = '', final: Record<string, unknown> | undefined, validationError: unknown;
    child.stdout!.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8'); pending += chunk.toString('utf8');
      if (output.length > (options.maxOutput ?? 4096)) { child.kill(); return; }
      while (pending.includes('\n')) {
        const index = pending.indexOf('\n'), line = pending.slice(0, index); pending = pending.slice(index + 1);
        try {
          const result = JSON.parse(line) as Record<string, unknown>;
          if (result.validated) void Promise.resolve().then(() => options.validated?.()).then(() => child.stdin!.end('commit\n'), error => { validationError = error; child.stdin!.end('abort\n'); });
          else if (result.committing) options.started?.(); else final = result;
        } catch { child.kill(); }
      }
    });
    child.stderr!.on('data', chunk => { if (failure.length < 4096) failure += String(chunk); });
    child.stdin!.on('error', () => { /* close determines ambiguous outcome */ }); child.once('error', reject);
    child.once('close', code => { if (validationError) reject(validationError); else if (code !== 0 || !final) reject(new Error(typeof final?.reason === 'string' ? final.reason : failure || 'Windows 文件操作结果未核对，请勿重复提交')); else resolve(final); });
    const payload = { ...input, pauseBeforeCommit: Boolean(options.validated) };
    if (options.validated) child.stdin!.write(JSON.stringify(payload) + '\n'); else child.stdin!.end(JSON.stringify(payload) + '\n');
  });
}
