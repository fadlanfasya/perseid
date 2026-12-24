import { useState } from 'react'
import type { AuthConfig, Environment, OAuth2GrantType } from '../../shared/domain'
import type { FetchOAuth2TokenResult } from '../../shared/ipc'
import { VariableInput, type UpdateVariableFn } from './VariablePopover'

type OAuth2Auth = Extract<AuthConfig, { type: 'oauth2' }>

interface OAuth2AuthEditorProps {
  auth: OAuth2Auth
  environment?: Environment
  onUpdateVariable?: UpdateVariableFn
  onChange: (next: OAuth2Auth) => void
  onNotify?: (message: string) => void
}

export function createDefaultOAuth2Auth(firstSecretId = ''): OAuth2Auth {
  return {
    type: 'oauth2',
    grantType: 'client_credentials',
    tokenUrl: '',
    authUrl: '',
    redirectUri: 'http://127.0.0.1:43821/oauth/callback',
    clientId: '',
    clientSecretId: firstSecretId,
    scope: '',
    audience: '',
    headerPrefix: 'Bearer',
    clientAuth: 'body'
  }
}

export function OAuth2AuthEditor({
  auth,
  environment,
  onUpdateVariable,
  onChange,
  onNotify
}: OAuth2AuthEditorProps) {
  const [fetching, setFetching] = useState(false)
  const [tokenResult, setTokenResult] = useState<FetchOAuth2TokenResult | null>(null)
  const secrets = environment?.variables.filter((v) => v.secret && v.enabled) ?? []
  const isPkce = auth.grantType === 'authorization_code_pkce'

  async function handleFetchToken() {
    if (!window.perseid?.fetchOAuth2Token || fetching) return
    setFetching(true)
    setTokenResult(null)
    try {
      const res = await window.perseid.fetchOAuth2Token({ auth })
      setTokenResult(res)
      if (res.ok) {
        onNotify?.(`OAuth 2.0 token cached (${res.accessTokenPreview ?? 'ready'}).`)
      }
    } catch (reason) {
      setTokenResult({
        ok: false,
        error: reason instanceof Error ? reason.message : 'Unable to fetch OAuth 2.0 token.'
      })
    } finally {
      setFetching(false)
    }
  }

  async function handleClearCache() {
    if (!window.perseid?.clearOAuth2Tokens) return
    await window.perseid.clearOAuth2Tokens()
    setTokenResult(null)
    onNotify?.('Cleared cached OAuth 2.0 tokens.')
  }

  return (
    <div className="oauth2-editor">
      <div className="auth-fields">
        <label className="field">
          <span>Grant type</span>
          <select
            value={auth.grantType}
            onChange={(event) => {
              const grantType = event.target.value as OAuth2GrantType
              setTokenResult(null)
              onChange({
                ...auth,
                grantType,
                ...(grantType === 'authorization_code_pkce' && !auth.redirectUri
                  ? { redirectUri: 'http://127.0.0.1:43821/oauth/callback' }
                  : {})
              })
            }}
          >
            <option value="client_credentials">Client Credentials (auto-fetch &amp; refresh)</option>
            <option value="authorization_code_pkce">Authorization Code + PKCE (browser login)</option>
          </select>
        </label>

        <label className="field">
          <span>Client authentication</span>
          <select
            value={auth.clientAuth ?? 'body'}
            onChange={(event) => onChange({ ...auth, clientAuth: event.target.value as 'body' | 'header' })}
          >
            <option value="body">Send client credentials in body</option>
            <option value="header">Send as Basic Auth header</option>
          </select>
        </label>
      </div>

      {isPkce && (
        <div className="auth-fields">
          <label className="field">
            <span>Authorization URL</span>
            <VariableInput
              ariaLabel="OAuth 2.0 Authorization URL"
              placeholder="https://auth.example.com/oauth/authorize"
              value={auth.authUrl ?? ''}
              environment={environment}
              onUpdateVariable={onUpdateVariable}
              onChange={(authUrl) => onChange({ ...auth, authUrl })}
            />
          </label>
          <label className="field">
            <span>Redirect URI (local loopback)</span>
            <VariableInput
              ariaLabel="OAuth 2.0 Redirect URI"
              placeholder="http://127.0.0.1:43821/oauth/callback"
              value={auth.redirectUri ?? 'http://127.0.0.1:43821/oauth/callback'}
              environment={environment}
              onUpdateVariable={onUpdateVariable}
              onChange={(redirectUri) => onChange({ ...auth, redirectUri })}
            />
          </label>
        </div>
      )}

      <label className="field">
        <span>Token URL</span>
        <VariableInput
          ariaLabel="OAuth 2.0 Token URL"
          placeholder="https://auth.example.com/oauth/token"
          value={auth.tokenUrl}
          environment={environment}
          onUpdateVariable={onUpdateVariable}
          onChange={(tokenUrl) => onChange({ ...auth, tokenUrl })}
        />
      </label>

      <div className="auth-fields">
        <label className="field">
          <span>Client ID</span>
          <VariableInput
            ariaLabel="OAuth 2.0 Client ID"
            placeholder="my-client-id or {{clientId}}"
            value={auth.clientId}
            environment={environment}
            onUpdateVariable={onUpdateVariable}
            onChange={(clientId) => onChange({ ...auth, clientId })}
          />
        </label>

        <label className="field">
          <span>Client secret {isPkce ? '(optional for PKCE)' : ''}</span>
          <select
            value={auth.clientSecretId ?? ''}
            onChange={(event) => onChange({ ...auth, clientSecretId: event.target.value })}
          >
            <option value="">
              {isPkce ? 'None (public PKCE client)' : secrets.length === 0 ? 'Add a secret variable first' : 'Select secret variable'}
            </option>
            {secrets.map((s) => (
              <option value={s.id} key={s.id}>{s.key || 'Unnamed secret'}</option>
            ))}
          </select>
        </label>
      </div>

      <div className="auth-fields">
        <label className="field">
          <span>Scope (optional)</span>
          <VariableInput
            ariaLabel="OAuth 2.0 Scope"
            placeholder="read:users write:orders"
            value={auth.scope ?? ''}
            environment={environment}
            onUpdateVariable={onUpdateVariable}
            onChange={(scope) => onChange({ ...auth, scope })}
          />
        </label>
        <label className="field">
          <span>Audience (optional)</span>
          <VariableInput
            ariaLabel="OAuth 2.0 Audience"
            placeholder="https://api.example.com"
            value={auth.audience ?? ''}
            environment={environment}
            onUpdateVariable={onUpdateVariable}
            onChange={(audience) => onChange({ ...auth, audience })}
          />
        </label>
        <label className="field">
          <span>Header prefix</span>
          <input
            aria-label="OAuth 2.0 Header prefix"
            placeholder="Bearer"
            value={auth.headerPrefix ?? 'Bearer'}
            onChange={(event) => onChange({ ...auth, headerPrefix: event.target.value })}
          />
        </label>
      </div>

      <div className="oauth2-actions-bar">
        <div className="button-row">
          <button
            type="button"
            className="button button-small"
            disabled={fetching || !auth.tokenUrl.trim() || !auth.clientId.trim() || (isPkce && !(auth.authUrl ?? '').trim())}
            onClick={() => { void handleFetchToken() }}
          >
            {fetching
              ? (isPkce ? 'Waiting for browser login…' : 'Fetching token…')
              : (isPkce ? 'Authorize in browser (PKCE)' : 'Fetch token now')}
          </button>
          <button
            type="button"
            className="button button-small button-secondary"
            disabled={fetching}
            onClick={() => { void handleClearCache() }}
          >
            Clear cached tokens
          </button>
        </div>
        <small className="field-hint">
          {isPkce
            ? 'Opens your system browser with S256 PKCE, captures the loopback callback, and auto-refreshes if a refresh_token is issued.'
            : 'Client Credentials tokens are fetched automatically on Send and cached until 30s before expiry.'}
        </small>
      </div>

      {tokenResult && (
        <div
          className={`oauth2-status-banner ${tokenResult.ok ? 'is-ok' : 'is-error'}`}
          role={tokenResult.ok ? 'status' : 'alert'}
        >
          {tokenResult.ok ? (
            <>
              <strong>Token cached</strong>
              <span>
                <code>{tokenResult.accessTokenPreview ?? '••••••••'}</code>
                {tokenResult.expiresIn ? ` · expires in ${tokenResult.expiresIn}s` : ''}
                {tokenResult.hasRefreshToken ? ' · auto-refresh enabled' : ''}
                {tokenResult.scope ? ` · scope: ${tokenResult.scope}` : ''}
              </span>
            </>
          ) : (
            <span>Error: {tokenResult.error}</span>
          )}
        </div>
      )}
    </div>
  )
}
