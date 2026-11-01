import { SettingsFold } from './SettingsKit.js';

export function LocalCredentialNotice() {
  return <SettingsFold summary="登录信息如何保存">
    <p>登录信息以未加密文件保存在当前账户的专用目录，日常读取不访问钥匙串。同一账户下有读取权限的程序也可能取得这些信息。提供「记住」选项时，取消勾选则只在本次运行中使用。</p>
  </SettingsFold>;
}
