import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const VALID_CHANNELS = new Set(['production', 'candidate', 'development']);

export function defaultAppDataCandidates(platform = process.platform, env = process.env, homeDir = os.homedir(), channel = 'production') {
  const candidates = [];
  if (env.WORKBENCH_APP_DATA && env.WORKBENCH_APP_DATA.trim()) {
    candidates.push(path.resolve(env.WORKBENCH_APP_DATA.trim()));
  }
  if (platform === 'darwin') {
    if (channel === 'candidate') {
      candidates.push(path.join(homeDir, 'Library', 'Application Support', 'com.xili.contentworkbench.tauri-candidate', 'appData'));
      candidates.push(path.join(homeDir, 'Library', 'Application Support', 'com.xili.contentworkbench.tauri-candidate'));
      candidates.push(path.join(homeDir, '.config', 'content-workbench-candidate'));
    }
    candidates.push(path.join(homeDir, 'Library', 'Application Support', 'com.xili.contentworkbench'));
    candidates.push(path.join(homeDir, '.config', 'content-workbench'));
  } else if (platform === 'win32') {
    const localAppDataBase = env.LOCALAPPDATA && env.LOCALAPPDATA.trim()
      ? env.LOCALAPPDATA.trim()
      : path.join(homeDir, 'AppData', 'Local');
    const appDataBase = env.APPDATA && env.APPDATA.trim()
      ? env.APPDATA.trim()
      : path.join(homeDir, 'AppData', 'Roaming');
    if (channel === 'candidate') {
      candidates.push(path.join(localAppDataBase, 'com.xili.contentworkbench.tauri-candidate', 'appData'));
      candidates.push(path.join(homeDir, 'AppData', 'Local', 'com.xili.contentworkbench.tauri-candidate', 'appData'));
      candidates.push(path.join(appDataBase, 'com.xili.contentworkbench.tauri-candidate', 'appData'));
      candidates.push(path.join(appDataBase, 'content-workbench-candidate'));
    }
    candidates.push(path.join(appDataBase, 'content-workbench'));
    candidates.push(path.join(homeDir, 'AppData', 'Roaming', 'content-workbench'));
  } else {
    const xdgBase = env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.trim()
      ? env.XDG_CONFIG_HOME.trim()
      : path.join(homeDir, '.config');
    if (channel === 'candidate') {
      candidates.push(path.join(xdgBase, 'content-workbench-candidate'));
    }
    candidates.push(path.join(xdgBase, 'content-workbench'));
    candidates.push(path.join(homeDir, '.config', 'content-workbench'));
  }
  return [...new Set(candidates)];
}

export async function bridgeFilePathForChannel(channel = 'production', appData = '') {
  if (!VALID_CHANNELS.has(channel)) throw new Error('工作台通道无效，仅支持 production、candidate 或 development');
  const roots = appData && appData.trim()
    ? [path.resolve(appData.trim())]
    : defaultAppDataCandidates(process.platform, process.env, os.homedir(), channel);
  for (const root of roots) {
    const candidate = path.join(root, 'bridge', `${channel}.json`);
    const stat = await fs.lstat(candidate).catch(() => null);
    if (stat?.isFile()) return candidate;
  }
  return path.join(roots[0], 'bridge', `${channel}.json`);
}

export async function socketPathForChannel(channel = 'production', appData = '') {
  return bridgeFilePathForChannel(channel, appData);
}

export function assertBridgePidAlive(pid) {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error?.code === 'ESRCH') {
      throw new Error(`检测到上次异常退出的残留握手文件（PID ${pid} 已不存在），请重新启动工作台或无头服务`);
    }
    // EPERM 表示目标进程仍在运行但当前权限受限，放行后续回环握手
  }
}

export async function readBridgeDescriptor(bridgePath) {
  const dirPath = path.dirname(bridgePath);
  const directory = await fs.lstat(dirPath);
  const fileInfo = await fs.lstat(bridgePath);
  if (!directory.isDirectory() || directory.isSymbolicLink() || !fileInfo.isFile() || fileInfo.isSymbolicLink()) {
    throw new Error('工作台本地桥握手文件状态无效');
  }
  if (process.platform !== 'win32' && typeof process.getuid === 'function') {
    if (directory.uid !== process.getuid() || (directory.mode & 0o077) || fileInfo.uid !== process.getuid() || (fileInfo.mode & 0o077)) {
      throw new Error('工作台本地桥目录或握手文件权限无效');
    }
  }
  const descriptor = JSON.parse(await fs.readFile(bridgePath, 'utf8'));
  if (!descriptor || typeof descriptor !== 'object') {
    throw new Error('工作台本地桥握手文件格式无效');
  }
  const port = Number(descriptor.port);
  const token = typeof descriptor.token === 'string' ? descriptor.token.trim() : '';
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !token) {
    throw new Error('工作台本地桥握手信息缺少有效端口或令牌');
  }
  assertBridgePidAlive(descriptor.pid);
  return {
    port,
    token,
    channel: descriptor.channel,
    pid: descriptor.pid,
    appData: descriptor.appData,
    protocolVersion: descriptor.protocolVersion ?? 1,
  };
}

export async function sendPublishingRequest(bridgeTarget, request) {
  const descriptor = typeof bridgeTarget === 'string'
    ? await readBridgeDescriptor(bridgeTarget)
    : bridgeTarget;
  const port = Number(descriptor?.port);
  const token = typeof descriptor?.token === 'string' ? descriptor.token.trim() : '';
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !token) {
    throw new Error('工作台本地桥连接参数无效');
  }
  const body = Buffer.from(JSON.stringify(request), 'utf8');
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        hostname: '127.0.0.1',
        port,
        path: '/api/local-cli/invoke',
        method: 'POST',
        headers: {
          Host: `127.0.0.1:${port}`,
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Content-Length': String(body.length),
        },
        timeout: 310_000,
      },
      res => {
        const chunks = [];
        let bytes = 0;
        res.on('data', chunk => {
          bytes += chunk.length;
          if (bytes > 32 * 1024 * 1024) {
            req.destroy();
            reject(new Error('工作台返回过大，请缩小查询范围'));
          } else {
            chunks.push(chunk);
          }
        });
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let result;
          try {
            result = JSON.parse(raw);
          } catch {
            reject(new Error(`工作台本地桥返回无效 JSON（HTTP ${res.statusCode ?? 0}）`));
            return;
          }
          if (!result || typeof result !== 'object' || typeof result.ok !== 'boolean') {
            reject(new Error('工作台发布连接返回了无效协议'));
            return;
          }
          if (result.protocolVersion !== undefined && result.protocolVersion !== 1) {
            reject(new Error(`工作台本地桥协议版本不兼容：${result.protocolVersion}`));
            return;
          }
          resolve(result);
        });
      },
    );
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('工作台发布请求超时，结果可能未返回，请核对原任务后再操作'));
    });
    req.on('error', reject);
    req.end(body);
  });
}

export async function inspectBridgeDoctor(bridgeTarget, contextCommand) {
  const report = {
    ok: false,
    nodeVersion: process.version,
    platform: process.platform,
    bridgePath: typeof bridgeTarget === 'string' ? bridgeTarget : '<inline>',
    pid: null,
    port: null,
    channel: null,
    context: null,
    error: null,
  };
  try {
    const descriptor = typeof bridgeTarget === 'string'
      ? await readBridgeDescriptor(bridgeTarget)
      : bridgeTarget;
    report.pid = descriptor?.pid ?? null;
    report.port = descriptor?.port ?? null;
    report.channel = descriptor?.channel ?? null;
    const response = await sendPublishingRequest(descriptor, { command: contextCommand, input: {} });
    if (!response.ok) {
      report.error = response.error || '工作台回环桥状态检查失败';
      return report;
    }
    report.ok = true;
    report.context = response.value;
    return report;
  } catch (error) {
    if (['ENOENT', 'ECONNREFUSED'].includes(error?.code)) {
      report.error = '工作台回环桥未运行或握手文件不存在，请先启动业务工作台或无头服务';
    } else {
      report.error = error?.message || String(error);
    }
    return report;
  }
}
