export function browserRpc(socket, timeoutMs = 30000) {
  let sequence = 0;
  const pending = new Map();
  const disconnected = () => {
    for (const request of pending.values()) request.reject(new Error('渲染浏览器连接已断开，请检查可用空间后重试。'));
  };
  socket.onclose = disconnected;
  socket.onerror = disconnected;
  socket.onmessage = event => {
    const message = JSON.parse(event.data);
    const request = pending.get(message.id);
    if (!request) return;
    message.error ? request.reject(new Error('渲染浏览器执行失败。')) : request.resolve(message.result);
  };
  return (method, params = {}) => new Promise((resolve, reject) => {
    if (socket.readyState !== 1) { reject(new Error('渲染浏览器连接已断开。')); return; }
    const id = ++sequence;
    const finish = callback => value => { clearTimeout(timer); pending.delete(id); callback(value); };
    const timer = setTimeout(() => pending.get(id)?.reject(new Error('渲染浏览器响应超时，请检查可用空间后重试。')), timeoutMs);
    pending.set(id, { resolve: finish(resolve), reject: finish(reject) });
    try { socket.send(JSON.stringify({id, method, params})); }
    catch { pending.get(id).reject(new Error('渲染浏览器连接已断开。')); }
  });
}
