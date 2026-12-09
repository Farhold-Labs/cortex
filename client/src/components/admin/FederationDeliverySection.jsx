import React, { useState, useEffect, useCallback } from 'react';
import { FEDERATION, formatError } from '../../../messages.js';

// What is waiting for allies, what arrived and what did not, both ways
// (CORTEX-FED-001, CORTEX-FED-002). No message content is shown: the server
// returns only types, allies, states and reasons.

const when = (iso) => (iso ? new Date(iso).toLocaleString() : '—');

const Counts = ({ rows }) => {
  const byNode = {};
  for (const r of rows || []) (byNode[r.node] = byNode[r.node] || []).push(r);
  const nodes = Object.keys(byNode).sort();
  if (!nodes.length) return <div style={{ color: 'var(--text-dim)', fontSize: '0.75rem' }}>—</div>;
  return nodes.map(n => (
    <div key={n} style={{ fontSize: '0.75rem', marginBottom: '4px', wordBreak: 'break-all' }}>
      <span style={{ color: 'var(--text-secondary)' }}>{n}</span>{': '}
      {byNode[n].map(r => `${r.n} ${FEDERATION.deliveryStates[r.status] || r.status}`).join(', ')}
    </div>
  ));
};

const FederationDeliverySection = ({ fetchAPI, showToast, isMobile }) => {
  const [report, setReport] = useState(null);
  const [busy, setBusy] = useState(null);

  const load = useCallback(async () => {
    try {
      setReport(await fetchAPI('/admin/federation/queue'));
    } catch (err) {
      showToast(formatError(err.message || FEDERATION.deliveryLoadFailed), 'error');
    }
  }, [fetchAPI, showToast]);

  useEffect(() => { load(); }, [load]);

  const resend = async (id) => {
    setBusy(id);
    try {
      await fetchAPI(`/admin/federation/queue/${encodeURIComponent(id)}/retry`, { method: 'POST' });
      showToast(FEDERATION.deliveryResent, 'success');
      await load();
    } catch (err) {
      showToast(formatError(err.message || FEDERATION.deliveryResendFailed), 'error');
    } finally {
      setBusy(null);
    }
  };

  if (!report) return <div style={{ color: 'var(--text-dim)', fontSize: '0.8rem' }}>Loading...</div>;
  const label = { color: 'var(--text-dim)', fontSize: '0.75rem', margin: '12px 0 6px', textTransform: 'uppercase' };
  const problems = [...(report.outgoingProblems || []).map(p => ({ ...p, dir: 'out' })), ...(report.incomingProblems || []).map(p => ({ ...p, dir: 'in' }))];

  return (
    <div>
      <div style={{ color: 'var(--text-dim)', fontSize: isMobile ? '0.85rem' : '0.75rem', marginBottom: '8px' }}>
        {FEDERATION.deliveryIntro(report.retryWindowDays)}
      </div>
      <div style={label}>{FEDERATION.deliveryOutgoing}</div>
      <Counts rows={report.outgoing} />
      <div style={label}>{FEDERATION.deliveryIncoming}</div>
      <Counts rows={report.incoming} />
      <div style={{ ...label, marginTop: '16px' }}>{FEDERATION.deliveryProblems}</div>
      {problems.length === 0 ? (
        <div style={{ color: 'var(--accent-green)', fontSize: '0.8rem' }}>{FEDERATION.deliveryNothing}</div>
      ) : problems.map(p => (
        <div key={`${p.dir}-${p.id || p.envelopeId}-${p.sourceNode || ''}`} style={{
          border: '1px solid var(--border-subtle)', padding: '8px', marginBottom: '6px', fontSize: '0.75rem', wordBreak: 'break-word',
        }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
            <span style={{ color: 'var(--text-primary)' }}>
              {p.dir === 'out' ? `→ ${p.targetNode}` : `← ${p.sourceNode}`} · {p.messageType}
            </span>
            <span style={{ color: p.status === 'rejected' || p.status === 'received' ? 'var(--accent-orange)' : 'var(--accent-amber)' }}>
              {FEDERATION.deliveryStates[p.status] || p.status}
            </span>
          </div>
          <div style={{ color: 'var(--text-dim)', marginTop: '4px' }}>
            {when(p.finishedAt || p.createdAt || p.receivedAt)} · {p.attempts}× {p.lastError ? `· ${p.lastError}` : ''}
          </div>
          {p.dir === 'out' && ['expired', 'failed', 'cancelled'].includes(p.status) && (
            <button
              onClick={() => resend(p.id)}
              disabled={busy === p.id}
              style={{
                marginTop: '6px', padding: isMobile ? '10px 14px' : '4px 10px', minHeight: isMobile ? '44px' : 'auto',
                background: 'transparent', border: '1px solid var(--accent-teal)', color: 'var(--accent-teal)',
                fontFamily: 'monospace', fontSize: '0.7rem', cursor: busy === p.id ? 'wait' : 'pointer',
              }}
            >
              {FEDERATION.deliveryResend}
            </button>
          )}
        </div>
      ))}
    </div>
  );
};

export default FederationDeliverySection;
