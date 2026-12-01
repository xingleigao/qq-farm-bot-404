import type { Application, Request, Response } from 'express';
import type { AdminContext } from './context';
import crypto from 'node:crypto';

const { createAuthRequired } = require('./middleware');
const { createCaptureCore } = require('../../capture');
const { createModuleLogger } = require('../../services/logger');
const store = require('../../models/store');
const { updateRuntimeConfig } = require('../../config/config');

const logger = createModuleLogger('capture');
const FLOW_TTL_MS = 15 * 60 * 1000;
type Flow = { id: string; owner: string; certificateToken: string; platform: 'qq' | 'wx'; createdAt: number };
const flows = new Map<string, Flow>();
let core: any;

function getCore(): any {
    if (!core) {
        core = createCaptureCore({ log: (level: string, message: string, extra: any) => {
            const write = logger[level] || logger.info;
            write.call(logger, message, extra);
        } });
    }
    return core;
}

async function capture(method: string, path: string, id: string, body: any = {}): Promise<any> {
    const result = await getCore().handleApiRequest(method, path, body, { sessionId: id });
    if (!result.body?.ok) throw new Error(result.body?.error || '抓包服务失败');
    return result.body.data;
}

async function removeFlow(flow: Flow): Promise<void> {
    if (core) await capture('DELETE', `/api/sessions/${flow.id}`, flow.id);
    flows.delete(flow.id);
}

function ownedFlow(req: Request): Flow | null {
    const flow = flows.get(String(req.params.flowId || ''));
    return flow && flow.owner === String(req.headers['x-admin-token'] || '') ? flow : null;
}

function publicFlow(flow: Flow, snapshot: any): any {
    const channel = snapshot?.channels?.[flow.platform];
    return {
        id: flow.id,
        platform: flow.platform,
        codeCaptured: Boolean(channel?.codes?.some((item: any) => item.code)),
        proxy: snapshot?.proxy || {},
        publicInfo: {
            ...snapshot?.publicInfo,
            certificateUrl: `/api/public/capture-certificate/${flow.id}/${flow.certificateToken}`,
        },
    };
}

function hostFromRequest(req: Request): string {
    const raw = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    try { return new URL(`http://${raw}`).hostname; } catch { return ''; }
}

function mountCaptureRoutes(app: Application, ctx: AdminContext): void {
    const auth = createAuthRequired(ctx);
    app.get('/api/public/capture-certificate/:flowId/:token', (req: Request, res: Response) => {
        const flow = flows.get(String(req.params.flowId || ''));
        const supplied = Buffer.from(String(req.params.token || ''));
        const expected = flow && Buffer.from(flow.certificateToken);
        if (!expected || supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) {
            return res.status(404).json({ ok: false, error: '证书链接不存在或已过期' });
        }
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Content-Type', 'application/x-x509-ca-cert');
        res.setHeader('Content-Disposition', 'inline; filename="mitmproxy-ca-cert.cer"');
        return res.send(getCore().getCaCertDer());
    });

    app.use('/api/capture', auth);
    app.post('/api/capture/sessions', async (req: Request, res: Response) => {
        const owner = String(req.headers['x-admin-token'] || '');
        const platform = req.body?.platform === 'wx' ? 'wx' : 'qq';
        try {
            for (const flow of flows.values()) {
                if (Date.now() - flow.createdAt > FLOW_TTL_MS || flow.owner === owner) await removeFlow(flow);
            }
            if (flows.size) return res.status(409).json({ ok: false, error: '已有抓包任务正在使用代理端口' });
            const flow: Flow = {
                id: crypto.randomBytes(18).toString('base64url'),
                owner,
                certificateToken: crypto.randomBytes(24).toString('base64url'),
                platform,
                createdAt: Date.now(),
            };
            await capture('POST', '/api/sessions', flow.id, { platform });
            try {
                const host = hostFromRequest(req);
                const snapshot = await capture('POST', '/api/capture/start', flow.id, {
                    advertiseHost: host,
                    bypassHosts: host ? [host] : [],
                });
                flows.set(flow.id, flow);
                return res.json({ ok: true, data: publicFlow(flow, snapshot) });
            } catch (error) {
                await capture('DELETE', `/api/sessions/${flow.id}`, flow.id);
                throw error;
            }
        } catch (error: any) {
            return res.status(502).json({ ok: false, error: error.message });
        }
    });

    app.get('/api/capture/sessions/:flowId', async (req: Request, res: Response) => {
        const flow = ownedFlow(req);
        if (!flow) return res.status(404).json({ ok: false, error: '抓包任务不存在' });
        try {
            const snapshot = await capture('GET', `/api/sessions/${flow.id}/state`, flow.id);
            return res.json({ ok: true, data: publicFlow(flow, snapshot) });
        } catch (error: any) {
            return res.status(502).json({ ok: false, error: error.message });
        }
    });

    app.post('/api/capture/sessions/:flowId/complete', async (req: Request, res: Response) => {
        const flow = ownedFlow(req);
        if (!flow) return res.status(404).json({ ok: false, error: '抓包任务不存在' });
        try {
            const snapshot = await capture('GET', `/api/sessions/${flow.id}/state`, flow.id);
            const entry = snapshot?.channels?.[flow.platform]?.codes?.find((item: any) => item.code);
            if (!entry) return res.status(400).json({ ok: false, error: '尚未获取到 Code' });
            const data = { code: String(entry.code), platform: flow.platform, clientVersion: entry.clientVersion || '', serverUrl: entry.serverUrl || '' };
            const changes: any = {};
            if (/^\d+(?:\.\d+){2,4}_\d{8}$/.test(data.clientVersion)) {
                changes[flow.platform === 'wx' ? 'wxClientVersion' : 'clientVersion'] = data.clientVersion;
                if (flow.platform === 'qq') changes.deviceInfo = { clientVersion: data.clientVersion };
            }
            if (data.serverUrl) {
                const url = new URL(data.serverUrl);
                if (url.protocol !== 'wss:' || !url.hostname.endsWith('.nqf.qq.com') || url.username || url.password) {
                    throw new Error('抓取的服务器地址无效');
                }
                changes.serverUrl = `${url.origin}${url.pathname}`;
            }
            if (Object.keys(changes).length) {
                const saved = store.setSystemConfig(changes);
                updateRuntimeConfig(saved);
            }
            await removeFlow(flow);
            return res.json({ ok: true, data });
        } catch (error: any) {
            return res.status(502).json({ ok: false, error: error.message });
        }
    });

    app.delete('/api/capture/sessions/:flowId', async (req: Request, res: Response) => {
        const flow = ownedFlow(req);
        if (flow) {
            try { await removeFlow(flow); } catch (error: any) { return res.status(502).json({ ok: false, error: error.message }); }
        }
        return res.json({ ok: true });
    });
}

module.exports = { mountCaptureRoutes };
