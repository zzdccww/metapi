import React, { useEffect, useState, type CSSProperties } from 'react';
import { api, type RuntimeSettingsPayload } from '../../api.js';
import { useToast } from '../../components/Toast.js';

const DEFAULT_CAPTCHA_SOLVER_BASE_URL = 'https://cloudflare.pigeonw.com';

function normalizeBaseUrl(value: string): string {
  return (value || '').trim().replace(/\/+$/, '');
}

export type CaptchaSolverSectionProps = {
  enabled: boolean;
  baseUrl: string;
  apiTokenMasked: string;
  tokenBoundBaseUrl: string;
  timeoutSec: number;
  useSystemProxy: boolean;
  allowAuthenticatedProxy: boolean;
  onSaved: (next: {
    captchaSolverEnabled: boolean;
    captchaSolverBaseUrl: string;
    captchaSolverApiTokenMasked: string;
    captchaSolverTokenBoundBaseUrl: string;
    captchaSolverTimeoutSec: number;
    captchaSolverUseSystemProxy: boolean;
    captchaSolverAllowAuthenticatedProxy: boolean;
  }) => void;
};

type SolverTestState =
  | { kind: 'success'; text: string }
  | { kind: 'error'; text: string }
  | null;

const inputStyle: CSSProperties = {
  width: '100%',
  padding: '10px 14px',
  border: '1px solid var(--color-border)',
  borderRadius: 'var(--radius-sm)',
  fontSize: 13,
  outline: 'none',
  background: 'var(--color-bg)',
  color: 'var(--color-text-primary)',
};

export default function CaptchaSolverSection({
  enabled,
  baseUrl,
  apiTokenMasked,
  tokenBoundBaseUrl,
  timeoutSec,
  useSystemProxy,
  allowAuthenticatedProxy,
  onSaved,
}: CaptchaSolverSectionProps) {
  const toast = useToast();
  const [solverEnabled, setSolverEnabled] = useState(enabled);
  const [solverBaseUrl, setSolverBaseUrl] = useState(baseUrl || DEFAULT_CAPTCHA_SOLVER_BASE_URL);
  const [solverTimeoutSec, setSolverTimeoutSec] = useState(
    Number.isFinite(timeoutSec) && timeoutSec >= 10 ? timeoutSec : 60,
  );
  const [solverUseSystemProxy, setSolverUseSystemProxy] = useState(!!useSystemProxy);
  const [solverAllowAuthenticatedProxy, setSolverAllowAuthenticatedProxy] = useState(!!allowAuthenticatedProxy);
  const [apiTokenInput, setApiTokenInput] = useState('');
  const [clearTokenRequested, setClearTokenRequested] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testState, setTestState] = useState<SolverTestState>(null);

  useEffect(() => {
    setSolverEnabled(enabled);
    setSolverBaseUrl(baseUrl || DEFAULT_CAPTCHA_SOLVER_BASE_URL);
    setSolverTimeoutSec(Number.isFinite(timeoutSec) && timeoutSec >= 10 ? timeoutSec : 60);
    setSolverUseSystemProxy(!!useSystemProxy);
    setSolverAllowAuthenticatedProxy(!!allowAuthenticatedProxy);
  }, [enabled, baseUrl, timeoutSec, useSystemProxy, allowAuthenticatedProxy]);

  const normalizedSavedBaseUrl = normalizeBaseUrl(baseUrl || DEFAULT_CAPTCHA_SOLVER_BASE_URL);
  const normalizedBoundBaseUrl = normalizeBaseUrl(tokenBoundBaseUrl);
  const normalizedInputBaseUrl = normalizeBaseUrl(solverBaseUrl);
  const baseUrlChanged = normalizedInputBaseUrl !== normalizedSavedBaseUrl;
  const savedTokenBoundToInput = (
    Boolean(apiTokenMasked)
    && !clearTokenRequested
    && !baseUrlChanged
    && Boolean(normalizedBoundBaseUrl)
    && normalizedBoundBaseUrl === normalizedInputBaseUrl
  );
  const effectiveHasSavedToken = Boolean(apiTokenMasked) && !clearTokenRequested;

  const handleSave = async () => {
    const normalizedTimeout = Number(solverTimeoutSec);
    if (!Number.isInteger(normalizedTimeout) || normalizedTimeout < 10 || normalizedTimeout > 180) {
      toast.error('求解器超时时间必须是 10 到 180 的整数秒');
      return;
    }
    const trimmedToken = apiTokenInput.trim();
    if (baseUrlChanged && effectiveHasSavedToken && !trimmedToken) {
      toast.error('更改 API Base URL 后必须重新填写 API Token，或勾选清空已保存 Token');
      return;
    }
    const willHaveToken = Boolean(trimmedToken) || savedTokenBoundToInput;
    if (solverEnabled && !willHaveToken) {
      toast.error('启用求解器时必须填写与当前 API 地址绑定的 API Token');
      return;
    }

    setSaving(true);
    setTestState(null);
    try {
      const payload: RuntimeSettingsPayload = {
        captchaSolverEnabled: solverEnabled,
        captchaSolverBaseUrl: solverBaseUrl.trim(),
        captchaSolverTimeoutSec: normalizedTimeout,
        captchaSolverUseSystemProxy: solverUseSystemProxy,
        captchaSolverAllowAuthenticatedProxy: solverAllowAuthenticatedProxy,
        ...(clearTokenRequested
          ? { captchaSolverApiToken: '' }
          : trimmedToken
            ? { captchaSolverApiToken: trimmedToken }
            : {}),
      };
      const res: any = await api.updateRuntimeSettings(payload);
      const nextEnabled = typeof res?.captchaSolverEnabled === 'boolean'
        ? res.captchaSolverEnabled
        : solverEnabled;
      const nextBaseUrl = typeof res?.captchaSolverBaseUrl === 'string' && res.captchaSolverBaseUrl
        ? res.captchaSolverBaseUrl
        : (solverBaseUrl.trim() || DEFAULT_CAPTCHA_SOLVER_BASE_URL);
      const nextMasked = typeof res?.captchaSolverApiTokenMasked === 'string'
        ? res.captchaSolverApiTokenMasked
        : (clearTokenRequested ? '' : apiTokenMasked);
      const nextBoundBaseUrl = typeof res?.captchaSolverTokenBoundBaseUrl === 'string'
        ? res.captchaSolverTokenBoundBaseUrl
        : (clearTokenRequested ? '' : (trimmedToken ? normalizeBaseUrl(nextBaseUrl) : (baseUrlChanged ? '' : tokenBoundBaseUrl)));
      const nextTimeout = Number(res?.captchaSolverTimeoutSec) >= 10
        ? Math.min(180, Math.trunc(Number(res.captchaSolverTimeoutSec)))
        : normalizedTimeout;
      const nextUseSystemProxy = typeof res?.captchaSolverUseSystemProxy === 'boolean'
        ? res.captchaSolverUseSystemProxy
        : solverUseSystemProxy;
      const nextAllowAuthenticatedProxy = typeof res?.captchaSolverAllowAuthenticatedProxy === 'boolean'
        ? res.captchaSolverAllowAuthenticatedProxy
        : solverAllowAuthenticatedProxy;

      setSolverEnabled(nextEnabled);
      setSolverBaseUrl(nextBaseUrl);
      setSolverTimeoutSec(nextTimeout);
      setSolverUseSystemProxy(nextUseSystemProxy);
      setSolverAllowAuthenticatedProxy(nextAllowAuthenticatedProxy);
      setApiTokenInput('');
      setClearTokenRequested(false);
      onSaved({
        captchaSolverEnabled: nextEnabled,
        captchaSolverBaseUrl: nextBaseUrl,
        captchaSolverApiTokenMasked: nextMasked,
        captchaSolverTokenBoundBaseUrl: nextBoundBaseUrl,
        captchaSolverTimeoutSec: nextTimeout,
        captchaSolverUseSystemProxy: nextUseSystemProxy,
        captchaSolverAllowAuthenticatedProxy: nextAllowAuthenticatedProxy,
      });
      toast.success('人机验证求解器设置已保存');
    } catch (err: any) {
      toast.error(err?.message || '保存求解器设置失败');
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    const trimmedToken = apiTokenInput.trim();
    if (!trimmedToken && !savedTokenBoundToInput) {
      toast.error('请先填写当前 API 地址对应的 Token');
      return;
    }
    setTesting(true);
    setTestState(null);
    try {
      const res = await api.testCaptchaSolver({
        baseUrl: solverBaseUrl.trim(),
        useSystemProxy: solverUseSystemProxy,
        ...(trimmedToken ? { apiToken: trimmedToken } : {}),
      });
      const dailyPart = res.dailyLimit > 0
        ? `${res.dailyUsed} / ${res.dailyLimit}`
        : `${res.dailyUsed}`;
      const summary = `连接成功：剩余额度 ${res.balance} / ${res.quotaTotal}，今日已用 ${dailyPart}，并发 ${res.inFlight} / ${res.concurrencyLimit}`;
      setTestState({ kind: 'success', text: summary });
      toast.success('求解器连接测试成功');
    } catch (err: any) {
      const message = err?.message || '求解器连接测试失败';
      setTestState({ kind: 'error', text: message });
      toast.error(message);
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="card animate-slide-up stagger-4" style={{ padding: 20 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap', marginBottom: 8 }}>
        <div style={{ fontWeight: 600, fontSize: 14 }}>人机验证求解器（云验）</div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', fontSize: 11 }}>
          <span style={{
            padding: '2px 8px',
            borderRadius: 999,
            border: '1px solid var(--color-border)',
            color: solverEnabled ? 'var(--color-primary)' : 'var(--color-text-muted)',
          }}>
            {solverEnabled ? '已启用' : '未启用'}
          </span>
          <span style={{
            padding: '2px 8px',
            borderRadius: 999,
            border: '1px solid var(--color-border)',
            color: effectiveHasSavedToken || apiTokenInput.trim() ? 'var(--color-success)' : 'var(--color-text-muted)',
          }}>
            {effectiveHasSavedToken || apiTokenInput.trim() ? '已配置 Token' : '未配置 Token'}
          </span>
        </div>
      </div>
      <div style={{ fontSize: 12, color: 'var(--color-text-muted)', marginBottom: 12, lineHeight: 1.55 }}>
        仅在显式启用并配置 Token 后，才会对控制面请求（账号验证/登录、余额、自动签到、模型/定价发现）遇到的 Cloudflare 整页验证（<code>cf_clearance</code>）及 Sub2API 签到 Turnstile 触发自动求解；
        不介入 <code>proxy-core</code> 数据面（流式与非流式模型转发）以及代理完成流程中的计费/用量补查。未启用、未配置、凭据不匹配或求解失败时仍按原有语义降级为 <code>skipped</code> / <code>shieldBlocked</code>。
      </div>
      <div style={{
        fontSize: 12,
        color: 'var(--color-text-secondary)',
        marginBottom: 12,
        padding: '8px 10px',
        border: '1px solid var(--color-border)',
        borderRadius: 'var(--radius-sm)',
      }}>
        <strong>第三方数据共享范围：</strong>启用后，Metapi 会向所配置的求解器服务发送目标地址的协议、主机与路径（自动去除查询参数、片段和 userinfo）、Turnstile sitekey（及调用方显式提供的 action/cdata）、超时时间，以及目标站点生效的 HTTP(S) 代理地址。
        绝不会向求解器发送账号会话 Token/Cookie、Authorization 请求头、请求或响应正文，或无关业务数据。
      </div>

      <div style={{ display: 'grid', gap: 12 }}>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 13, color: 'var(--color-text-secondary)' }}>
          <input
            type="checkbox"
            checked={solverEnabled}
            onChange={(e) => setSolverEnabled(e.target.checked)}
          />
          启用自动人机验证求解（默认关闭）
        </label>

        <div>
          <div style={{ fontSize: 12, color: 'var(--color-text-secondary)', marginBottom: 6 }}>API Base URL</div>
          <input
            value={solverBaseUrl}
            onChange={(e) => {
              if (normalizeBaseUrl(e.target.value) !== normalizedInputBaseUrl) {
                setApiTokenInput('');
                setSolverAllowAuthenticatedProxy(false);
              }
              setSolverBaseUrl(e.target.value);
              setTestState(null);
            }}
            placeholder={DEFAULT_CAPTCHA_SOLVER_BASE_URL}
            style={{ ...inputStyle, fontFamily: 'var(--font-mono)' }}
          />
          {baseUrlChanged && (
            <div style={{ fontSize: 12, color: 'var(--color-warning, #d97706)', marginTop: 6 }}>
              更改地址后请重新填写或清空 Token。如需共享认证代理，请确认新地址后重新授权。
            </div>
          )}
          {apiTokenMasked && normalizedBoundBaseUrl && normalizedBoundBaseUrl !== normalizedSavedBaseUrl && (
            <div style={{ fontSize: 12, color: 'var(--color-warning, #d97706)', marginTop: 6 }}>
              当前已保存 Token 绑定的授权地址为 <code>{tokenBoundBaseUrl}</code>，与当前 API Base URL 不一致；请重新填写 Token。
            </div>
          )}
          <div style={{ fontSize: 11, color: 'var(--color-text-muted)', marginTop: 4 }}>
              地址不能包含用户名、密码、查询参数或片段。生产环境要求 HTTPS，回环 HTTP 测试需设置 <code>CAPTCHA_SOLVER_ALLOW_INSECURE_HTTP=true</code>。
          </div>
        </div>

        <div>
          <div style={{ fontSize: 12, color: 'var(--color-text-secondary)', marginBottom: 6 }}>
            API Token
            {apiTokenMasked && (
              <span style={{ color: 'var(--color-primary)', marginLeft: 8, fontSize: 12 }}>
                （当前已设置：{apiTokenMasked}）
              </span>
            )}
          </div>
          <input
            type="password"
            autoComplete="off"
            value={apiTokenInput}
            onChange={(e) => {
              setApiTokenInput(e.target.value);
              if (e.target.value.trim()) setClearTokenRequested(false);
              setTestState(null);
            }}
            placeholder="留空保持已保存 Token；填写新值则覆盖（更改 Base URL 时必须重新填写）"
            style={{ ...inputStyle, fontFamily: 'var(--font-mono)' }}
          />
          {apiTokenMasked && (
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--color-text-secondary)', marginTop: 8 }}>
              <input
                type="checkbox"
                checked={clearTokenRequested}
                onChange={(e) => {
                  setClearTokenRequested(e.target.checked);
                  setTestState(null);
                  if (e.target.checked) setApiTokenInput('');
                }}
              />
              保存时清空已保存的 API Token
            </label>
          )}
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12 }}>
          <div>
            <div style={{ fontSize: 12, color: 'var(--color-text-secondary)', marginBottom: 6 }}>
              求解超时时间（秒，10–180）
            </div>
            <input
              type="number"
              min={10}
              max={180}
              value={solverTimeoutSec}
              onChange={(e) => setSolverTimeoutSec(Number(e.target.value))}
              style={inputStyle}
            />
          </div>
          <div style={{ display: 'flex', alignItems: 'flex-end', paddingBottom: 8 }}>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 13, color: 'var(--color-text-secondary)' }}>
              <input
                type="checkbox"
                checked={solverUseSystemProxy}
                onChange={(e) => setSolverUseSystemProxy(e.target.checked)}
              />
              访问云验 API 时使用系统代理
            </label>
          </div>
        </div>

        <div>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 13, color: 'var(--color-text-secondary)' }}>
            <input
              type="checkbox"
              checked={solverAllowAuthenticatedProxy}
              onChange={(e) => setSolverAllowAuthenticatedProxy(e.target.checked)}
            />
            允许将含用户名/密码的 HTTP(S) 目标代理地址共享给求解器
          </label>
          <div style={{ fontSize: 12, color: solverAllowAuthenticatedProxy ? 'var(--color-warning, #d97706)' : 'var(--color-text-muted)', marginTop: 6 }}>
            默认关闭：若目标站点生效的 HTTP(S) 代理包含认证信息，Metapi 会跳过求解且不向第三方发送代理地址（不产生求解请求）。仅在确认信任该求解器服务后开启。
          </div>
        </div>

        <div style={{ fontSize: 12, color: 'var(--color-text-muted)' }}>
          说明：云验不支持 SOCKS5 代理，且 <code>cf_clearance</code> 与出口 IP/UA 绑定。目标站点需配置 HTTP/HTTPS 代理（站点代理或系统代理）才会触发整页验证自动求解；
          “访问云验 API 时使用系统代理”仅控制 Metapi 访问云验本身是否走系统代理，该传输代理凭据不会写入求解请求体。
        </div>

        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
          <button type="button" onClick={handleSave} disabled={saving || testing} className="btn btn-primary">
            {saving ? <><span className="spinner spinner-sm" style={{ borderTopColor: 'white', borderColor: 'rgba(255,255,255,0.3)' }} /> 保存中...</> : '保存求解器设置'}
          </button>
          <button
            type="button"
            onClick={handleTest}
            disabled={testing || saving || clearTokenRequested}
            className="btn btn-ghost"
            style={{ border: '1px solid var(--color-border)' }}
          >
            {testing ? <><span className="spinner spinner-sm" /> 查询中...</> : '测试连接 / 查询余额'}
          </button>
        </div>

        {testState && (
          <div
            style={{
              fontSize: 12,
              color: testState.kind === 'success'
                ? 'var(--color-success)'
                : 'var(--color-danger)',
            }}
          >
            {testState.text}
          </div>
        )}
      </div>
    </div>
  );
}
