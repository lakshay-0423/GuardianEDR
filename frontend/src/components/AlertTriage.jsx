import { useEffect, useRef, useState } from 'react';
import { apiRequest } from '../api/client';
import { utc } from './eventPresentation';

const dispositions = {
  UNREVIEWED: 'Unreviewed', SUSPICIOUS: 'Suspicious', BENIGN_EXPECTED_ACTIVITY: 'Benign expected activity',
  FALSE_POSITIVE: 'False positive', CONFIRMED_THREAT: 'Confirmed threat', INCONCLUSIVE: 'Inconclusive',
};

const AlertTriage = ({ alert, refreshVersion, onChanged }) => {
  const [text, setText] = useState('');
  const [disposition, setDisposition] = useState('');
  const [reason, setReason] = useState('');
  const [cursors, setCursors] = useState([null]);
  const [loadVersion, setLoadVersion] = useState(0);
  const [notes, setNotes] = useState(null);
  const [feedback, setFeedback] = useState(null);
  const [pending, setPending] = useState('');
  const active = useRef(null);
  const retry = useRef(null);
  const before = cursors.at(-1);
  const url = '/api/alerts/' + encodeURIComponent(alert.id);
  useEffect(() => () => active.current?.abort(), []);
  useEffect(() => {
    const controller = new AbortController();
    apiRequest(url + '/notes' + (before === null ? '' : '?before=' + before), { signal: controller.signal })
      .then(({ data }) => { if (!controller.signal.aborted) setNotes({ before, data }); })
      .catch(() => { if (!controller.signal.aborted) setNotes({ before, error: true }); });
    return () => controller.abort();
  }, [url, before, refreshVersion, loadVersion]);
  const page = notes?.before === before ? notes : null;

  const submit = async (event, kind) => {
    event.preventDefault();
    if (active.current) return;
    const note = kind === 'notes';
    const body = note ? { text: text.trim() }
      : { disposition, reason: reason.trim(), expectedRevision: alert.dispositionRevision };
    const key = JSON.stringify({ kind, body });
    if (retry.current?.key !== key) retry.current = { key, requestId: crypto.randomUUID() };
    const controller = new AbortController();
    active.current = controller;
    setPending(kind);
    setFeedback(null);
    try {
      await apiRequest(url + '/' + kind, {
        method: note ? 'POST' : 'PATCH', body: { ...body, requestId: retry.current.requestId }, signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      retry.current = null;
      if (note) { setText(''); setCursors([null]); }
      else { setReason(''); setDisposition(''); }
      await onChanged();
      if (!controller.signal.aborted) setFeedback({ text: note ? 'Note recorded.' : 'Disposition updated.' });
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error.status === 409) {
        retry.current = null;
        setFeedback({ error: true, text: 'Your submission conflicts with the current Alert. Review the refreshed state.' });
        await onChanged();
      } else setFeedback({ error: true, text: 'Unable to save your submission. You can retry.' });
    } finally {
      active.current = null;
      if (!controller.signal.aborted) setPending('');
    }
  };

  return <>
    <section aria-label="Alert disposition">
      <h3>Triage disposition</h3>
      <p>Current assessment <strong>{dispositions[alert.disposition]}</strong></p>
      <p>Last disposition change {utc(alert.dispositionChangedAt)}</p>
      <form onSubmit={(event) => submit(event, 'disposition')}>
        <label>New disposition <select required value={disposition} disabled={Boolean(pending)}
          onChange={(event) => setDisposition(event.target.value)}>
          <option value="">Choose an assessment</option>
          {Object.entries(dispositions).filter(([value]) => value !== alert.disposition)
            .map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select></label>
        <label>Disposition explanation <input required maxLength={500} disabled={Boolean(pending)}
          value={reason} onChange={(event) => setReason(event.target.value)} /></label>
        <button className="button" disabled={Boolean(pending) || !disposition || disposition === alert.disposition || !reason.trim()}>
          Save disposition
        </button>
      </form>
    </section>
    <section aria-label="Analyst notes">
      <h3>Analyst notes</h3>
      <form onSubmit={(event) => submit(event, 'notes')}>
        <label>New note <textarea maxLength={2000} required disabled={Boolean(pending)} value={text}
          onChange={(event) => setText(event.target.value)} /></label>
        <button className="button" disabled={Boolean(pending) || !text.trim()}>Add note</button>
      </form>
      {!page && <p role="status">Loading notes</p>}
      {page?.error && <><p role="alert">Unable to load notes.</p>
        <button type="button" onClick={() => setLoadVersion((version) => version + 1)}>Retry notes</button></>}
      {page?.data && (page.data.entries.length ? <ol>{page.data.entries.map((note) => <li key={note.id}>
        <div>Owner {note.authorId} · {utc(note.createdAt)}</div>
        <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{note.text}</p>
      </li>)}</ol> : <p>No analyst notes.</p>)}
      <button type="button" disabled={cursors.length === 1} onClick={() => setCursors((pages) => pages.slice(0, -1))}>Newer notes</button>
      <button type="button" disabled={page?.data?.nextBefore == null}
        onClick={() => setCursors((pages) => [...pages, page.data.nextBefore])}>Older notes</button>
    </section>
    {pending && <p role="status">Saving {pending === 'notes' ? 'note' : 'disposition'}</p>}
    {feedback && <p role={feedback.error ? 'alert' : 'status'}>{feedback.text}</p>}
  </>;
};

export default AlertTriage;
