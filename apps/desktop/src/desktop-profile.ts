import fs from 'node:fs/promises';
import path from 'node:path';

export type DesktopChannel = 'development' | 'candidate' | 'production';
export function desktopIdentity(channel: DesktopChannel) {
  if (!['development', 'candidate', 'production'].includes(channel)) throw new Error('未知桌面通道');
  return { name: channel === 'production' ? '工作台' : channel === 'candidate' ? '工作台候选' : '工作台开发',
    appId: `com.xili.contentworkbench${channel === 'production' ? '' : `.${channel}`}` };
}

/** Build channel is an explicit CLI choice; runtime environment never selects it. */
export function desktopBuildChannel(argv: string[]): { channel: 'candidate' | 'production'; argv: string[] } {
  const values = argv.filter(value => value.startsWith('--channel='));
  if (values.length > 1) throw new Error('桌面通道只能指定一次');
  const channel = values[0]?.slice('--channel='.length) ?? 'candidate';
  if (channel !== 'candidate' && channel !== 'production') throw new Error('打包通道须为 candidate 或 production');
  return { channel, argv: argv.filter(value => !value.startsWith('--channel=')) };
}

export interface DesktopBuildInfo { channel?: unknown; runId?: unknown; protection?: unknown }
export interface DesktopProfile {
  channel: DesktopChannel; name: string; appId: string;
  userData: string; sessionData: string; appData: string; codexHome: string; projectsRoot: string; serviceHome: string;
}
interface ProfileInput {
  isPackaged: boolean; buildInfo?: DesktopBuildInfo;
  home: string; systemAppData: string; documents: string; platform: string;
  /** Already validated by the existing protection-check-root contract. */
  protectionCheckRoot?: string;
}

function normalized(value: string) {
  if (!path.isAbsolute(value) || path.resolve(value) !== value || value === path.parse(value).root) throw new Error('桌面数据目录须为具体的规范绝对路径');
  return value;
}
function overlaps(left: string, right: string) {
  // Case folding also protects aliases on the usual case-insensitive macOS volume.
  const a = left.toLowerCase(), b = right.toLowerCase();
  return a === b || a.startsWith(b + path.sep) || b.startsWith(a + path.sep);
}
async function canonicalFuture(value: string): Promise<string> {
  try { return await fs.realpath(value); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const parent = path.dirname(value);
    if (parent === value) throw error;
    return path.join(await canonicalFuture(parent), path.basename(value));
  }
}

/** Validates every path before creating anything; no production data is opened. */
export async function prepareDesktopProfile(input: ProfileInput): Promise<DesktopProfile> {
  for (const value of [input.home, input.systemAppData, input.documents]) normalized(value);
  let channel: DesktopChannel = 'development';
  if (input.isPackaged) {
    const fixed = input.buildInfo?.channel;
    if (fixed !== 'candidate' && fixed !== 'production') throw new Error('桌面包缺少固定通道，请重新构建');
    channel = fixed;
  }
  if (input.protectionCheckRoot && (channel !== 'candidate' || input.buildInfo?.protection !== 'phase1')) throw new Error('隔离检查仅适用于保护候选包');
  const production = {
    userData: path.join(input.systemAppData, '工作台'),
    appData: input.platform === 'darwin' ? path.join(input.home, '.config/content-workbench') : path.join(input.systemAppData, 'content-workbench'),
    projectsRoot: path.join(input.documents, '内容工作台'),
  };
  const identity = desktopIdentity(channel);
  const base = input.protectionCheckRoot ? normalized(input.protectionCheckRoot) : path.join(input.systemAppData, identity.name);
  const profile: DesktopProfile = { channel, ...identity,
    userData: channel === 'production' ? production.userData : input.protectionCheckRoot ? path.join(base, 'userData') : base,
    sessionData: channel === 'production' ? production.userData : path.join(base, 'sessionData'),
    appData: channel === 'production' ? production.appData : path.join(base, 'appData'),
    codexHome: '',
    serviceHome: channel === 'production' ? input.home : path.join(base, 'home'),
    projectsRoot: channel === 'production' ? production.projectsRoot : path.join(base, 'projects'),
  };
  profile.codexHome = path.join(profile.appData, 'codex');
  if (channel === 'production') return profile;
  const targets = [...new Set([base, profile.userData, profile.sessionData, profile.appData, profile.codexHome, profile.projectsRoot,
    profile.serviceHome, path.join(profile.serviceHome, '.config'), path.join(profile.serviceHome, 'AppData/Roaming'), path.join(profile.serviceHome, 'AppData/Local')])];
  const formal = Object.values(production);
  const canonicalFormal = await Promise.all(formal.map(canonicalFuture));
  for (const target of targets) {
    normalized(target);
    const canonical = await canonicalFuture(target);
    if (formal.some(value => overlaps(target, value)) || canonicalFormal.some(value => overlaps(canonical, value))) throw new Error('隔离目录与正式数据目录重叠');
    if (canonical !== target) throw new Error('隔离目录不能包含符号链接或目录别名');
  }
  for (const target of targets) {
    await fs.mkdir(target, { recursive: true });
    if (await fs.realpath(target) !== target) throw new Error('隔离目录不能包含符号链接或目录别名');
  }
  return profile;
}

export function applyDesktopProfile(app: { setName(name: string): void; setPath(name: 'userData' | 'sessionData', value: string): void; setAppUserModelId?(id: string): void }, profile: DesktopProfile) {
  app.setName(profile.name);
  app.setPath('userData', profile.userData);
  app.setPath('sessionData', profile.sessionData);
  app.setAppUserModelId?.(profile.appId);
}

export function desktopServiceEnvironment(profile: DesktopProfile, inherited: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (profile.channel === 'production') return { ...inherited };
  const environment: NodeJS.ProcessEnv = {};
  const allowed = /^(?:PATH|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|TMP|TEMP|TMPDIR|LANG|LC_[A-Z_]+|TZ)$/i;
  for (const [key, value] of Object.entries(inherited)) if (allowed.test(key)) environment[key] = value;
  return { ...environment, HOME: profile.serviceHome, USERPROFILE: profile.serviceHome,
    XDG_CONFIG_HOME: path.join(profile.serviceHome, '.config'),
    APPDATA: path.join(profile.serviceHome, 'AppData/Roaming'), LOCALAPPDATA: path.join(profile.serviceHome, 'AppData/Local') };
}
