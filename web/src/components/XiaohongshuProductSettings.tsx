import { useEffect, useState } from "react";
import { LocalCredentialNotice } from './LocalCredentialNotice.js';
import { SettingsActions, SettingsCard, SettingsRow } from "./SettingsKit.js";
import { xiaohongshuProductApi, type ProductSettings, type ProductSecretName } from "../lib/xiaohongshu-product-api.js";

export function XiaohongshuProductSettings({ part }: { part?: "baidu" | "shop" } = {}) {
  const [settings, setSettings] = useState<ProductSettings | null>(null);
  const [secrets, setSecrets] = useState<Record<ProductSecretName, string>>({ mcpToken: "", baiduAccessToken: "", feishuAppSecret: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let current = true; setError("");
    void xiaohongshuProductApi.settings().then(value => { if (current) setSettings(value); }).catch(reason => { if (current) setError(reason instanceof Error ? reason.message : String(reason)); });
    return () => { current = false; };
  }, [revision]);
  async function run(action: () => Promise<void>) {
    setBusy(true); setError(""); setMessage("");
    try { await action(); } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  }
  async function save() {
    if (!settings) return;
    await run(async () => {
      const value = await xiaohongshuProductApi.updateSettings({ mcp: { url: settings.mcp.url }, upload: { clientId: settings.upload.clientId }, qianfan: settings.qianfan, feishu: settings.feishu });
      setSettings(value); setMessage("设置已保存");
    });
  }
  async function secret(name: ProductSecretName, clear = false) {
    const value = clear ? null : secrets[name];
    if (!clear && !value?.trim()) return;
    await run(async () => {
      await xiaohongshuProductApi.setSecret(name, value);
      setSecrets(previous => ({ ...previous, [name]: "" }));
      setMessage(clear ? "凭据已清除" : "凭据已保存");
      setSettings(await xiaohongshuProductApi.settings());
    });
  }
  async function check(target: "mcp" | "upload" | "qianfan") {
    await run(async () => {
      const result = await xiaohongshuProductApi.check(target);
      setMessage(result.message);
    });
  }
  function secretField(name: ProductSecretName, label: string, configured?: boolean) {
    const disabled = busy || !settings?.capabilities.secretStorage;
    return <SettingsRow label={label}>
      <div className="sc-inline sc-secret">
        <input type="password" autoComplete="new-password" aria-label={label} value={secrets[name]} disabled={disabled} placeholder={configured ? "已配置，填写可替换" : "未配置"} onChange={event => setSecrets(previous => ({ ...previous, [name]: event.target.value }))} />
        <button type="button" className="ghost-button" aria-label={`保存${label}`} disabled={disabled || !secrets[name].trim()} onClick={() => void secret(name)}>保存</button><button type="button" className="ghost-button sc__danger" aria-label={`清除${label}`} disabled={disabled} onClick={() => void secret(name, true)}>清除</button>
      </div>
    </SettingsRow>;
  }
  return <div className="xhs-product-settings settings-page-stack" aria-label="小红书商品设置">
    <LocalCredentialNotice />
    {error && <p className="sc__alert" role="alert">{error}</p>}
    {message && <p className="sc__hint" role="status">{message}</p>}
    {!settings ? <p className="sc__hint">{error ? <button type="button" className="ghost-button" onClick={() => setRevision(value => value + 1)}>重新读取设置</button> : "正在读取设置…"}</p> : <>
      {!settings.capabilities.secretStorage && <p className="sc__alert">当前环境无法保存凭据，请在桌面版设置。</p>}
      <fieldset disabled={busy} className="settings-page-stack">
        {part !== "shop" && <SettingsCard title="百度网盘" description="读取商品资料并上传成品图片。">
          <SettingsRow label="资料连接地址"><input type="url" aria-label="资料连接地址" value={settings.mcp.url} onChange={event => setSettings({ ...settings, mcp: { ...settings.mcp, url: event.target.value } })} /></SettingsRow>
          {secretField("mcpToken", "连接凭据", settings.mcp.tokenConfigured)}
          <SettingsRow label="上传应用 ID"><input aria-label="上传应用 ID" value={settings.upload.clientId} onChange={event => setSettings({ ...settings, upload: { ...settings.upload, clientId: event.target.value } })} /></SettingsRow>
          {secretField("baiduAccessToken", "上传凭据", settings.upload.accessTokenConfigured)}
          <SettingsActions><button type="button" className="ghost-button" onClick={() => void check("mcp")}>检查资料连接</button><button type="button" className="ghost-button" onClick={() => void check("upload")}>检查上传连接</button></SettingsActions>
        </SettingsCard>}
        {part !== "baidu" && <>
        <SettingsCard title="商品上传店铺">
          <SettingsRow label="店铺名称"><input aria-label="店铺名称" value={settings.qianfan.shopName} onChange={event => setSettings({ ...settings, qianfan: { ...settings.qianfan, shopName: event.target.value } })} /></SettingsRow>
          <SettingsRow label="窗口 ID"><input aria-label="窗口 ID" value={settings.qianfan.windowId} onChange={event => setSettings({ ...settings, qianfan: { ...settings.qianfan, windowId: event.target.value } })} /></SettingsRow>
          <SettingsRow label="比特接口地址"><input type="url" aria-label="浏览器连接地址" value={settings.qianfan.bitBrowserUrl} onChange={event => setSettings({ ...settings, qianfan: { ...settings.qianfan, bitBrowserUrl: event.target.value } })} /></SettingsRow>
          <SettingsActions><button type="button" className="ghost-button" onClick={() => void check("qianfan")}>检查浏览器连接</button></SettingsActions>
        </SettingsCard>
        <SettingsCard title="飞书商品资料" description="商品与规格表的来源。">
          <SettingsRow label="应用 ID"><input aria-label="应用 ID" value={settings.feishu.appId} onChange={event => setSettings({ ...settings, feishu: { ...settings.feishu, appId: event.target.value } })} /></SettingsRow>
          {secretField("feishuAppSecret", "应用密钥")}
          <SettingsRow label="多维表格 ID"><input aria-label="多维表格 ID" value={settings.feishu.appToken} onChange={event => setSettings({ ...settings, feishu: { ...settings.feishu, appToken: event.target.value } })} /></SettingsRow>
          <SettingsRow label="商品表 ID"><input aria-label="商品表 ID" value={settings.feishu.productTableId} onChange={event => setSettings({ ...settings, feishu: { ...settings.feishu, productTableId: event.target.value } })} /></SettingsRow>
          <SettingsRow label="规格表 ID"><input aria-label="规格表 ID" value={settings.feishu.skuTableId} onChange={event => setSettings({ ...settings, feishu: { ...settings.feishu, skuTableId: event.target.value } })} /></SettingsRow>
        </SettingsCard></>}
        <div className="sc-savebar"><button type="button" className="primary-button" onClick={() => void save()}>保存设置</button></div>
      </fieldset>
    </>}
  </div>;
}
