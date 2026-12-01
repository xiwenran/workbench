use std::{
    fs::File,
    mem::size_of,
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    ptr,
};
use windows_sys::Win32::{
    Foundation::{LocalFree, INVALID_HANDLE_VALUE},
    Security::{
        Authorization::{GetSecurityInfo, SE_FILE_OBJECT},
        EqualSid, GetAce, GetTokenInformation, IsWellKnownSid, TokenUser,
        WinBuiltinAdministratorsSid, WinCreatorOwnerRightsSid, WinLocalSystemSid,
        ACCESS_ALLOWED_ACE, ACE_HEADER, DACL_SECURITY_INFORMATION, INHERIT_ONLY_ACE,
        OWNER_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, PSID, TOKEN_QUERY, TOKEN_USER,
    },
    Storage::FileSystem::{
        ReOpenFile, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_DELETE,
        FILE_SHARE_READ, FILE_SHARE_WRITE, READ_CONTROL,
    },
    System::Threading::{GetCurrentProcess, OpenProcessToken},
};

const ACCESS_ALLOWED: u8 = 0;
const ACCESS_DENIED: u8 = 1;
const ERROR: &str = "保存的飞书连接目录或文件访问权限不符";

struct Descriptor(PSECURITY_DESCRIPTOR);

impl Drop for Descriptor {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { LocalFree(self.0) };
        }
    }
}

pub(in crate::backend::publishing::feishu) fn verify_windows_private(
    file: &File,
) -> Result<(), String> {
    let handle = unsafe {
        ReOpenFile(
            file.as_raw_handle(),
            READ_CONTROL,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return Err(ERROR.into());
    }
    let handle = unsafe { OwnedHandle::from_raw_handle(handle) };
    let mut token = ptr::null_mut();
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
        return Err(ERROR.into());
    }
    let token = unsafe { OwnedHandle::from_raw_handle(token) };
    let mut length = 0;
    unsafe {
        GetTokenInformation(
            token.as_raw_handle(),
            TokenUser,
            ptr::null_mut(),
            0,
            &mut length,
        )
    };
    if length < size_of::<TOKEN_USER>() as u32 || length > 4096 {
        return Err(ERROR.into());
    }
    let mut words = vec![0usize; (length as usize).div_ceil(size_of::<usize>())];
    if unsafe {
        GetTokenInformation(
            token.as_raw_handle(),
            TokenUser,
            words.as_mut_ptr().cast(),
            length,
            &mut length,
        )
    } == 0
    {
        return Err(ERROR.into());
    }
    let user = unsafe { (*words.as_ptr().cast::<TOKEN_USER>()).User.Sid };
    let mut owner = ptr::null_mut();
    let mut acl = ptr::null_mut();
    let mut descriptor = Descriptor(ptr::null_mut());
    let status = unsafe {
        GetSecurityInfo(
            handle.as_raw_handle(),
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
            &mut owner,
            ptr::null_mut(),
            &mut acl,
            ptr::null_mut(),
            &mut descriptor.0,
        )
    };
    if status != 0 || owner.is_null() || acl.is_null() || !trusted_user(owner, user) {
        return Err(ERROR.into());
    }
    for index in 0..unsafe { (*acl).AceCount } {
        let mut ace = ptr::null_mut();
        if unsafe { GetAce(acl, u32::from(index), &mut ace) } == 0 || ace.is_null() {
            return Err(ERROR.into());
        }
        let header = unsafe { &*ace.cast::<ACE_HEADER>() };
        if u32::from(header.AceFlags) & INHERIT_ONLY_ACE != 0 || header.AceType == ACCESS_DENIED {
            continue;
        }
        let sid_offset = std::mem::offset_of!(ACCESS_ALLOWED_ACE, SidStart);
        let length = usize::from(header.AceSize);
        if header.AceType != ACCESS_ALLOWED || length < sid_offset + 8 {
            return Err(ERROR.into());
        }
        let sid = unsafe { ace.cast::<u8>().add(sid_offset) };
        let count = usize::from(unsafe { *sid.add(1) });
        if count > 15 || sid_offset + 8 + count * 4 > length {
            return Err(ERROR.into());
        }
        let sid = sid.cast();
        if !trusted_user(sid, user) && unsafe { IsWellKnownSid(sid, WinCreatorOwnerRightsSid) } == 0
        {
            return Err(ERROR.into());
        }
    }
    Ok(())
}

fn trusted_user(sid: PSID, user: PSID) -> bool {
    unsafe {
        EqualSid(sid, user) != 0
            || IsWellKnownSid(sid, WinLocalSystemSid) != 0
            || IsWellKnownSid(sid, WinBuiltinAdministratorsSid) != 0
    }
}
