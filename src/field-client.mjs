// 两套现场接口的 HTTP 客户端。
// 严格按照 field-link.md 的设备契约实现：
//   GET  /device
//   GET  /events?boot=&after=&limit=
//   POST /commands  {id, verb, subject}
//   GET  /commands
//   POST /panel/report {key, command?}
//   POST /panel/reboot {}
// 客户端只负责传输与代次处理，业务语义在 resolve.mjs / scenario.mjs。

export class FieldDeviceError extends Error {
  constructor(message, { status = 500, body = null, url = null } = {}) {
    super(message);
    this.name = 'FieldDeviceError';
    this.status = status;
    this.body = body;
    this.url = url;
  }
}

// 设备重启后旧 boot 的事件游标失效，返回 409 与新 boot。
export class BootConflictError extends FieldDeviceError {
  constructor(newBoot, body, url) {
    super(`设备代次已变化，当前 boot=${newBoot}`, { status: 409, body, url });
    this.name = 'BootConflictError';
    this.newBoot = newBoot;
  }
}

const DEFAULT_TIMEOUT_MS = 15_000;

export class FieldClient {
  constructor(baseUrl, { name = 'device', timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.name = name;
    this.timeoutMs = timeoutMs;
  }

  async #request(method, path, { query, body, rawText = false } = {}) {
    const url = new URL(path, this.baseUrl);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
      }
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response;
    try {
      response = await fetch(url, {
        method,
        headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (error) {
      if (error.name === 'AbortError') throw new FieldDeviceError(`${this.name} 请求超时: ${path}`, { url: url.toString() });
      throw new FieldDeviceError(`${this.name} 无法连接 ${this.baseUrl}: ${error.message}`, { url: url.toString() });
    } finally {
      clearTimeout(timer);
    }
    const text = await response.text();
    let parsed = null;
    if (text.trim()) {
      try { parsed = JSON.parse(text); } catch { parsed = null; }
    }
    if (!response.ok) {
      if (response.status === 409 && parsed && typeof parsed.boot === 'number' && path === '/events') {
        throw new BootConflictError(parsed.boot, parsed, url.toString());
      }
      const message = parsed?.error || (rawText ? text.slice(0, 200) : `HTTP ${response.status}`);
      throw new FieldDeviceError(`${this.name} ${method} ${path} 失败: ${message}`, {
        status: response.status, body: parsed ?? text, url: url.toString(),
      });
    }
    return { status: response.status, text, json: parsed, contentType: response.headers.get('content-type') || '' };
  }

  async device() {
    const { json } = await this.#request('GET', '/device');
    return json;
  }

  // 拉取一页事件，并按设备 wire 归一化为 records: [{seq,key,minute,kind,payload}]。
  async eventsPage(boot, after = 0, limit = 16, wire = 'object') {
    const res = await this.#request('GET', '/events', { query: { boot, after, limit }, rawText: true });
    if (wire === 'lines') {
      const records = res.text.split('\n').filter(line => line.trim()).map(line => {
        const [seq, kind, key, minute, payload] = JSON.parse(line);
        return { seq, kind, key, minute, payload };
      });
      return { boot, records };
    }
    return { boot: res.json.boot ?? boot, records: res.json.records ?? [] };
  }

  // 遍历当前 boot 的全部事件页；遇到重启 409 时抛出 BootConflictError，由调用方决定是否换代次重拉。
  async allEvents(boot, wire = 'object', { pageSize = 16 } = {}) {
    const all = [];
    let after = 0;
    // 设备 journal 长度有限，分页直到取空。
    for (let page = 0; page < 64; page += 1) {
      const { records } = await this.eventsPage(boot, after, pageSize, wire);
      if (!records.length) break;
      all.push(...records);
      after += records.length;
      if (records.length < pageSize) break;
    }
    return all;
  }

  // 受理业务动作。相同 id+动作+对象重试返回 200 与原记录；同 id 不同内容返回 409。
  async postCommand({ id, verb, subject }) {
    const res = await this.#request('POST', '/commands', { body: { id, verb, subject } });
    return { status: res.status, record: res.json };
  }

  async commands() {
    const { json } = await this.#request('GET', '/commands');
    return json.records ?? [];
  }

  // 演练面板重送报告；绑定动作回证时必须带 command，且设备会校验 verb/subject 与回证绑定。
  async panelReport({ key, commandId }) {
    const body = { key };
    if (commandId) body.command = commandId;
    const res = await this.#request('POST', '/panel/report', { body });
    return { status: res.status, row: res.json };
  }

  async reboot() {
    const res = await this.#request('POST', '/panel/reboot', { body: {} });
    return res.json;
  }
}

// 轮询直到设备 /device 可达（用于刚 spawn 的进程）。
export async function waitForDevice(client, { attempts = 50, intervalMs = 100 } = {}) {
  let lastError = null;
  for (let i = 0; i < attempts; i += 1) {
    try {
      return await client.device();
    } catch (error) {
      lastError = error;
      await new Promise(resolve => setTimeout(resolve, intervalMs));
    }
  }
  throw lastError ?? new Error('设备启动超时');
}
