/**
 * Command Code OAuth login: extract the `cmd login` authorization flow into a
 * reusable host-side service.
 *
 * The official CLI signs in by opening `https://commandcode.ai/studio/auth/cli`
 * with a local callback address plus a CSRF `state`; after the user approves in
 * the browser, the Studio page POSTs the freshly minted API key back to that
 * local endpoint. This module reproduces exactly that handshake:
 *
 * 1. Bind a temporary HTTP server on `127.0.0.1` (ports 5959..5968).
 * 2. Build the 登录地址 `…/studio/auth/cli?callback=…&state=…`.
 * 3. Accept `POST /callback` (CORS for the Studio origin) carrying
 *    `{ apiKey, state, userId, userName, keyName }`, or an `?error=` redirect.
 * 4. Verify `state`, hand the key to the `save` hook (the plugin stores it in
 *    the credential store and the account manifest), answer the browser with
 *    the *saved* outcome, and shut the server down.
 *
 * Exactly one attempt exists at a time: concurrent `start()` calls share one
 * bind, and every exit path — success, save failure, cancel, timeout, request
 * read error, plugin unload — releases the listener and the timer.
 *
 * Reference implementations: the `cmd` CLI and cmdcode2api's `--oauth` helper.
 *
 * @module cmdgo/oauth
 */
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
/** Default Studio origin that renders the CLI authorization page. */
export const DEFAULT_STUDIO_BASE = 'https://commandcode.ai';
/** First local callback port; the CLI's own convention. */
const PORT_START = 5959;
/** How many consecutive ports to try when 5959 is taken. */
const PORT_RANGE = 10;
/** Give the user ten minutes to finish the browser round-trip. */
export const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
function optionalString(value) {
    return typeof value === 'string' && value.length > 0 ? value : undefined;
}
/**
 * One-shot OAuth listener. `start()` resolves with the 登录地址 once the local
 * server is bound; the promise returned by `waitForCallback()` settles when
 * the browser round-trip completes *and the key is saved*, fails, or times out.
 */
export class CommandCodeLoginManager {
    log;
    attempt;
    /** In-flight bind shared by concurrent `start()` calls. */
    starting;
    /** Bumped by `stop()`: a bind that finishes after a stop must close itself. */
    generation = 0;
    lastAuthUrl;
    lastResult = { status: 'idle' };
    save;
    portStart;
    portRange;
    makeServer;
    constructor(log = () => { }, options = {}) {
        this.log = log;
        this.save = options.save ?? (async () => { });
        this.portStart = options.portStart ?? PORT_START;
        this.portRange = options.portRange ?? PORT_RANGE;
        this.makeServer = options.createServer ?? (() => createServer());
    }
    /** The latest status snapshot for UI polling; never carries the API key. */
    get status() {
        const attempt = this.attempt;
        if (attempt !== undefined) {
            return { status: 'waiting', authUrl: attempt.authUrl, callbackUrl: attempt.callbackUrl, startedAt: attempt.startedAt };
        }
        return this.lastResult;
    }
    /** Whether a callback listener is currently bound and waiting. */
    isWaiting() {
        return this.attempt !== undefined;
    }
    /** The live 登录地址 while waiting, else the one from the last attempt. */
    get authUrl() {
        return this.attempt?.authUrl ?? this.lastAuthUrl;
    }
    /**
     * Bind the callback server and build the authorization URL. Idempotent:
     * while a login is waiting — or still binding — every caller gets the same
     * URL and the same single listener.
     */
    start(options = {}) {
        const live = this.attempt;
        if (live !== undefined && !live.accepted) {
            return Promise.resolve({ authUrl: live.authUrl, callbackUrl: live.callbackUrl });
        }
        if (this.starting !== undefined)
            return this.starting;
        const starting = this.open(options).finally(() => {
            if (this.starting === starting)
                this.starting = undefined;
        });
        this.starting = starting;
        return starting;
    }
    async open(options) {
        // Capture cancellation before either await, including a queued start during save.
        const generation = this.generation;
        if (this.attempt !== undefined)
            await this.attempt.done.catch(() => { });
        if (generation !== this.generation)
            throw new Error('登录已取消');
        const studioBase = (options.studioBase ?? DEFAULT_STUDIO_BASE).replace(/\/+$/, '');
        const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        const { server, port } = await this.bind();
        if (generation !== this.generation) {
            // stop()/卸载发生在绑定期间：这个监听器已经没人要了。
            await closeServer(server);
            throw new Error('登录已取消');
        }
        const state = randomBytes(32).toString('base64url');
        // Keep the host explicit: Studio treats loopback callbacks specially, so
        // advertise the same localhost spelling the CLI uses.
        const callbackUrl = `http://localhost:${port}/callback`;
        const authUrl = `${studioBase}/studio/auth/cli?callback=${encodeURIComponent(callbackUrl)}&state=${encodeURIComponent(state)}`;
        let resolve;
        let reject;
        const done = new Promise((res, rej) => { resolve = res; reject = rej; });
        done.catch(() => { }); // 没人等也不能变成未处理拒绝
        const attempt = {
            controller: new AbortController(), server, state, authUrl, callbackUrl, startedAt: Date.now(),
            timer: undefined, accepted: false, closed: false, done, resolve, reject,
        };
        attempt.timer = setTimeout(() => {
            const message = attempt.accepted ? '保存凭据超时，请核对账号池后重试' : 'OAuth 登录超时';
            if (attempt.response)
                this.reply(attempt.response, 504, { success: false, error: message });
            void this.finish(attempt, { status: 'error', message, at: Date.now() });
        }, timeoutMs);
        attempt.timer.unref?.();
        server.on('request', (req, res) => { this.handle(attempt, req, res); });
        this.attempt = attempt;
        this.lastAuthUrl = authUrl;
        this.log(`[cmdgo] 等待 Command Code 回调：${callbackUrl}`);
        return { authUrl, callbackUrl };
    }
    /**
     * Resolve with the login result (after the key was saved). Every caller
     * shares the current attempt's single outcome.
     */
    waitForCallback() {
        if (this.attempt === undefined)
            return Promise.reject(new Error('login not started'));
        return this.attempt.done;
    }
    /**
     * Cancel any waiting login and release the port. Always safe to call, also
     * while a bind is in flight. An already committed account is never deleted
     * on cancellation. A queued save can still be withdrawn before commit.
     */
    async stop(reason = 'cancelled') {
        this.generation += 1;
        this.starting = undefined;
        const attempt = this.attempt;
        if (attempt === undefined)
            return;
        const message = attempt.accepted ? '登录已取消，请核对账号池中是否已有保存的账号' : `登录已取消：${reason}`;
        if (attempt.response)
            this.reply(attempt.response, 409, { success: false, error: message });
        await this.finish(attempt, { status: 'error', message, at: Date.now() });
    }
    async finish(attempt, result, info) {
        if (attempt.closed)
            return;
        attempt.closed = true;
        clearTimeout(attempt.timer);
        attempt.timer = undefined;
        if (this.attempt === attempt) {
            this.attempt = undefined;
            this.lastResult = result;
        }
        if (result.status === 'error')
            attempt.controller.abort(new Error(result.message));
        const closing = closeServer(attempt.server, attempt.response);
        if (info && result.status === 'success')
            attempt.resolve(info);
        else
            attempt.reject(new Error(result.status === 'error' ? result.message : 'login failed'));
        await closing;
    }
    /**
     * Bind 127.0.0.1 on the first free port of the CLI's conventional range.
     * A server that failed to listen is discarded before trying the next port,
     * so exactly one listener ever exists per attempt.
     */
    bind() {
        return new Promise((resolve, reject) => {
            const last = this.portStart + Math.max(1, this.portRange) - 1;
            const attempt = (port) => {
                if (port > last) {
                    reject(new Error(`无法启动回调服务器：端口 ${this.portStart}..${last} 均被占用`));
                    return;
                }
                const server = this.makeServer();
                const onError = () => {
                    server.removeListener('listening', onListening);
                    server.close(() => { });
                    attempt(port === 0 ? last + 1 : port + 1);
                };
                const onListening = () => {
                    server.removeListener('error', onError);
                    // 绑定成功后的运行期错误只记日志，不能再触发换端口。
                    server.on('error', (error) => { this.log(`[cmdgo] 回调服务器错误：${error.message}`); });
                    resolve({ server, port: server.address().port });
                };
                server.once('error', onError);
                server.once('listening', onListening);
                server.listen(port, '127.0.0.1');
            };
            attempt(this.portStart);
        });
    }
    handle(attempt, req, res) {
        // Studio 页面从浏览器发跨站 POST，必须放开它自己的来源。
        res.setHeader('Access-Control-Allow-Origin', DEFAULT_STUDIO_BASE);
        res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
        res.setHeader('Access-Control-Allow-Private-Network', 'true');
        // 不留 keep-alive 连接：否则关闭监听器要等浏览器的空闲连接超时。
        res.setHeader('Connection', 'close');
        let url;
        try {
            url = new URL(req.url ?? '/', 'http://localhost');
        }
        catch {
            this.reply(res, 400, { success: false, error: 'invalid URL' });
            return;
        }
        if (url.pathname !== '/callback') {
            res.statusCode = 404;
            res.end(JSON.stringify({ success: false, error: 'not found' }));
            return;
        }
        if (req.method === 'OPTIONS') {
            res.statusCode = 204;
            res.end();
            return;
        }
        if (attempt.accepted || attempt.closed) {
            this.reply(res, 409, { success: false, error: '本次登录已处理' });
            return;
        }
        // Authorization errors arrive as a redirect back with ?error=<reason>.
        const errorParam = url.searchParams.get('error');
        if (errorParam !== null && errorParam.length > 0) {
            attempt.response = res;
            this.reply(res, 200, { success: true });
            void this.finish(attempt, { status: 'error', message: `授权被取消或失败：${errorParam}`, at: Date.now() });
            return;
        }
        if (req.method !== 'POST') {
            // A plain GET on the callback path means the user visited it manually;
            // answer with a friendly hint instead of a confusing method error.
            this.reply(res, 405, { success: false, error: 'method not allowed; awaiting POST from commandcode.ai' });
            return;
        }
        const chunks = [];
        let size = 0;
        req.on('data', (chunk) => {
            size += chunk.length;
            if (size <= 64 * 1024)
                chunks.push(chunk);
        });
        req.on('end', () => {
            if (size > 64 * 1024) {
                this.reply(res, 413, { success: false, error: '回调正文过大' });
                return;
            }
            void this.complete(attempt, res, chunks).catch(() => {
                this.reply(res, 500, { success: false, error: '回调处理失败' });
                void this.finish(attempt, { status: 'error', message: '回调处理失败', at: Date.now() });
            });
        });
        // 读取失败与取消/超时一样：结束本轮并释放监听器和计时器。
        req.on('error', (error) => {
            if (attempt.accepted)
                return;
            void this.finish(attempt, { status: 'error', message: `读取回调请求失败：${error.message}`, at: Date.now() });
        });
    }
    /** Parse, verify, save, then answer the browser with the saved outcome. */
    async complete(attempt, res, chunks) {
        if (attempt.accepted || attempt.closed) {
            this.reply(res, 409, { success: false, error: '本次登录已处理' });
            return;
        }
        let payload;
        try {
            const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (typeof data !== 'object' || data === null || Array.isArray(data))
                throw new Error('invalid payload');
            payload = data;
        }
        catch {
            this.reply(res, 400, { success: false, error: 'invalid JSON' });
            return;
        }
        const apiKey = optionalString(payload.apiKey);
        const state = optionalString(payload.state);
        if (apiKey === undefined || state === undefined) {
            this.reply(res, 400, { success: false, error: '缺少 apiKey 或 state' });
            return;
        }
        if (state !== attempt.state) {
            attempt.response = res;
            this.reply(res, 400, { success: false, error: 'state 不匹配' });
            void this.finish(attempt, { status: 'error', message: 'state token 不匹配，回调可能被篡改', at: Date.now() });
            return;
        }
        // state 只能用一次；保存期间超时计时器不再生效。
        attempt.accepted = true;
        attempt.response = res;
        const info = {
            apiKey,
            userId: optionalString(payload.userId),
            userName: optionalString(payload.userName),
            keyName: optionalString(payload.keyName),
        };
        this.log(`[cmdgo] 授权完成，正在保存凭据：user=${info.userName ?? '?'} key=${info.keyName ?? '?'}`);
        try {
            await this.save(info, attempt.controller.signal);
            if (attempt.closed)
                return;
        }
        catch (error) {
            if (attempt.closed)
                return;
            const message = `授权已完成，但保存失败：${error instanceof Error ? error.message : String(error)}。请重新登录重试。`;
            this.reply(res, 500, { success: false, error: message });
            await this.finish(attempt, { status: 'error', message, at: Date.now() });
            return;
        }
        this.reply(res, 200, { success: true });
        this.log(`[cmdgo] 授权成功并已保存：user=${info.userName ?? '?'} key=${info.keyName ?? '?'}`);
        await this.finish(attempt, { status: 'success', userName: info.userName, keyName: info.keyName, at: Date.now() }, info);
    }
    reply(res, statusCode, body) {
        if (res.writableEnded || res.destroyed)
            return;
        res.statusCode = statusCode;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(body));
    }
}
/** Close a server and wait until its socket is released. */
function closeServer(server, response) {
    if (!server.listening)
        return Promise.resolve();
    return new Promise(resolve => {
        server.close(() => resolve());
        // A partial request must not hold cancellation open. Let an accepted response drain.
        const close = () => server.closeAllConnections?.();
        if (response && !response.writableFinished && !response.destroyed) {
            response.once('finish', close);
            response.once('close', close);
        }
        else
            close();
    });
}
