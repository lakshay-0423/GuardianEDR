import { useState } from 'react';
import { useCaseMutation } from './caseWorkflow';

export const CaseMutationStatus = ({ mutation, success = 'Saved.' }) => <>
  {mutation.pending && <p role="status">Saving…</p>}
  {mutation.success && <p role="status">{success}</p>}
  {mutation.error && <p role="alert">{mutation.error}{mutation.conflict && ' Refresh the case before trying a different operation.'}</p>}
</>;

export const CasePagination = ({ page, hasMore, loading, setPage }) => <nav className="timeline-actions" aria-label="Pagination">
  <button type="button" disabled={page === 1 || loading} onClick={() => setPage(page - 1)}>Previous page</button>
  <span>Page {page}</span>
  <button type="button" disabled={!hasMore || loading || page >= 100} onClick={() => setPage(page + 1)}>Next page</button>
</nav>;

export const CreateCaseForm = ({ endpointId, finding }) => {
  const mutation = useCaseMutation();
  const [open, setOpen] = useState(false);
  if (!open) return <button type="button" onClick={() => setOpen(true)}>Create investigation case</button>;
  return <form className="case-form" onSubmit={(event) => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const description = fields.get('description').trim();
    if (!window.confirm('Create this investigation case?')) return;
    void mutation.submit('/api/cases', 'POST', {
      endpointId: endpointId ?? fields.get('endpointId').trim(), title: fields.get('title').trim(),
      ...(description && { description }), findings: finding ? [finding] : [],
    }, (data) => window.location.assign(`/cases/${data.case.id}`));
  }}>
    <fieldset disabled={mutation.pending}>
      <legend>New investigation case</legend>
      {!endpointId && <label>Endpoint ID<input name="endpointId" required maxLength={36} /></label>}
      <label>Case title<input name="title" required maxLength={160} /></label>
      <label>Description<textarea name="description" maxLength={2000} rows={3} /></label>
      <button type="submit">Create case</button>
      <button type="button" onClick={() => setOpen(false)}>Cancel</button>
    </fieldset>
    <CaseMutationStatus mutation={mutation} />
  </form>;
};
