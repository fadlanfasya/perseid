import { useMemo, useRef, useState } from 'react'
import type { Environment, KeyValue } from '../../shared/domain'
import type { GrpcInvokeResult, GrpcMethodSummary, GrpcServiceSummary } from '../../shared/ipc'
import { HighlightedCode } from './CodeHighlight'
import { VariableInput, type UpdateVariableFn } from './VariablePopover'
import { createId } from './workspace-utils'

interface GrpcViewProps {
  environment?: Environment
  onUpdateVariable?: UpdateVariableFn
  onNotify?: (message: string) => void
}

const SAMPLE_PROTO = `syntax = "proto3";
package demo;

service Greeter {
  rpc SayHello (HelloRequest) returns (HelloReply);
}

message HelloRequest {
  string name = 1;
  int32 count = 2;
}

message HelloReply {
  string message = 1;
}`

export function GrpcView({ environment, onUpdateVariable, onNotify }: GrpcViewProps) {
  const [address, setAddress] = useState('127.0.0.1:50051')
  const [useTls, setUseTls] = useState(false)
  const [allowInsecureTls, setAllowInsecureTls] = useState(false)
  const [services, setServices] = useState<GrpcServiceSummary[]>([])
  const [schemaSource, setSchemaSource] = useState<string | null>(null)
  const [schemaError, setSchemaError] = useState<string | null>(null)
  const [reflecting, setReflecting] = useState(false)
  const [showProtoEditor, setShowProtoEditor] = useState(false)
  const [protoDraft, setProtoDraft] = useState('')
  const [methodFilter, setMethodFilter] = useState('')
  const [selectedMethod, setSelectedMethod] = useState<GrpcMethodSummary | null>(null)

  const [reqTab, setReqTab] = useState<'message' | 'metadata'>('message')
  const [resTab, setResTab] = useState<'response' | 'trailers'>('response')
  const [payloadJson, setPayloadJson] = useState('{\n  \n}')
  const [metadata, setMetadata] = useState<KeyValue[]>([])
  const [invoking, setInvoking] = useState(false)
  const [invokeResult, setInvokeResult] = useState<GrpcInvokeResult | null>(null)
  const [copiedResp, setCopiedResp] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)

  const filteredServices = useMemo(() => {
    const term = methodFilter.trim().toLowerCase()
    if (!term) return services
    return services
      .map((svc) => ({
        ...svc,
        methods: svc.methods.filter(
          (m) =>
            svc.name.toLowerCase().includes(term) ||
            m.method.toLowerCase().includes(term) ||
            m.inputType.toLowerCase().includes(term)
        )
      }))
      .filter((svc) => svc.methods.length > 0)
  }, [services, methodFilter])

  function buildMetadataRecord(): Record<string, string> {
    const out: Record<string, string> = {}
    for (const row of metadata) {
      if (row.enabled && row.key.trim()) {
        out[row.key.trim()] = row.value
      }
    }
    return out
  }

  function applySchema(nextServices: GrpcServiceSummary[], source: string) {
    setServices(nextServices)
    setSchemaSource(source)
    setSchemaError(null)
    const firstMethod = nextServices[0]?.methods[0] ?? null
    if (firstMethod) {
      setSelectedMethod(firstMethod)
      setPayloadJson(firstMethod.sampleRequest || '{}')
    } else {
      setSelectedMethod(null)
    }
  }

  async function handleReflect() {
    if (!window.perseid?.grpcReflect || reflecting || !address.trim()) return
    setReflecting(true)
    setSchemaError(null)
    try {
      const res = await window.perseid.grpcReflect({
        address: address.trim(),
        useTls,
        allowInsecureTls,
        metadata: buildMetadataRecord()
      })
      if (!res.ok) {
        setSchemaError(res.error ?? 'gRPC Server Reflection failed.')
        return
      }
      applySchema(res.services, 'Server Reflection')
      const totalMethods = res.services.reduce((sum, s) => sum + s.methods.length, 0)
      onNotify?.(`Discovered ${res.services.length} gRPC service(s) (${totalMethods} methods) via reflection.`)
    } catch (reason) {
      setSchemaError(reason instanceof Error ? reason.message : 'Unable to run gRPC reflection.')
    } finally {
      setReflecting(false)
    }
  }

  async function loadProtoContent(content: string, label: string) {
    if (!window.perseid?.grpcLoadProto || !content.trim()) return
    setSchemaError(null)
    try {
      const res = await window.perseid.grpcLoadProto({ content, fileName: label })
      if (!res.ok) {
        setSchemaError(res.error ?? 'Unable to parse .proto file.')
        return
      }
      applySchema(res.services, label)
      setShowProtoEditor(false)
      const totalMethods = res.services.reduce((sum, s) => sum + s.methods.length, 0)
      onNotify?.(`Loaded ${label}: ${res.services.length} service(s), ${totalMethods} method(s).`)
    } catch (reason) {
      setSchemaError(reason instanceof Error ? reason.message : 'Failed to load .proto definition.')
    }
  }

  async function handlePickProtoFile() {
    if (window.perseid?.pickTextFile) {
      const res = await window.perseid.pickTextFile({
        title: 'Choose .proto definition file',
        filterLabel: 'Protobuf Files (*.proto)',
        filterGlob: '*.proto',
        maxBytes: 2 * 1024 * 1024
      })
      if (res.cancelled) return
      if (res.error) {
        setSchemaError(res.error)
        return
      }
      if (res.content) {
        setProtoDraft(res.content)
        await loadProtoContent(res.content, res.fileName ?? 'file.proto')
      }
      return
    }
    fileInputRef.current?.click()
  }

  async function handleInvoke() {
    if (!window.perseid?.grpcInvoke || !selectedMethod || invoking || !address.trim()) return
    setInvoking(true)
    try {
      const res = await window.perseid.grpcInvoke({
        address: address.trim(),
        useTls,
        allowInsecureTls,
        service: selectedMethod.service,
        method: selectedMethod.method,
        payloadJson,
        metadata: buildMetadataRecord(),
        timeoutMs: 30000
      })
      setInvokeResult(res)
      setResTab('response')
    } catch (reason) {
      setInvokeResult({
        ok: false,
        grpcStatus: 2,
        grpcStatusText: 'UNKNOWN',
        durationMs: 0,
        sizeBytes: 0,
        responseJson: '{}',
        responseHeaders: {},
        responseTrailers: {},
        error: reason instanceof Error ? reason.message : 'Unable to invoke gRPC method.'
      })
    } finally {
      setInvoking(false)
    }
  }

  function formatPayloadJson() {
    try {
      const parsed = JSON.parse(payloadJson)
      setPayloadJson(JSON.stringify(parsed, null, 2))
    } catch {
      onNotify?.('Payload is not valid JSON.')
    }
  }

  const trailerEntries = [
    ...Object.entries(invokeResult?.responseHeaders ?? {}).map(([k, v]) => ({ kind: 'header', key: k, value: v })),
    ...Object.entries(invokeResult?.responseTrailers ?? {}).map(([k, v]) => ({ kind: 'trailer', key: k, value: v }))
  ]

  return (
    <div className="workspace-grid grpc-workspace">
      <section className="collection-panel">
        <div className="panel-heading">
          <div><h2>gRPC Schema</h2></div>
          <div className="panel-heading-actions">
            <button
              type="button"
              className="button button-small button-secondary"
              onClick={() => { void handlePickProtoFile() }}
            >
              .proto
            </button>
            <button
              type="button"
              className="button button-small"
              disabled={reflecting || !address.trim()}
              onClick={() => { void handleReflect() }}
            >
              {reflecting ? 'Reflecting…' : 'Reflect'}
            </button>
          </div>
        </div>

        <input
          ref={fileInputRef}
          type="file"
          accept=".proto,text/plain"
          className="sr-only"
          onChange={(event) => {
            const file = event.target.files?.[0]
            if (!file) return
            void file.text().then((text) => {
              setProtoDraft(text)
              void loadProtoContent(text, file.name)
            })
            event.target.value = ''
          }}
        />

        <div className="grpc-schema-tools">
          <input
            aria-label="Filter gRPC services and methods"
            placeholder="Filter services or methods…"
            value={methodFilter}
            onChange={(event) => setMethodFilter(event.target.value)}
          />
          <button
            type="button"
            className="button button-small button-secondary"
            aria-expanded={showProtoEditor}
            onClick={() => setShowProtoEditor((v) => !v)}
          >
            {showProtoEditor ? 'Hide paste' : 'Paste .proto'}
          </button>
        </div>

        {showProtoEditor && (
          <div className="grpc-proto-paste">
            <textarea
              aria-label="Paste .proto definition"
              rows={7}
              spellCheck={false}
              placeholder={SAMPLE_PROTO}
              value={protoDraft}
              onChange={(event) => setProtoDraft(event.target.value)}
            />
            <div className="button-row">
              <button
                type="button"
                className="button button-small"
                disabled={!protoDraft.trim()}
                onClick={() => { void loadProtoContent(protoDraft, 'inline.proto') }}
              >
                Load schema
              </button>
              <button
                type="button"
                className="button button-small button-secondary"
                onClick={() => setProtoDraft(SAMPLE_PROTO)}
              >
                Sample .proto
              </button>
            </div>
          </div>
        )}

        {schemaError && <div className="request-error grpc-schema-error" role="alert">{schemaError}</div>}

        {schemaSource && (
          <div className="grpc-schema-source">
            <span>Loaded via <strong>{schemaSource}</strong></span>
          </div>
        )}

        <div className="collection-tree">
          {services.length === 0 ? (
            <div className="empty-state compact">
              <strong>No gRPC schema loaded</strong>
              <p>Click <strong>Reflect</strong> against a server with gRPC Reflection enabled, or load/paste a <code>.proto</code> file.</p>
            </div>
          ) : filteredServices.length === 0 ? (
            <div className="empty-state compact">
              <strong>No matching methods</strong>
              <p>Try a different service or method name.</p>
            </div>
          ) : (
            filteredServices.map((svc) => (
              <div className="grpc-service-group" key={svc.name}>
                <div className="grpc-service-name" title={svc.name}>{svc.name}</div>
                {svc.methods.map((m) => {
                  const isSelected = selectedMethod?.fullName === m.fullName
                  const streamTag = m.clientStreaming || m.serverStreaming ? 'STREAM' : 'UNARY'
                  return (
                    <button
                      type="button"
                      key={m.fullName}
                      className={`tree-row grpc-method-row ${isSelected ? 'selected' : ''}`}
                      onClick={() => {
                        setSelectedMethod(m)
                        setPayloadJson(m.sampleRequest || '{}')
                        setInvokeResult(null)
                      }}
                    >
                      <span className={`method-badge ${streamTag === 'UNARY' ? 'method-post' : 'method-put'}`}>
                        {streamTag}
                      </span>
                      <span className="tree-label">{m.method}</span>
                    </button>
                  )
                })}
              </div>
            ))
          )}
        </div>
      </section>

      <section className="editor-panel editor-panel-workbench">
        <div className="request-command-strip grpc-command-strip">
          <div className="grpc-command-bar">
            <span className="grpc-proto-pill">gRPC</span>
            <VariableInput
              className="grpc-address-input"
              ariaLabel="gRPC server address"
              placeholder="127.0.0.1:50051 or {{grpcHost}}"
              value={address}
              environment={environment}
              onUpdateVariable={onUpdateVariable}
              onChange={setAddress}
            />
            <label className="grpc-tls-toggle" title="Use TLS (HTTP/2 over TLS)">
              <input
                type="checkbox"
                checked={useTls}
                onChange={(event) => setUseTls(event.target.checked)}
              />
              <span>TLS</span>
            </label>
            {useTls && (
              <label className="grpc-tls-toggle" title="Allow self-signed TLS certificates">
                <input
                  type="checkbox"
                  checked={allowInsecureTls}
                  onChange={(event) => setAllowInsecureTls(event.target.checked)}
                />
                <span>Insecure</span>
              </label>
            )}
            <button
              type="button"
              className="button send-button"
              disabled={invoking || !selectedMethod || !address.trim()}
              onClick={() => { void handleInvoke() }}
            >
              {invoking ? 'Invoking…' : 'Invoke'}
            </button>
          </div>
          {selectedMethod && (
            <div className="grpc-selected-method-bar">
              <code>{selectedMethod.fullName}</code>
              <small>{selectedMethod.inputType} → {selectedMethod.outputType}</small>
            </div>
          )}
        </div>

        <div className="workbench-split">
          <div className="workbench-request-pane">
            <div className="request-tabs" role="tablist" aria-label="gRPC request tabs">
              <button
                type="button"
                role="tab"
                aria-selected={reqTab === 'message'}
                className={reqTab === 'message' ? 'active' : ''}
                onClick={() => setReqTab('message')}
              >
                Message (JSON)
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={reqTab === 'metadata'}
                className={reqTab === 'metadata' ? 'active' : ''}
                onClick={() => setReqTab('metadata')}
              >
                Metadata
                {metadata.filter((m) => m.enabled && m.key.trim()).length > 0 && (
                  <span className="tab-count">{metadata.filter((m) => m.enabled && m.key.trim()).length}</span>
                )}
              </button>
            </div>

            <div className="request-tab-content">
              {reqTab === 'message' ? (
                <div className="grpc-message-pane">
                  <div className="grpc-message-toolbar">
                    <span>Encoded dynamically to Protobuf wire format over HTTP/2</span>
                    <div className="button-row">
                      {selectedMethod && (
                        <button
                          type="button"
                          className="button button-small button-secondary"
                          onClick={() => setPayloadJson(selectedMethod.sampleRequest || '{}')}
                        >
                          Generate sample
                        </button>
                      )}
                      <button
                        type="button"
                        className="button button-small button-secondary"
                        onClick={formatPayloadJson}
                      >
                        Format JSON
                      </button>
                    </div>
                  </div>
                  <textarea
                    className="grpc-json-textarea"
                    aria-label="gRPC request JSON message"
                    spellCheck={false}
                    rows={14}
                    value={payloadJson}
                    onChange={(event) => setPayloadJson(event.target.value)}
                  />
                </div>
              ) : (
                <div className="key-value-editor">
                  <div className="key-value-heading">
                    <span>gRPC Metadata Headers</span>
                    <button
                      type="button"
                      className="button button-small button-secondary"
                      onClick={() => setMetadata((cur) => [...cur, { id: createId(), key: '', value: '', enabled: true }])}
                    >
                      + Add metadata
                    </button>
                  </div>
                  {metadata.length === 0 ? (
                    <div className="empty-rows">No metadata headers. Add authorization or custom gRPC headers here.</div>
                  ) : (
                    <div className="kv-table">
                      <div className="kv-table-head">
                        <span>On</span>
                        <span>Key</span>
                        <span>Value</span>
                        <span />
                      </div>
                      {metadata.map((row, index) => (
                        <div className="key-value-row" key={row.id}>
                          <input
                            type="checkbox"
                            checked={row.enabled}
                            onChange={(event) => {
                              const enabled = event.target.checked
                              setMetadata((cur) => cur.map((r, i) => (i === index ? { ...r, enabled } : r)))
                            }}
                          />
                          <input
                            placeholder="authorization"
                            value={row.key}
                            onChange={(event) => {
                              const key = event.target.value
                              setMetadata((cur) => cur.map((r, i) => (i === index ? { ...r, key } : r)))
                            }}
                          />
                          <VariableInput
                            ariaLabel="Metadata value"
                            placeholder="Bearer {{token}}"
                            value={row.value}
                            environment={environment}
                            onUpdateVariable={onUpdateVariable}
                            onChange={(value) => {
                              setMetadata((cur) => cur.map((r, i) => (i === index ? { ...r, value } : r)))
                            }}
                          />
                          <button
                            type="button"
                            className="icon-button icon-button-danger"
                            aria-label="Remove metadata"
                            onClick={() => setMetadata((cur) => cur.filter((_, i) => i !== index))}
                          >
                            ×
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>

          <div className="workbench-response-pane">
            {!invokeResult ? (
              <section className="response-panel response-empty">
                <div className="response-panel-heading">
                  <strong>gRPC Response</strong>
                  <span className="response-waiting">Idle</span>
                </div>
                <div className="response-empty-body">
                  <p>Select a gRPC method from the schema panel, edit the JSON message, and click <strong>Invoke</strong>.</p>
                </div>
              </section>
            ) : (
              <section className="response-panel">
                <div className="response-panel-heading">
                  <strong>gRPC Response</strong>
                  <div className="response-meta">
                    <span className={`response-status ${invokeResult.ok ? 'ok' : 'bad'}`}>
                      {invokeResult.grpcStatus} {invokeResult.grpcStatusText}
                    </span>
                    <span className="response-metric">{invokeResult.durationMs} ms</span>
                    <span className="response-metric">{invokeResult.sizeBytes} B</span>
                  </div>
                </div>
                <div className="response-tabs">
                  <div className="response-tabs-group" role="tablist">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={resTab === 'response'}
                      className={resTab === 'response' ? 'active' : ''}
                      onClick={() => setResTab('response')}
                    >
                      Response
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={resTab === 'trailers'}
                      className={resTab === 'trailers' ? 'active' : ''}
                      onClick={() => setResTab('trailers')}
                    >
                      Trailers &amp; Headers <span className="tab-count">{trailerEntries.length}</span>
                    </button>
                  </div>
                  {resTab === 'response' && invokeResult.responseJson && (
                    <button
                      type="button"
                      className="button button-small button-secondary copy-body-button"
                      onClick={() => {
                        if (typeof navigator === 'undefined' || !navigator.clipboard) return
                        void navigator.clipboard.writeText(invokeResult.responseJson).then(() => {
                          setCopiedResp(true)
                          window.setTimeout(() => setCopiedResp(false), 1400)
                        })
                      }}
                    >
                      {copiedResp ? 'Copied' : 'Copy'}
                    </button>
                  )}
                </div>
                <div className="response-tabpanel">
                  {invokeResult.error && (
                    <div className="response-error" role="alert">{invokeResult.error}</div>
                  )}
                  {resTab === 'response' ? (
                    <HighlightedCode className="response-body" value={invokeResult.responseJson || '{}'} />
                  ) : (
                    <div className="response-headers">
                      {trailerEntries.length === 0 ? (
                        <div className="response-blank">No headers or trailers returned.</div>
                      ) : trailerEntries.map((item, idx) => (
                        <div className="response-header-row" key={`${item.kind}-${item.key}-${idx}`}>
                          <code>{item.key}</code>
                          <span>{item.value}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </section>
            )}
          </div>
        </div>
      </section>
    </div>
  )
}
